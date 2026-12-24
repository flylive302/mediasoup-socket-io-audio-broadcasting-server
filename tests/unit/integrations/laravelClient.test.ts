import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@src/config/index.js", () => ({
  config: {
    LARAVEL_API_URL: "http://laravel.test",
    LARAVEL_API_TIMEOUT_MS: 50,
    LARAVEL_INTERNAL_KEY: "test-internal-key-0123456789ab",
    INSTANCE_ID: "i-test-box-1",
  },
}));

// Sentry capture is exercised elsewhere (captureLaravelFailure); stub it out here so a
// deliberately-thrown fetch failure in these tests doesn't try to reach the real SDK.
vi.mock("@sentry/node", () => ({
  withScope: vi.fn((fn: (scope: unknown) => void) =>
    fn({ setTags: vi.fn(), setFingerprint: vi.fn() }),
  ),
  captureException: vi.fn(),
}));

import { LaravelClient } from "@src/integrations/laravelClient.js";
import { metrics, metricsRegistry } from "@src/infrastructure/metrics.js";
import { withCorrelation } from "@src/infrastructure/correlation.js";

function createLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** Every scrape-relevant counter/histogram this suite touches, reset between tests. */
function resetLaravelApiMetrics() {
  metrics.laravelApiCalls.reset();
  metrics.laravelApiLatency.reset();
}

describe("LaravelClient — correlation header on outbound calls (observability-audio-quality 11)", () => {
  let client: LaravelClient;

  beforeEach(() => {
    client = new LaravelClient(createLogger());
  });

  afterEach(() => {
    client.stopPruner();
    vi.unstubAllGlobals();
  });

  it("sends X-Correlation-ID on a GET when inside a correlated operation", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { owner_id: 1, max_seats: null }));
    vi.stubGlobal("fetch", fetchMock);

    await withCorrelation("abc-123", () => client.getRoomData("42"));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect((init.headers as Record<string, string>)["X-Correlation-ID"]).toBe(
      "abc-123",
    );
  });

  it("sends X-Correlation-ID on a POST when inside a correlated operation", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { failed: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await withCorrelation("post-corr-id", () =>
      client.processGiftBatch([]),
    );

    const [, init] = fetchMock.mock.calls[0]!;
    expect((init.headers as Record<string, string>)["X-Correlation-ID"]).toBe(
      "post-corr-id",
    );
  });

  it("omits X-Correlation-ID entirely outside any correlated operation", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { owner_id: 1, max_seats: null }));
    vi.stubGlobal("fetch", fetchMock);

    await client.getRoomData("42");

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers as Record<string, string>).not.toHaveProperty(
      "X-Correlation-ID",
    );
  });
});

describe("LaravelClient — dead API metrics wired (observability-audio-quality 14)", () => {
  let client: LaravelClient;

  beforeEach(() => {
    resetLaravelApiMetrics();
    client = new LaravelClient(createLogger());
  });

  afterEach(() => {
    client.stopPruner();
    vi.unstubAllGlobals();
    resetLaravelApiMetrics();
  });

  it("increments laravelApiCalls and observes laravelApiLatency on a successful GET", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { owner_id: 7, max_seats: 8 })),
    );

    await client.getRoomData("42");

    expect(
      await metrics.laravelApiCalls.get(),
    ).toMatchObject({
      values: expect.arrayContaining([
        expect.objectContaining({
          labels: { endpoint: "/api/v1/internal/rooms/:id", status: "200" },
          value: 1,
        }),
      ]),
    });

    const latency = await metrics.laravelApiLatency.get();
    const sample = latency.values.find(
      (v) =>
        v.metricName?.endsWith("_count") &&
        v.labels.endpoint === "/api/v1/internal/rooms/:id",
    );
    expect(sample?.value).toBe(1);
  });

  it("labels a non-2xx response with its real status code, not just successes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(500, { message: "boom" })),
    );

    // getCascadeInfo swallows non-ok responses internally — the metric must still fire.
    await client.getCascadeInfo("99");

    expect(await metrics.laravelApiCalls.get()).toMatchObject({
      values: expect.arrayContaining([
        expect.objectContaining({
          labels: {
            endpoint: "/api/v1/internal/rooms/:id/cascade-info",
            status: "500",
          },
          value: 1,
        }),
      ]),
    });
  });

  it("labels a network failure as status=error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));

    await client.getMemberRole("1", "2"); // catches internally, resolves null

    expect(await metrics.laravelApiCalls.get()).toMatchObject({
      values: expect.arrayContaining([
        expect.objectContaining({
          labels: {
            endpoint: "/api/v1/internal/rooms/:id/members/:id/role",
            status: "error",
          },
          value: 1,
        }),
      ]),
    });
  });

  it("labels an AbortController timeout as status=timeout, not status=error", async () => {
    // Never resolves/rejects on its own — only the AbortController (50ms, from the
    // mocked LARAVEL_API_TIMEOUT_MS) ends it, so this exercises the REAL timeout path
    // rather than asserting the label from a hand-thrown error shape.
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: { signal: AbortSignal }) => {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }),
    );

    await expect(
      client.updateRoomStatus("5", { is_live: true, participant_count: 3 }),
    ).resolves.toBeUndefined(); // updateRoomStatus catches and logs, never throws

    expect(await metrics.laravelApiCalls.get()).toMatchObject({
      values: expect.arrayContaining([
        expect.objectContaining({
          labels: {
            endpoint: "/api/v1/internal/rooms/:id/status",
            status: "timeout",
          },
          value: 1,
        }),
      ]),
    });
  }, 10_000);

  it("labels the gift-batch endpoint literally, with no :id segment", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { failed: [] })),
    );

    await client.processGiftBatch([]);

    expect(await metrics.laravelApiCalls.get()).toMatchObject({
      values: expect.arrayContaining([
        expect.objectContaining({
          labels: {
            endpoint: "/api/v1/internal/gifts/batch",
            status: "200",
          },
        }),
      ]),
    });
  });

  it("collapses a non-numeric, non-UUID roomId to the same bounded template — never echoes it raw", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { owner_id: 1, max_seats: null })),
    );

    // roomIdSchema is z.string().min(1) — nothing stops a caller-supplied,
    // non-numeric value from reaching here. The label must not vary with it.
    await client.getRoomData("junk-not-a-real-id-8f3");

    const values = (await metrics.laravelApiCalls.get()).values;
    expect(values).toHaveLength(1);
    expect(values[0]!.labels.endpoint).toBe("/api/v1/internal/rooms/:id");
    expect(values[0]!.labels.endpoint).not.toContain("junk-not-a-real-id");
  });

  it("strips the query string so a polled endpoint keeps one bounded label", async () => {
    // getRevokedSince is the only call site whose endpoint carries a query string
    // (?since=<timestamp>) — the only template whose match depends on stripping it first.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { revoked: [], server_time: 1 })),
    );

    await client.getRevokedSince(1786000000);
    await client.getRevokedSince(1786000060); // different ?since — must NOT open a second series

    const values = (await metrics.laravelApiCalls.get()).values;
    expect(values).toHaveLength(1);
    expect(values[0]!.labels.endpoint).toBe("/api/v1/internal/users/revoked");
    expect(values[0]!.value).toBe(2);
  });

  it("a Prometheus scrape shows both metrics carrying non-zero values after exercising a call (AC#6)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { owner_id: 1, max_seats: null })),
    );

    await client.getRoomData("1");

    const body = await metricsRegistry.metrics();
    expect(body).toMatch(
      /flylive_laravel_api_calls_total\{endpoint="\/api\/v1\/internal\/rooms\/:id",status="200"\} 1/,
    );
    expect(body).toMatch(
      /flylive_laravel_api_latency_seconds_count\{endpoint="\/api\/v1\/internal\/rooms\/:id"\} 1/,
    );
  });
});

describe("LaravelClient — instance heartbeat (aws-production/24 follow-up)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the region to /instances/heartbeat with the instance header and returns ok", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new LaravelClient(createLogger());

    await expect(client.sendInstanceHeartbeat("ap-south-1")).resolves.toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://laravel.test/api/v1/internal/instances/heartbeat");
    expect(JSON.parse(String(init.body))).toEqual({ region: "ap-south-1" });
    expect((init.headers as Record<string, string>)["X-Instance-ID"]).toBe("i-test-box-1");
  });

  it("returns false (never throws) when Laravel is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const client = new LaravelClient(createLogger());

    await expect(client.sendInstanceHeartbeat("ap-south-1")).resolves.toBe(false);
  });
});

describe("LaravelClient — assertRoomPin (room-pin-owner-mismatch/01)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts room_id to /instances/pin-room with the instance header and returns true on ok", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new LaravelClient(createLogger());

    await expect(client.assertRoomPin("42")).resolves.toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://laravel.test/api/v1/internal/instances/pin-room");
    expect(JSON.parse(String(init.body))).toEqual({ room_id: 42 });
    expect((init.headers as Record<string, string>)["X-Instance-ID"]).toBe(
      "i-test-box-1",
    );
  });

  it("returns false on a non-ok response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(500, { message: "boom" })),
    );
    const client = new LaravelClient(createLogger());

    await expect(client.assertRoomPin("42")).resolves.toBe(false);
  });

  it("returns false (never throws) when fetch rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const client = new LaravelClient(createLogger());

    await expect(client.assertRoomPin("42")).resolves.toBe(false);
  });
});

describe("LaravelClient — repinRooms (room-pin-owner-mismatch/01)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parses held from the batch response like the other counters", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, { repinned: 5, unplaced: 1, remaining: 0, held: 2 }),
      ),
    );
    const client = new LaravelClient(createLogger());

    await expect(client.repinRooms(50)).resolves.toEqual({
      repinned: 5,
      unplaced: 1,
      remaining: 0,
      held: 2,
    });
  });

  it("defaults held to 0 when the response omits it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, { repinned: 5, unplaced: 1, remaining: 0 }),
      ),
    );
    const client = new LaravelClient(createLogger());

    await expect(client.repinRooms(50)).resolves.toEqual({
      repinned: 5,
      unplaced: 1,
      remaining: 0,
      held: 0,
    });
  });
});

describe("LaravelClient — getRoomData kind and is_private", () => {
  let client: LaravelClient;

  beforeEach(() => {
    client = new LaravelClient(createLogger());
  });

  afterEach(() => {
    client.stopPruner();
    vi.unstubAllGlobals();
  });

  it.each([
    [{ kind: "livestream" }, "livestream"],
    [{ kind: "audio" }, "audio"],
    [{}, "audio"],
    [{ kind: "video" }, "audio"],
    [{ kind: 1 }, "audio"],
  ])("reads kind tolerantly: %j -> %s", async (extra, expected) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(200, { owner_id: 1, max_seats: null, ...extra }),
        ),
    );

    const room = await client.getRoomData("42");

    expect(room.kind).toBe(expected);
  });

  it.each([
    [{ is_private: true }, true],
    [{ is_private: false }, false],
    [{}, null],
    [{ is_private: null }, null],
    [{ is_private: 1 }, null],
    [{ is_private: "false" }, null],
  ])("reads is_private, and anything but a boolean as unknown: %j -> %s", async (extra, expected) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(200, { owner_id: 1, max_seats: null, kind: "livestream", ...extra }),
        ),
    );

    const room = await client.getRoomData("42");

    expect(room.is_private).toBe(expected);
  });
});

describe("LaravelClient — getGoLiveVerdict", () => {
  let client: LaravelClient;

  beforeEach(() => {
    resetLaravelApiMetrics();
    client = new LaravelClient(createLogger());
  });

  afterEach(() => {
    client.stopPruner();
    vi.unstubAllGlobals();
    resetLaravelApiMetrics();
  });

  function stubJson(status: number, body: unknown) {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status, body));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function stubRawBody(raw: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "200",
        json: async () => JSON.parse(raw),
        text: async () => raw,
      }),
    );
  }

  it("calls the exact URL with the internal key", async () => {
    const fetchMock = stubJson(200, { allowed: true, code: null });

    await client.getGoLiveVerdict("42", "7");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://laravel.test/api/v1/internal/rooms/42/go-live/7");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>)["X-Internal-Key"]).toBe(
      "test-internal-key-0123456789ab",
    );
  });

  it("encodes room and user ids containing a slash", async () => {
    const fetchMock = stubJson(200, { allowed: true, code: null });

    await client.getGoLiveVerdict("a/b", "c/d");

    expect(fetchMock.mock.calls[0]![0]).toBe(
      "http://laravel.test/api/v1/internal/rooms/a%2Fb/go-live/c%2Fd",
    );
  });

  it("parses allowed:true", async () => {
    stubJson(200, { allowed: true, code: null });
    expect(await client.getGoLiveVerdict("1", "2")).toEqual({ allowed: true, code: null });
  });

  it("passes an unknown refusal code through unchanged", async () => {
    stubJson(200, { allowed: false, code: "some_future_code" });
    expect(await client.getGoLiveVerdict("1", "2")).toEqual({
      allowed: false,
      code: "some_future_code",
    });
  });

  it.each([404, 403, 500, 201])("throws on status %i", async (status) => {
    stubJson(status, { allowed: true, code: null });
    await expect(client.getGoLiveVerdict("1", "2")).rejects.toThrow(String(status));
  });

  it("throws when fetch rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    await expect(client.getGoLiveVerdict("1", "2")).rejects.toThrow("ECONNREFUSED");
  });

  it("aborts when timeoutMs elapses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          }),
      ),
    );

    await expect(client.getGoLiveVerdict("1", "2", 10)).rejects.toThrow("aborted");
  });

  it("throws on invalid JSON", async () => {
    stubRawBody("not json {");
    await expect(client.getGoLiveVerdict("1", "2")).rejects.toThrow(/Failed to parse Go Live lookup JSON/);
  });

  it("throws on a body that is not an object", async () => {
    stubJson(200, null);
    await expect(client.getGoLiveVerdict("1", "2")).rejects.toThrow(/Invalid Go Live lookup shape \(status 200\): expected object/);
  });

  it.each([
    ["allowed missing", { code: null }],
    ["allowed not boolean", { allowed: "true", code: null }],
    ["allowed:true with a string code", { allowed: true, code: "x" }],
    ["allowed:false with null code", { allowed: false, code: null }],
    ["allowed:false with empty code", { allowed: false, code: "" }],
    ["allowed:false with missing code", { allowed: false }],
    ["allowed:false with non-string code", { allowed: false, code: 5 }],
  ])("throws on %s", async (_name, body) => {
    stubJson(200, body);
    await expect(client.getGoLiveVerdict("1", "2")).rejects.toThrow(/invalid shape/);
  });

  it("labels the metric with the fixed go-live template", async () => {
    stubJson(200, { allowed: true, code: null });

    await client.getGoLiveVerdict("42", "7");

    expect(await metrics.laravelApiCalls.get()).toMatchObject({
      values: expect.arrayContaining([
        expect.objectContaining({
          labels: { endpoint: "/api/v1/internal/rooms/:id/go-live/:id", status: "200" },
          value: 1,
        }),
      ]),
    });
  });
});

describe("LaravelClient — repinRoom", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const answering = (status: number, body: unknown) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status, body));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("names the Room, and sends limit 1 beside it for an older backend", async () => {
    const fetchMock = answering(200, { success: true, room_id: 42, target: "i-other" });
    const client = new LaravelClient(createLogger());

    await client.repinRoom("42", 1_000);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://laravel.test/api/v1/internal/instances/repin-rooms");
    expect(JSON.parse(String(init.body))).toEqual({ room_id: 42, limit: 1 });
  });

  it.each([
    ["a target", 200, { success: true, room_id: 42, target: "i-other" }, "moved"],
    ["target null", 200, { success: true, room_id: 42, target: null }, "kept"],
    ["no target key (older backend)", 200, { repinned: 1, unplaced: 0, remaining: 3, held: 2 }, "unsupported"],
    ["this box as the target", 200, { success: true, room_id: 42, target: "i-test-box-1" }, "failed"],
    ["a target that is no id", 200, { success: true, room_id: 42, target: 7 }, "failed"],
    ["a server error", 500, { message: "boom" }, "failed"],
    ["a rate limit", 429, { message: "slow down" }, "failed"],
  ])("%s", async (_name, status, body, expected) => {
    answering(status, body);
    expect(await new LaravelClient(createLogger()).repinRoom("42", 1_000)).toBe(expected);
  });

  it("answers failed when the network fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    expect(await new LaravelClient(createLogger()).repinRoom("42", 1_000)).toBe("failed");
  });

  it("gives up after the time it was given", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      ),
    );
    const answer = new LaravelClient(createLogger()).repinRoom("42", 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toBe("failed");
  });

  it("does not ask for a Room id Laravel cannot know", async () => {
    const fetchMock = answering(200, { success: true, target: "i-other" });
    expect(await new LaravelClient(createLogger()).repinRoom("not-a-number", 1_000)).toBe("kept");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("LaravelClient — whenPinsSettled", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("waits for the pin-room posts of that Room, and only those", async () => {
    const endPost: Array<() => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => endPost.push(() => resolve(jsonResponse(200, { success: true })))),
      ),
    );
    const client = new LaravelClient(createLogger());
    const settled: string[] = [];
    void client.assertRoomPin("1");
    void client.assertRoomPin("2");
    void client.whenPinsSettled("1").then(() => settled.push("1"));
    void client.whenPinsSettled("3").then(() => settled.push("3"));
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

    await flush();
    expect(settled).toEqual(["3"]);
    endPost[0]!();
    await flush();
    expect(settled).toEqual(["3", "1"]);
    endPost[1]!();
  });
});
