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
  return new Error(`${probeName} timed out (origin: ${origin}; ${identityDetails(expectedBuildVersion, expectedBuildSha, last)})`);
}

interface WaitForIdentityOptions extends WaitForExpectedDeploymentOptions {
  probeName: string;
  path: "/healthz" | "/v1/version";
  inspect: IdentityInspector;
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
  const origin = new URL(baseUrl).origin;
  const deadline = now() + timeoutMs;
  let attempt = 0;
  let last: LastDeploymentProbe = {
    serviceVersion: undefined,
    buildSha: undefined,
    responseStatus: "not received",
    requestId: "missing",
    rayId: "missing",
  };

  while (true) {
    const url = new URL(path, origin);
    url.searchParams.set("deployment-probe", `${now()}-${attempt++}`);
    let response: Response;
    try {
      response = await fetchImpl(url, { headers: { "cache-control": "no-cache" } });
    } catch (error) {
      throw new Error(`${path} fetch failed (origin: ${origin}; attempt: ${attempt}; ${identityDetails(expectedBuildVersion, expectedBuildSha, last)})`, { cause: error });
    }
    if (!response.ok) {
      last = lastProbe(response);
      if (!RETRYABLE_ROLLOUT_STATUSES.has(response.status)) {
        throw new Error(`${path} returned non-retryable status ${response.status} (origin: ${origin}; ${identityDetails(expectedBuildVersion, expectedBuildSha, last)})`);
      }
    } else {
      const inspected = await inspect(response, origin, expectedBuildVersion, expectedBuildSha);
      last = inspected.last;
      if (inspected.matches) return response;
    }

    const remainingMs = deadline - now();
    if (remainingMs <= 0) throw timeoutError(probeName, origin, expectedBuildVersion, expectedBuildSha, last);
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
