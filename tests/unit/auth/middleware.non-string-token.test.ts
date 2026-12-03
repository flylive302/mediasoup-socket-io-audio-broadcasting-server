import { describe, it, expect, vi, beforeEach } from "vitest";

const mockVerifyJwt = vi.fn();
vi.mock("@src/auth/jwtValidator.js", () => ({
  verifyJwt: (...args: unknown[]) => mockVerifyJwt(...args),
}));

vi.mock("@src/infrastructure/redis.js", () => ({
  getRedisClient: () => ({}),
}));

vi.mock("@src/config/index.js", () => ({
  config: { CORS_ORIGINS: new Set(["https://flyliveapp.com"]) },
}));

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: {
    authAttempts: { inc: vi.fn() },
    redisDegradations: { inc: vi.fn() },
  },
}));

import { authMiddleware } from "@src/auth/middleware.js";
import { metrics } from "@src/infrastructure/metrics.js";

function socketWithToken(token: unknown) {
  return {
    id: "sock-1",
    data: {},
    handshake: {
      auth: { token },
      headers: { origin: "https://flyliveapp.com" },
    },
  };
}

describe("authMiddleware with a non-string auth.token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVerifyJwt.mockResolvedValue({ id: 42, name: "U" });
  });

  it("control: a string token passes the origin gate and reaches next()", async () => {
    const next = vi.fn();

    await authMiddleware(socketWithToken("a.b.c") as never, next);

    expect(mockVerifyJwt).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
  });

  it.each([
    ["an object", {}],
    ["a number", 12345],
  ])("token as %s: the promise resolves and next() gets an Error", async (_label, token) => {
    mockVerifyJwt.mockResolvedValue(null);
    const next = vi.fn();

    await expect(
      authMiddleware(socketWithToken(token) as never, next),
    ).resolves.toBeUndefined();

    expect(mockVerifyJwt).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "Invalid credentials" }));
    expect(metrics.authAttempts.inc).toHaveBeenCalledWith({ result: "invalid_token_type" });
  });

  it("refuses an array token at the gate with its own metric label, never reaching verifyJwt", async () => {
    const next = vi.fn();

    await authMiddleware(socketWithToken(["a.b.c"]) as never, next);

    expect(mockVerifyJwt).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "Invalid credentials" }));
    expect(metrics.authAttempts.inc).toHaveBeenCalledWith({ result: "invalid_token_type" });
  });

  it("refuses a non-string authorization header the same way", async () => {
    const socket = {
      id: "sock-1",
      data: {},
      handshake: {
        auth: {},
        headers: { origin: "https://flyliveapp.com", authorization: { bearer: "a.b.c" } },
      },
    };
    const next = vi.fn();

    await expect(authMiddleware(socket as never, next)).resolves.toBeUndefined();

    expect(mockVerifyJwt).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "Invalid credentials" }));
    expect(metrics.authAttempts.inc).toHaveBeenCalledWith({ result: "invalid_token_type" });
  });
});
