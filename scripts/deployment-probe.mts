const RETRYABLE_ROLLOUT_STATUSES = new Set([404, 408, 425, 429, 500, 502, 503, 504]);

interface LastDeploymentProbe {
  serviceVersion: unknown;
  buildSha: unknown;
  responseStatus: number | string;
  requestId: string;
  rayId: string;
}

interface IdentityInspection {
  matches: boolean;
  last: LastDeploymentProbe;
}

type IdentityInspector = (
  response: Response,
  origin: string,
  expectedBuildVersion: string,
  expectedBuildSha: string,
) => Promise<IdentityInspection>;

class DeploymentProbeTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeploymentProbeTimeoutError";
  }
}

export interface WaitForExpectedDeploymentOptions {
  baseUrl: URL | string;
  expectedBuildVersion: string;
  expectedBuildSha: string;
  fetchImpl?: (input: URL, init: RequestInit) => Promise<Response>;
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (delay: number) => Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function lastProbe(response: Response): LastDeploymentProbe {
  return {
    serviceVersion: undefined,
    buildSha: undefined,
    responseStatus: response.status,
    requestId: response.headers.get("x-request-id") ?? "missing",
    rayId: response.headers.get("cf-ray") ?? "missing",
  };
}

function responseDetails(last: LastDeploymentProbe): string {
  return `response status: ${last.responseStatus}; x-request-id: ${last.requestId}; cf-ray: ${last.rayId}`;
}

function identityDetails(expectedBuildVersion: string, expectedBuildSha: string, last: LastDeploymentProbe): string {
  return `expected: ${JSON.stringify({ serviceVersion: expectedBuildVersion, buildSha: expectedBuildSha })}; ` +
    `last received: ${JSON.stringify({ serviceVersion: last.serviceVersion ?? null, buildSha: last.buildSha ?? null })}; ${responseDetails(last)}`;
}

async function responseBody(
  response: Response,
  path: "/healthz" | "/v1/version",
  origin: string,
  expectedBuildVersion: string,
  expectedBuildSha: string,
  last: LastDeploymentProbe,
): Promise<unknown> {
  try {
    return await response.clone().json();
  } catch (error) {
    throw new Error(`${path} returned malformed JSON (origin: ${origin}; ${identityDetails(expectedBuildVersion, expectedBuildSha, last)})`, { cause: error });
  }
}

async function inspectHealthResponse(
  response: Response,
  origin: string,
  expectedBuildVersion: string,
  expectedBuildSha: string,
): Promise<IdentityInspection> {
  const last = lastProbe(response);
  const body = await responseBody(response, "/healthz", origin, expectedBuildVersion, expectedBuildSha, last);
  const health = asRecord(body);
  if (health?.status !== "ok") {
    throw new Error(`/healthz returned invalid status ${JSON.stringify(health?.status)} (origin: ${origin}; ${identityDetails(expectedBuildVersion, expectedBuildSha, last)})`);
  }
  const build = asRecord(health.build);
  last.serviceVersion = build?.serviceVersion;
  last.buildSha = build?.buildSha;
  return {
    matches: last.serviceVersion === expectedBuildVersion && last.buildSha === expectedBuildSha,
    last,
  };
}

async function inspectVersionResponse(
  response: Response,
  origin: string,
  expectedBuildVersion: string,
  expectedBuildSha: string,
): Promise<IdentityInspection> {
  const last = lastProbe(response);
  const body = await responseBody(response, "/v1/version", origin, expectedBuildVersion, expectedBuildSha, last);
  const version = asRecord(body);
  if (!version
    || typeof version.serviceVersion !== "string" || version.serviceVersion.trim().length === 0
    || typeof version.buildSha !== "string" || version.buildSha.trim().length === 0) {
    throw new Error(`/v1/version returned invalid build identity (origin: ${origin}; ${identityDetails(expectedBuildVersion, expectedBuildSha, last)})`);
  }
  last.serviceVersion = version.serviceVersion;
  last.buildSha = version.buildSha;
  return {
    matches: version.serviceVersion === expectedBuildVersion && version.buildSha === expectedBuildSha,
    last,
  };
}

function timeoutError(
  probeName: string,
  origin: string,
  expectedBuildVersion: string,
  expectedBuildSha: string,
  last: LastDeploymentProbe,
): Error {
  return new DeploymentProbeTimeoutError(
    `${probeName} timed out (origin: ${origin}; ${identityDetails(expectedBuildVersion, expectedBuildSha, last)})`,
  );
}

async function withinDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
  now: () => number,
  controller: AbortController,
  createTimeoutError: () => Error,
): Promise<T> {
  const remainingMs = deadline - now();
  if (remainingMs <= 0) {
    controller.abort();
    throw createTimeoutError();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadlineReached = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(createTimeoutError());
    }, remainingMs);
  });

  try {
    return await Promise.race([operation(), deadlineReached]);
  } catch (error) {
    if (timedOut || now() >= deadline) {
      if (!controller.signal.aborted) controller.abort();
      throw createTimeoutError();
    }
    if (!controller.signal.aborted) controller.abort();
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface WaitForIdentityOptions extends WaitForExpectedDeploymentOptions {
  probeName: string;
  path: "/healthz" | "/v1/version";
  inspect: IdentityInspector;
}

interface ProbeContext {
  origin: string;
  path: "/healthz" | "/v1/version";
  probeName: string;
  expectedBuildVersion: string;
  expectedBuildSha: string;
  deadline: number;
  fetchImpl: NonNullable<WaitForExpectedDeploymentOptions["fetchImpl"]>;
  now: () => number;
  inspect: IdentityInspector;
}

interface ProbeAttemptResult {
  last: LastDeploymentProbe;
  matchedResponse?: Response;
}

function createProbeTimeout(context: ProbeContext, last: LastDeploymentProbe): Error {
  return timeoutError(
    context.probeName,
    context.origin,
    context.expectedBuildVersion,
    context.expectedBuildSha,
    last,
  );
}

function ensureWithinDeadline(context: ProbeContext, controller: AbortController, last: LastDeploymentProbe): void {
  if (context.deadline - context.now() > 0) return;
  controller.abort();
  throw createProbeTimeout(context, last);
}

async function fetchProbeResponse(
  context: ProbeContext,
  url: URL,
  attempt: number,
  controller: AbortController,
  last: LastDeploymentProbe,
): Promise<Response> {
  try {
    return await withinDeadline(
      () => context.fetchImpl(url, { headers: { "cache-control": "no-cache" }, signal: controller.signal }),
      context.deadline,
      context.now,
      controller,
      () => createProbeTimeout(context, last),
    );
  } catch (error) {
    if (error instanceof DeploymentProbeTimeoutError) throw error;
    throw new Error(
      `${context.path} fetch failed (origin: ${context.origin}; attempt: ${attempt}; ` +
        `${identityDetails(context.expectedBuildVersion, context.expectedBuildSha, last)})`,
      { cause: error },
    );
  }
}

function assertRetryableResponse(
  context: ProbeContext,
  last: LastDeploymentProbe,
  controller: AbortController,
): void {
  if (typeof last.responseStatus === "number" && RETRYABLE_ROLLOUT_STATUSES.has(last.responseStatus)) return;
  controller.abort();
  throw new Error(
    `${context.path} returned non-retryable status ${last.responseStatus} ` +
      `(origin: ${context.origin}; ${identityDetails(context.expectedBuildVersion, context.expectedBuildSha, last)})`,
  );
}

async function inspectProbeResponse(
  context: ProbeContext,
  response: Response,
  controller: AbortController,
  last: LastDeploymentProbe,
): Promise<IdentityInspection> {
  const inspected = await withinDeadline(
    () => context.inspect(response, context.origin, context.expectedBuildVersion, context.expectedBuildSha),
    context.deadline,
    context.now,
    controller,
    () => createProbeTimeout(context, last),
  );
  ensureWithinDeadline(context, controller, inspected.last);
  return inspected;
}

async function runIdentityAttempt(
  context: ProbeContext,
  url: URL,
  attempt: number,
  priorLast: LastDeploymentProbe,
): Promise<ProbeAttemptResult> {
  const controller = new AbortController();
  const response = await fetchProbeResponse(context, url, attempt, controller, priorLast);
  const responseLast = lastProbe(response);
  ensureWithinDeadline(context, controller, responseLast);
  if (!response.ok) {
    assertRetryableResponse(context, responseLast, controller);
    return { last: responseLast };
  }

  const inspected = await inspectProbeResponse(context, response, controller, responseLast);
  return {
    last: inspected.last,
    matchedResponse: inspected.matches ? response : undefined,
  };
}

async function waitForExpectedIdentity({
  baseUrl,
  expectedBuildVersion,
  expectedBuildSha,
  fetchImpl = fetch,
  intervalMs = 3_000,
  timeoutMs = 60_000,
  now = Date.now,
  sleep = delay => new Promise<void>(resolve => setTimeout(resolve, delay)),
  probeName,
  path,
  inspect,
}: WaitForIdentityOptions): Promise<Response> {
  const context: ProbeContext = {
    origin: new URL(baseUrl).origin,
    path,
    probeName,
    expectedBuildVersion,
    expectedBuildSha,
    deadline: now() + timeoutMs,
    fetchImpl,
    now,
    inspect,
  };
  let attempt = 0;
  let last: LastDeploymentProbe = {
    serviceVersion: undefined,
    buildSha: undefined,
    responseStatus: "not received",
    requestId: "missing",
    rayId: "missing",
  };

  while (true) {
    if (context.deadline - context.now() <= 0) throw createProbeTimeout(context, last);
    const url = new URL(path, context.origin);
    url.searchParams.set("deployment-probe", `${now()}-${attempt++}`);
    const result = await runIdentityAttempt(context, url, attempt, last);
    last = result.last;
    if (result.matchedResponse) return result.matchedResponse;

    const remainingMs = context.deadline - context.now();
    if (remainingMs <= 0) throw createProbeTimeout(context, last);
    await sleep(Math.min(intervalMs, remainingMs));
  }
}

/** Wait for the direct Worker health endpoint to identify the deployed build. */
export function waitForExpectedDeployment(options: WaitForExpectedDeploymentOptions): Promise<Response> {
  return waitForExpectedIdentity({ ...options, probeName: "deployment health probe", path: "/healthz", inspect: inspectHealthResponse });
}

/** Wait for the public version endpoint to identify the deployed build. */
export function waitForExpectedVersion(options: WaitForExpectedDeploymentOptions): Promise<Response> {
  return waitForExpectedIdentity({ ...options, probeName: "deployment version probe", path: "/v1/version", inspect: inspectVersionResponse });
}
