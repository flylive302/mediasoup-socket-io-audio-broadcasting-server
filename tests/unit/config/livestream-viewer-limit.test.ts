import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REQUIRED_ENV = {
  NODE_ENV: "development",
  INSTANCE_ID_OVERRIDE: "dev-host",
  JWT_SECRET: "x".repeat(32),
  LARAVEL_API_URL: "https://example.test",
  LARAVEL_INTERNAL_KEY: "y".repeat(32),
};

describe("LIVESTREAM_WEBRTC_VIEWER_LIMIT (Viewers in a public Livestream Room)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it.each([undefined, ""])("is 300 for %j", async (value) => {
    if (value !== undefined) process.env.LIVESTREAM_WEBRTC_VIEWER_LIMIT = value;
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_WEBRTC_VIEWER_LIMIT).toBe(300);
  });

  it("takes a value from the environment and leaves the private cap alone", async () => {
    process.env.LIVESTREAM_WEBRTC_VIEWER_LIMIT = "2";
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_WEBRTC_VIEWER_LIMIT).toBe(2);
    expect(config.LIVESTREAM_PRIVATE_VIEWER_CAP).toBe(300);
  });

  it.each(["0", "-1", "2.5", "many"])("refuses %s", async (value) => {
    process.env.LIVESTREAM_WEBRTC_VIEWER_LIMIT = value;
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});
