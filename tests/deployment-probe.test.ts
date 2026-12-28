import assert from "node:assert/strict";
import test from "node:test";

import { waitForExpectedDeployment, waitForExpectedVersion } from "../scripts/deployment-probe.mts";
import { readDeploymentConfig } from "../scripts/deployment-config.mts";

const expected = { expectedBuildVersion: "1.2.3", expectedBuildSha: "abc123" };

test("deployment configuration validates required metadata and returns a canonical origin", () => {
  assert.deepEqual(readDeploymentConfig({
    DEPLOYMENT_URL: "https://yokaiba.example/",
    EXPECTED_BUILD_VERSION: "1.2.3",
    EXPECTED_BUILD_SHA: "abc123",
  }), {
    baseUrl: new URL("https://yokaiba.example/"),
    expectedBuildVersion: "1.2.3",
    expectedBuildSha: "abc123",
  });
  assert.throws(() => readDeploymentConfig({}), /DEPLOYMENT_URL must contain/);
  assert.throws(
    () => readDeploymentConfig({}, "freshly deployed Worker origin"),
    /DEPLOYMENT_URL must contain the freshly deployed Worker origin/,
  );
  assert.throws(() => readDeploymentConfig({ DEPLOYMENT_URL: "https://yokaiba.example" }), /EXPECTED_BUILD_SHA must contain/);
  assert.throws(() => readDeploymentConfig({
    DEPLOYMENT_URL: "http://yokaiba.example",
    EXPECTED_BUILD_VERSION: "1.2.3",
    EXPECTED_BUILD_SHA: "abc123",
  }), /HTTPS origin/);
  assert.throws(() => readDeploymentConfig({
    DEPLOYMENT_URL: "https://yokaiba.example/path",
    EXPECTED_BUILD_VERSION: "1.2.3",
    EXPECTED_BUILD_SHA: "abc123",
  }), /without a path, query, or fragment/);
});

function health(version: string, sha: string, requestId: string) {
  return new Response(JSON.stringify({ status: "ok", build: { serviceVersion: version, buildSha: sha } }), {
    headers: { "content-type": "application/json", "x-request-id": requestId },
  });
}

function version(versionValue: string, sha: string, requestId: string, rayId: string) {
  return new Response(JSON.stringify({
    serviceVersion: versionValue,
    buildSha: sha,
    generatorVersion: "generator-v1",
    solverVersion: "solver-v1",
  }), {
    headers: { "content-type": "application/json", "x-request-id": requestId, "cf-ray": rayId },
  });
}

test("deployment probe succeeds immediately for current metadata", async () => {
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  await waitForExpectedDeployment({
    baseUrl: new URL("https://deployment.example"),
    ...expected,
    fetchImpl: (url: URL, init: RequestInit) => {
      requests.push({ url, init });
      return Promise.resolve(health("1.2.3", "abc123", "current-request"));
    },
  });

  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.searchParams.has("deployment-probe"));
  assert.equal(new Headers(requests[0].init.headers).get("cache-control"), "no-cache");
});

test("deployment probe retries stale metadata until the current build arrives", async () => {
  const responses = [health("1.2.2", "oldsha", "old-request"), health("1.2.3", "abc123", "new-request")];
  let elapsed = 0;
  let requestCount = 0;
  await waitForExpectedDeployment({
    baseUrl: "https://deployment.example",
    ...expected,
    fetchImpl: () => Promise.resolve(responses[requestCount++]),
    now: () => elapsed,
    sleep: (delay: number) => {
      elapsed += delay;
      return Promise.resolve();
    },
  });

  assert.equal(requestCount, 2);
  assert.equal(elapsed, 3_000);
});

test("deployment probe stops immediately on a non-retryable status", async () => {
  let requests = 0;
  let sleeps = 0;

  await assert.rejects(
    waitForExpectedDeployment({
      baseUrl: "https://deployment.example",
      ...expected,
      fetchImpl: () => {
        requests += 1;
        return Promise.resolve(new Response("forbidden", { status: 401, headers: { "x-request-id": "denied" } }));
      },
      sleep: async () => { sleeps += 1; },
    }),
    /non-retryable status 401.*x-request-id: denied/,
  );

  assert.equal(requests, 1);
  assert.equal(sleeps, 0);
});

test("deployment probe fails closed on malformed health JSON with request and Ray IDs", async () => {
  let requestSignal: AbortSignal | undefined;
  await assert.rejects(
    waitForExpectedDeployment({
      baseUrl: "https://deployment.example",
      ...expected,
      fetchImpl: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        return Promise.resolve(new Response("not-json", { status: 200, headers: { "x-request-id": "health-malformed", "cf-ray": "health-ray" } }));
      },
    }),
    /\/healthz returned malformed JSON.*x-request-id: health-malformed.*cf-ray: health-ray/,
  );
  assert.equal(requestSignal?.aborted, true);
});

test("deployment probe reports sanitized context for network failures", async () => {
  const networkError = new TypeError("fetch failed");

  await assert.rejects(
    waitForExpectedDeployment({
      baseUrl: "https://user:password@deployment.example/sensitive-path?token=secret",
      ...expected,
      fetchImpl: () => Promise.reject(networkError),
      now: () => 123,
    }),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /\/healthz fetch failed \(origin: https:\/\/deployment\.example; attempt: 1/);
      assert.match(error.message, /expected: \{"serviceVersion":"1\.2\.3","buildSha":"abc123"\}/);
      assert.match(error.message, /last received: \{"serviceVersion":null,"buildSha":null\}/);
      assert.match(error.message, /x-request-id: missing; cf-ray: missing/);
      assert.equal(error.cause, networkError);
      assert.doesNotMatch(error.message, /user|password|secret|sensitive-path/);
      return true;
    },
  );
});

test("deployment probe timeout reports expected and last received metadata", async () => {
  let elapsed = 0;
  await assert.rejects(
    waitForExpectedDeployment({
      baseUrl: "https://deployment.example/sensitive-path?token=secret",
      ...expected,
      fetchImpl: () => Promise.resolve(health("0.9.0", "stalesha", "request-at-timeout")),
      intervalMs: 2_000,
      timeoutMs: 4_000,
      now: () => elapsed,
      sleep: (delay: number) => {
        elapsed += delay;
        return Promise.resolve();
      },
    }),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /origin: https:\/\/deployment\.example/);
      assert.match(error.message, /expected: \{"serviceVersion":"1\.2\.3","buildSha":"abc123"\}/);
      assert.match(error.message, /last received: \{"serviceVersion":"0\.9\.0","buildSha":"stalesha"\}/);
      assert.match(error.message, /response status: 200/);
      assert.match(error.message, /x-request-id: request-at-timeout/);
      assert.doesNotMatch(error.message, /secret|sensitive-path/);
      return true;
    },
  );
});

test("version identity probe uses cache-busting no-cache requests and accepts an immediate exact match", async () => {
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  const response = version("1.2.3", "abc123", "version-request", "version-ray");
  const result = await waitForExpectedVersion({
    baseUrl: "https://deployment.example",
    ...expected,
    fetchImpl: (url, init) => {
      requests.push({ url, init });
      return Promise.resolve(response);
    },
  });

  assert.equal(result, response);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, "/v1/version");
  assert.ok(requests[0].url.searchParams.has("deployment-probe"));
  assert.equal(new Headers(requests[0].init.headers).get("cache-control"), "no-cache");
  assert.equal((await result.clone().json() as Record<string, unknown>).buildSha, expected.expectedBuildSha);
});

test("version identity probe rejects an exact response received after the deadline", async () => {
  let elapsed = 0;
  let requestSignal: AbortSignal | undefined;
  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      timeoutMs: 100,
      now: () => elapsed,
      fetchImpl: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        elapsed = 100;
        return Promise.resolve(version("1.2.3", "abc123", "late-current-request", "late-current-ray"));
      },
    }),
    /deployment version probe timed out.*expected: \{"serviceVersion":"1\.2\.3","buildSha":"abc123"\}.*last received: \{"serviceVersion":null,"buildSha":null\}.*response status: 200.*x-request-id: late-current-request.*cf-ray: late-current-ray/,
  );
  assert.equal(requestSignal?.aborted, true);
});

test("version identity probe rejects an exact identity parsed after the deadline", async () => {
  let elapsed = 0;
  let requestSignal: AbortSignal | undefined;
  const response = version("1.2.3", "abc123", "late-body-request", "late-body-ray");
  response.clone = () => ({
    json: async () => {
      elapsed = 100;
      return { serviceVersion: "1.2.3", buildSha: "abc123" };
    },
  }) as Response;

  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      timeoutMs: 100,
      now: () => elapsed,
      fetchImpl: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        return Promise.resolve(response);
      },
    }),
    /deployment version probe timed out.*serviceVersion":"1\.2\.3".*buildSha":"abc123".*late-body-request.*late-body-ray/,
  );
  assert.equal(requestSignal?.aborted, true);
});

test("version identity probe aborts and times out while fetch is still pending", { timeout: 500 }, async () => {
  let requestSignal: AbortSignal | undefined;
  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      timeoutMs: 20,
      fetchImpl: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
    }),
    /deployment version probe timed out/,
  );
  assert.equal(requestSignal?.aborted, true);
});

test("health identity probe uses the same abortable hard deadline for pending fetches", { timeout: 500 }, async () => {
  let requestSignal: AbortSignal | undefined;
  await assert.rejects(
    waitForExpectedDeployment({
      baseUrl: "https://deployment.example",
      ...expected,
      timeoutMs: 20,
      fetchImpl: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
    }),
    /deployment health probe timed out/,
  );
  assert.equal(requestSignal?.aborted, true);
});

test("version identity probe times out if the response body never finishes", { timeout: 500 }, async () => {
  let requestSignal: AbortSignal | undefined;
  const response = new Response(new ReadableStream({ start() {} }), {
    headers: { "content-type": "application/json", "x-request-id": "body-stall-request", "cf-ray": "body-stall-ray" },
  });
  response.clone = () => ({ json: () => new Promise<unknown>(() => {}) }) as Response;

  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      timeoutMs: 20,
      fetchImpl: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        return Promise.resolve(response);
      },
    }),
    /deployment version probe timed out.*x-request-id: body-stall-request.*cf-ray: body-stall-ray/,
  );
  assert.equal(requestSignal?.aborted, true);
});

test("version identity probe reports its deadline when abort rejects the pending body read", { timeout: 500 }, async () => {
  let requestSignal: AbortSignal | undefined;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const response = new Response(new ReadableStream<Uint8Array>({
    start: controller => { bodyController = controller; },
  }), {
    headers: { "content-type": "application/json", "x-request-id": "aborted-body-request", "cf-ray": "aborted-body-ray" },
  });

  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      timeoutMs: 20,
      fetchImpl: (_url, init) => {
        requestSignal = init.signal ?? undefined;
        requestSignal?.addEventListener("abort", () => {
          bodyController?.error(new DOMException("The operation was aborted", "AbortError"));
        }, { once: true });
        return Promise.resolve(response);
      },
    }),
    /deployment version probe timed out.*x-request-id: aborted-body-request.*cf-ray: aborted-body-ray/,
  );
  assert.equal(requestSignal?.aborted, true);
});

test("version identity probe retries a stale second read after the health probe matched", async () => {
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  const responses = [
    health("1.2.3", "abc123", "health-request"),
    version("1.2.3", "oldsha", "stale-sha-request", "stale-sha-ray"),
    version("1.2.2", "abc123", "stale-version-request", "stale-version-ray"),
    version("1.2.3", "abc123", "current-version-request", "current-version-ray"),
  ];
  let elapsed = 0;
  let requestCount = 0;
  const fetchImpl = (url: URL, init: RequestInit) => {
    requests.push({ url, init });
    return Promise.resolve(responses[requestCount++]);
  };

  await waitForExpectedDeployment({
    baseUrl: "https://deployment.example",
    ...expected,
    fetchImpl,
  });
  const result = await waitForExpectedVersion({
    baseUrl: "https://deployment.example",
    ...expected,
    fetchImpl,
    now: () => elapsed,
    sleep: delay => { elapsed += delay; return Promise.resolve(); },
  });

  assert.equal(requestCount, 4);
  assert.equal(elapsed, 6_000);
  assert.equal((await result.clone().json() as Record<string, unknown>).buildSha, expected.expectedBuildSha);
  for (const request of requests) {
    assert.ok(request.url.searchParams.has("deployment-probe"));
    assert.equal(new Headers(request.init.headers).get("cache-control"), "no-cache");
  }
});

test("version identity probe times out with exact expected and observed metadata and request IDs", async () => {
  let elapsed = 0;
  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      fetchImpl: () => Promise.resolve(version("0.9.0", "stalesha", "version-request-at-timeout", "ray-at-timeout")),
      intervalMs: 2_000,
      timeoutMs: 4_000,
      now: () => elapsed,
      sleep: delay => { elapsed += delay; return Promise.resolve(); },
    }),
    error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /expected: \{"serviceVersion":"1\.2\.3","buildSha":"abc123"\}/);
      assert.match(error.message, /last received: \{"serviceVersion":"0\.9\.0","buildSha":"stalesha"\}/);
      assert.match(error.message, /response status: 200/);
      assert.match(error.message, /x-request-id: version-request-at-timeout/);
      assert.match(error.message, /cf-ray: ray-at-timeout/);
      return true;
    },
  );
  assert.equal(elapsed, 4_000);
});

test("version identity probe fails closed on malformed bodies and non-retryable statuses", async () => {
  let requests = 0;
  let sleeps = 0;
  let malformedRequestSignal: AbortSignal | undefined;
  let nonRetryableRequestSignal: AbortSignal | undefined;

  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      fetchImpl: (_url, init) => {
        requests += 1;
        malformedRequestSignal = init.signal ?? undefined;
        return Promise.resolve(new Response("not-json", { status: 200, headers: { "x-request-id": "malformed-request", "cf-ray": "malformed-ray" } }));
      },
      sleep: async () => { sleeps += 1; },
    }),
    /\/v1\/version returned malformed JSON.*x-request-id: malformed-request.*cf-ray: malformed-ray/,
  );
  assert.equal(requests, 1);
  assert.equal(sleeps, 0);
  assert.equal(malformedRequestSignal?.aborted, true);

  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      fetchImpl: (_url, init) => {
        requests += 1;
        nonRetryableRequestSignal = init.signal ?? undefined;
        return Promise.resolve(new Response("forbidden", { status: 401, headers: { "x-request-id": "denied", "cf-ray": "denied-ray" } }));
      },
      sleep: async () => { sleeps += 1; },
    }),
    /non-retryable status 401.*x-request-id: denied.*cf-ray: denied-ray/,
  );
  assert.equal(requests, 2);
  assert.equal(sleeps, 0);
  assert.equal(nonRetryableRequestSignal?.aborted, true);

  await assert.rejects(
    waitForExpectedVersion({
      baseUrl: "https://deployment.example",
      ...expected,
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ serviceVersion: "1.2.3" }), { status: 200 })),
      sleep: async () => { sleeps += 1; },
    }),
    /invalid build identity/,
  );
  assert.equal(sleeps, 0);
});
