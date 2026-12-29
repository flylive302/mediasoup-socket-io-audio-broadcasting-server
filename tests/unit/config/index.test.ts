/**
 * Config production-mode startup assertions.
 *
 * Each test sets the env, then `vi.resetModules()` and dynamic-imports the
 * config module so Zod re-parses with the new env. INSTANCE_ID_OVERRIDE
 * sidesteps IMDSv2 in unit tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REQUIRED_ENV = {
  JWT_SECRET: "x".repeat(32),
  LARAVEL_API_URL: "https://example.test",
  LARAVEL_INTERNAL_KEY: "y".repeat(32),
  // F-16: production now requires TURN keys; set them by default so the other
  // production assertions can be exercised in isolation.
  CLOUDFLARE_TURN_API_KEY: "t".repeat(32),
  CLOUDFLARE_TURN_KEY_ID: "k".repeat(16),
};

describe("config assertions", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("passes in development with no cascade vars", async () => {
    process.env.NODE_ENV = "development";
    process.env.INSTANCE_ID_OVERRIDE = "dev-host";

    const { config, initializeConfig } = await import("@src/config/index.js");
    await initializeConfig();
    expect(config.INSTANCE_ID).toBe("dev-host");
  });

  it("passes in production with cascade disabled, affinity attested, and INSTANCE_ID resolved", async () => {
    process.env.NODE_ENV = "production";
    process.env.CASCADE_ENABLED = "false";
    // aws-app-affinity/12: cascade off now requires an affinity attestation
    // (the reverse boot assertion) — this test previously passed with no
    // affinity var set at all, which is exactly the unguarded direction the
    // ticket closes. Updated deliberately, not a silently moved goalpost.
    process.env.AFFINITY_ENABLED = "true";
    process.env.INSTANCE_ID_OVERRIDE = "i-prod-1";

    const { config, initializeConfig } = await import("@src/config/index.js");
    await initializeConfig();
    expect(config.INSTANCE_ID).toBe("i-prod-1");
  });

  it("passes in production with cascade enabled and all required vars set", async () => {
    process.env.NODE_ENV = "production";
    process.env.CASCADE_ENABLED = "true";
    process.env.INTERNAL_API_KEY = "z".repeat(32);
    process.env.PUBLIC_IP = "1.2.3.4";
    process.env.INSTANCE_ID_OVERRIDE = "i-prod-2";

    const { initializeConfig } = await import("@src/config/index.js");
    await expect(initializeConfig()).resolves.not.toThrow();
  });

  it("throws in production when cascade enabled but INTERNAL_API_KEY is missing", async () => {
    process.env.NODE_ENV = "production";
    process.env.CASCADE_ENABLED = "true";
    process.env.INTERNAL_API_KEY = "";
    process.env.PUBLIC_IP = "1.2.3.4";
    process.env.INSTANCE_ID_OVERRIDE = "i-prod-3";

    const { initializeConfig } = await import("@src/config/index.js");
    await expect(initializeConfig()).rejects.toThrow(/INTERNAL_API_KEY/);
  });

  it("throws in production when cascade enabled but PUBLIC_IP is empty", async () => {
    process.env.NODE_ENV = "production";
    process.env.CASCADE_ENABLED = "true";
    process.env.INTERNAL_API_KEY = "z".repeat(32);
    process.env.PUBLIC_IP = "";
    process.env.INSTANCE_ID_OVERRIDE = "i-prod-4";

    const { initializeConfig } = await import("@src/config/index.js");
    await expect(initializeConfig()).rejects.toThrow(/PUBLIC_IP/);
  });

  // aws-app-affinity/12: the full flag x flag matrix. Both assertions are of
  // the form "flag is on the dangerous side AND its prerequisite is missing
  // → throw" — cascade-on guards its own secrets, cascade-off guards on
  // affinity. Neither must fire in a valid configuration, and cascade-off
  // must not resurrect the cascade-on secret requirements (symmetry).
  describe("cascade x affinity matrix", () => {
    it("cascade on, affinity on: passes (cascade's own prerequisites still required)", async () => {
      process.env.NODE_ENV = "production";
      process.env.CASCADE_ENABLED = "true";
      process.env.AFFINITY_ENABLED = "true";
      process.env.INTERNAL_API_KEY = "z".repeat(32);
      process.env.PUBLIC_IP = "1.2.3.4";
      process.env.INSTANCE_ID_OVERRIDE = "i-matrix-on-on";

      const { initializeConfig } = await import("@src/config/index.js");
      await expect(initializeConfig()).resolves.not.toThrow();
    });

    it("cascade on, affinity off: passes (affinity is irrelevant while cascade covers routing)", async () => {
      process.env.NODE_ENV = "production";
      process.env.CASCADE_ENABLED = "true";
      process.env.AFFINITY_ENABLED = "false";
      process.env.INTERNAL_API_KEY = "z".repeat(32);
      process.env.PUBLIC_IP = "1.2.3.4";
      process.env.INSTANCE_ID_OVERRIDE = "i-matrix-on-off";

      const { initializeConfig } = await import("@src/config/index.js");
      await expect(initializeConfig()).resolves.not.toThrow();
    });

    it("cascade off, affinity on: passes WITHOUT INTERNAL_API_KEY or PUBLIC_IP (symmetry)", async () => {
      process.env.NODE_ENV = "production";
      process.env.CASCADE_ENABLED = "false";
      process.env.AFFINITY_ENABLED = "true";
      process.env.INTERNAL_API_KEY = "";
      process.env.PUBLIC_IP = "";
      process.env.INSTANCE_ID_OVERRIDE = "i-matrix-off-on";

      const { initializeConfig } = await import("@src/config/index.js");
      await expect(initializeConfig()).resolves.not.toThrow();
    });

    it("cascade off, affinity off: throws naming both flags", async () => {
      process.env.NODE_ENV = "production";
      process.env.CASCADE_ENABLED = "false";
      process.env.AFFINITY_ENABLED = "false";
      process.env.INSTANCE_ID_OVERRIDE = "i-matrix-off-off";

      const { initializeConfig } = await import("@src/config/index.js");
      await expect(initializeConfig()).rejects.toThrow(
        /CASCADE_ENABLED=false requires AFFINITY_ENABLED=true/,
      );
    });
  });

  it("throws in production when TURN keys are missing (F-16)", async () => {
    process.env.NODE_ENV = "production";
    process.env.CASCADE_ENABLED = "false";
    process.env.INSTANCE_ID_OVERRIDE = "i-prod-turn";
    delete process.env.CLOUDFLARE_TURN_API_KEY;
    delete process.env.CLOUDFLARE_TURN_KEY_ID;

    const { initializeConfig } = await import("@src/config/index.js");
    await expect(initializeConfig()).rejects.toThrow(/CLOUDFLARE_TURN/);
  });

  it("throws in production when INSTANCE_ID resolves to 'unknown'", async () => {
    process.env.NODE_ENV = "production";
    process.env.CASCADE_ENABLED = "false";
    process.env.INSTANCE_ID_OVERRIDE = "unknown";

    const { initializeConfig } = await import("@src/config/index.js");
    await expect(initializeConfig()).rejects.toThrow(/INSTANCE_ID/);
  });

  it("does NOT throw in development even when cascade vars are missing", async () => {
    process.env.NODE_ENV = "development";
    process.env.CASCADE_ENABLED = "true";
    process.env.INTERNAL_API_KEY = "";
    process.env.PUBLIC_IP = "";
    process.env.INSTANCE_ID_OVERRIDE = "dev";

    const { initializeConfig } = await import("@src/config/index.js");
    await expect(initializeConfig()).resolves.not.toThrow();
  });

  // 02-derive-worker-count-and-assert-vcpu-floor
  describe("MEDIASOUP_NUM_WORKERS derivation + vCPU floor", () => {
    it.each([
      [3, 2],
      [4, 3],
      [8, 7],
      [16, 15],
    ])("derives vCPU - 1 workers (%i vCPU -> %i workers) when unset", async (vcpuCount, expectedWorkers) => {
      vi.doMock("os", async (importOriginal) => {
        const actual = await importOriginal<typeof import("os")>();
        return {
          ...actual,
          cpus: () => Array.from({ length: vcpuCount }, () => ({}) as never),
        };
      });
      delete process.env.MEDIASOUP_NUM_WORKERS;
      process.env.NODE_ENV = "development";
      process.env.INSTANCE_ID_OVERRIDE = "dev-derive";

      const { config } = await import("@src/config/index.js");
      expect(config.MEDIASOUP_NUM_WORKERS).toBe(expectedWorkers);

      vi.doUnmock("os");
    });

    it("an explicit MEDIASOUP_NUM_WORKERS overrides the derivation", async () => {
      vi.doMock("os", async (importOriginal) => {
        const actual = await importOriginal<typeof import("os")>();
        return {
          ...actual,
          cpus: () => Array.from({ length: 16 }, () => ({}) as never),
        };
      });
      process.env.MEDIASOUP_NUM_WORKERS = "5";
      process.env.NODE_ENV = "development";
      process.env.INSTANCE_ID_OVERRIDE = "dev-override";

      const { config } = await import("@src/config/index.js");
      expect(config.MEDIASOUP_NUM_WORKERS).toBe(5);

      vi.doUnmock("os");
    });

    it("fails to boot in production below the vCPU floor (derived)", async () => {
      vi.doMock("os", async (importOriginal) => {
        const actual = await importOriginal<typeof import("os")>();
        return {
          ...actual,
          cpus: () => Array.from({ length: 2 }, () => ({}) as never), // 2 vCPU -> 1 worker, below the floor
        };
      });
      delete process.env.MEDIASOUP_NUM_WORKERS;
      process.env.NODE_ENV = "production";
      process.env.CASCADE_ENABLED = "false";
      process.env.AFFINITY_ENABLED = "true"; // isolate the vCPU-floor assertion from aws-app-affinity/12's reverse check
      process.env.INSTANCE_ID_OVERRIDE = "i-prod-lowcpu";

      const { initializeConfig } = await import("@src/config/index.js");
      await expect(initializeConfig()).rejects.toThrow(/MEDIASOUP_NUM_WORKERS/);

      vi.doUnmock("os");
    });

    it("fails to boot in production when an explicit override is itself below the floor", async () => {
      process.env.MEDIASOUP_NUM_WORKERS = "1";
      process.env.NODE_ENV = "production";
      process.env.CASCADE_ENABLED = "false";
      process.env.AFFINITY_ENABLED = "true"; // isolate the vCPU-floor assertion from aws-app-affinity/12's reverse check
      process.env.INSTANCE_ID_OVERRIDE = "i-prod-lowworkers";

      const { initializeConfig } = await import("@src/config/index.js");
      await expect(initializeConfig()).rejects.toThrow(/MEDIASOUP_NUM_WORKERS/);
    });

    it("passes in production at exactly the floor (3 vCPU -> 2 workers)", async () => {
      vi.doMock("os", async (importOriginal) => {
        const actual = await importOriginal<typeof import("os")>();
        return {
          ...actual,
          cpus: () => Array.from({ length: 3 }, () => ({}) as never),
        };
      });
      delete process.env.MEDIASOUP_NUM_WORKERS;
      process.env.NODE_ENV = "production";
      process.env.CASCADE_ENABLED = "false";
      process.env.AFFINITY_ENABLED = "true"; // isolate the vCPU-floor assertion from aws-app-affinity/12's reverse check
      process.env.INSTANCE_ID_OVERRIDE = "i-prod-floor";

      const { initializeConfig } = await import("@src/config/index.js");
      await expect(initializeConfig()).resolves.not.toThrow();

      vi.doUnmock("os");
    });
  });

  // platform-security 06: pin the PARSED default value of the auth-gate
  // fail-policy flags directly against the Zod schema — not just via a
  // downstream gate's behavior — so "defaults reproduce today's fail-OPEN
  // production behavior exactly" is a regression-guarded fact, not an
  // inference. Both flags share `booleanEnvSchemaDefaultTrue`, which (unlike
  // the plain `booleanEnvSchema` used by RATE_LIMIT_FAIL_OPEN) must treat an
  // explicit-but-EMPTY env value the same as unset — a templated cloud-init
  // file or blank `.env` line produces `""`, not `undefined`, and `""`
  // bypasses Zod's `.default()` entirely.
  describe("auth-gate fail-policy defaults (platform-security 06)", () => {
    it.each([
      ["JWT_REVOCATION_FAIL_OPEN"],
      ["ROOM_BLOCK_FAIL_OPEN"],
    ] as const)("%s: unset env resolves to true (fail-open)", async (key) => {
      delete process.env[key];

      const { config } = await import("@src/config/index.js");
      expect(config[key]).toBe(true);
    });

    it.each([
      ["JWT_REVOCATION_FAIL_OPEN"],
      ["ROOM_BLOCK_FAIL_OPEN"],
    ] as const)(
      "%s: explicit empty string still resolves to true (fail-open) — the bug this schema exists to avoid",
      async (key) => {
        process.env[key] = "";

        const { config } = await import("@src/config/index.js");
        expect(config[key]).toBe(true);
      },
    );

    it.each([
      ["JWT_REVOCATION_FAIL_OPEN"],
      ["ROOM_BLOCK_FAIL_OPEN"],
    ] as const)("%s: 'true'/'1' resolve to true", async (key) => {
      process.env[key] = "true";
      const trueResult = await import("@src/config/index.js");
      expect(trueResult.config[key]).toBe(true);

      vi.resetModules();
      process.env[key] = "1";
      const oneResult = await import("@src/config/index.js");
      expect(oneResult.config[key]).toBe(true);
    });

    it.each([
      ["JWT_REVOCATION_FAIL_OPEN"],
      ["ROOM_BLOCK_FAIL_OPEN"],
    ] as const)(
      "%s: only explicit 'false'/'0' resolve to false (fail-closed)",
      async (key) => {
        process.env[key] = "false";
        const falseResult = await import("@src/config/index.js");
        expect(falseResult.config[key]).toBe(false);

        vi.resetModules();
        process.env[key] = "0";
        const zeroResult = await import("@src/config/index.js");
        expect(zeroResult.config[key]).toBe(false);
      },
    );

    it.each([
      ["JWT_REVOCATION_FAIL_OPEN"],
      ["ROOM_BLOCK_FAIL_OPEN"],
    ] as const)("%s: an unrecognized value fails startup", async (key) => {
      process.env[key] = "yes";

      await expect(import("@src/config/index.js")).rejects.toThrow();
    });
  });
});

describe("SOCKET_PING_TIMEOUT_MS (gift-burst-ping-timeout)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("defaults to 60 s when unset", async () => {
    const { config } = await import("@src/config/index.js");
    expect(config.SOCKET_PING_TIMEOUT_MS).toBe(60_000);
  });

  it("defaults to 60 s when empty", async () => {
    process.env.SOCKET_PING_TIMEOUT_MS = "";
    const { config } = await import("@src/config/index.js");
    expect(config.SOCKET_PING_TIMEOUT_MS).toBe(60_000);
  });

  it("rejects a value below the 20 s Socket.IO default so a typo cannot sever live clients", async () => {
    process.env.SOCKET_PING_TIMEOUT_MS = "5000";
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});

describe("SOCKET_PING_INTERVAL_MS (seat-retention-outlives-heartbeat, ticket 02)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("defaults to 25 s when unset", async () => {
    const { config } = await import("@src/config/index.js");
    expect(config.SOCKET_PING_INTERVAL_MS).toBe(25_000);
  });

  it("defaults to 25 s when empty", async () => {
    process.env.SOCKET_PING_INTERVAL_MS = "";
    const { config } = await import("@src/config/index.js");
    expect(config.SOCKET_PING_INTERVAL_MS).toBe(25_000);
  });

  it("accepts an explicit value within [5s, 60s]", async () => {
    process.env.SOCKET_PING_INTERVAL_MS = "10000";
    const { config } = await import("@src/config/index.js");
    expect(config.SOCKET_PING_INTERVAL_MS).toBe(10_000);
  });
});

describe("SEAT_RETENTION_GRACE_MS vs heartbeat window (ticket 02)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("defaults to 120 s", async () => {
    const { config } = await import("@src/config/index.js");
    expect(config.SEAT_RETENTION_GRACE_MS).toBe(120_000);
  });

  it("rejects a grace below pingInterval + pingTimeout + 10s, naming SEAT_RETENTION_GRACE_MS", async () => {
    process.env.SOCKET_PING_INTERVAL_MS = "25000";
    process.env.SOCKET_PING_TIMEOUT_MS = "60000";
    process.env.SEAT_RETENTION_GRACE_MS = "94999"; // floor is 95000
    await expect(import("@src/config/index.js")).rejects.toThrow(
      /SEAT_RETENTION_GRACE_MS/,
    );
  });

  it("accepts a grace exactly at the floor (pingInterval + pingTimeout + 10s)", async () => {
    process.env.SOCKET_PING_INTERVAL_MS = "25000";
    process.env.SOCKET_PING_TIMEOUT_MS = "60000";
    process.env.SEAT_RETENTION_GRACE_MS = "95000";
    const { config } = await import("@src/config/index.js");
    expect(config.SEAT_RETENTION_GRACE_MS).toBe(95_000);
  });
});

describe("LIVESTREAM_VIDEO_ENABLED", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("is off when unset", async () => {
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_VIDEO_ENABLED).toBe(false);
  });

  it("is off when empty", async () => {
    process.env.LIVESTREAM_VIDEO_ENABLED = "";
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_VIDEO_ENABLED).toBe(false);
  });

  it('is on for "true"', async () => {
    process.env.LIVESTREAM_VIDEO_ENABLED = "true";
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_VIDEO_ENABLED).toBe(true);
  });
});

describe("LIVESTREAM_ENTRY_* (entry animations in Livestream Rooms)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("defaults to a 5 min dedupe and 2 entries per second when unset", async () => {
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_ENTRY_DEDUPE_TTL_SEC).toBe(300);
    expect(config.LIVESTREAM_ENTRY_MAX_PER_SEC).toBe(2);
  });

  it("an empty value still takes the default, not zero", async () => {
    process.env.LIVESTREAM_ENTRY_DEDUPE_TTL_SEC = "";
    process.env.LIVESTREAM_ENTRY_MAX_PER_SEC = "";
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_ENTRY_DEDUPE_TTL_SEC).toBe(300);
    expect(config.LIVESTREAM_ENTRY_MAX_PER_SEC).toBe(2);
  });

  it("accepts explicit values", async () => {
    process.env.LIVESTREAM_ENTRY_DEDUPE_TTL_SEC = "600";
    process.env.LIVESTREAM_ENTRY_MAX_PER_SEC = "5";
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_ENTRY_DEDUPE_TTL_SEC).toBe(600);
    expect(config.LIVESTREAM_ENTRY_MAX_PER_SEC).toBe(5);
  });

  it("refuses zero, which would silently turn every entry off", async () => {
    process.env.LIVESTREAM_ENTRY_MAX_PER_SEC = "0";
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});

describe("LIVESTREAM_QUALITY_CEILING_* (Auto picture ceiling per network)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("defaults to high on Wi-Fi and low on mobile data when unset", async () => {
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_QUALITY_CEILING_WIFI).toBe("high");
    expect(config.LIVESTREAM_QUALITY_CEILING_CELLULAR).toBe("low");
  });

  it("an empty value still takes the default instead of failing boot", async () => {
    process.env.LIVESTREAM_QUALITY_CEILING_WIFI = "";
    process.env.LIVESTREAM_QUALITY_CEILING_CELLULAR = "";
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_QUALITY_CEILING_WIFI).toBe("high");
    expect(config.LIVESTREAM_QUALITY_CEILING_CELLULAR).toBe("low");
  });

  it("accepts explicit values", async () => {
    process.env.LIVESTREAM_QUALITY_CEILING_WIFI = "low";
    process.env.LIVESTREAM_QUALITY_CEILING_CELLULAR = "high";
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_QUALITY_CEILING_WIFI).toBe("low");
    expect(config.LIVESTREAM_QUALITY_CEILING_CELLULAR).toBe("high");
  });

  it.each(["hd", "720p", "HIGH"])("refuses %s at boot", async (value) => {
    process.env.LIVESTREAM_QUALITY_CEILING_CELLULAR = value;
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});

describe("RATE_LIMIT_VIDEO_QUALITY_* (video:setQuality)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("defaults to 3 switches per 3 s when unset or empty", async () => {
    process.env.RATE_LIMIT_VIDEO_QUALITY_PER_WINDOW = "";
    const { config } = await import("@src/config/index.js");
    expect(config.RATE_LIMIT_VIDEO_QUALITY_PER_WINDOW).toBe(3);
    expect(config.RATE_LIMIT_VIDEO_QUALITY_WINDOW_SECONDS).toBe(3);
  });

  it("refuses zero, which would block every switch", async () => {
    process.env.RATE_LIMIT_VIDEO_QUALITY_PER_WINDOW = "0";
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});

describe("RATE_LIMIT_LIVESTREAM_VIEWERS_* (livestream:viewers)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it("defaults to 20 pages per 10 s when unset or empty", async () => {
    process.env.RATE_LIMIT_LIVESTREAM_VIEWERS_PER_WINDOW = "";
    process.env.RATE_LIMIT_LIVESTREAM_VIEWERS_WINDOW_SECONDS = "";
    const { config } = await import("@src/config/index.js");
    expect(config.RATE_LIMIT_LIVESTREAM_VIEWERS_PER_WINDOW).toBe(20);
    expect(config.RATE_LIMIT_LIVESTREAM_VIEWERS_WINDOW_SECONDS).toBe(10);
  });

  it("refuses zero, which would refuse every page", async () => {
    process.env.RATE_LIMIT_LIVESTREAM_VIEWERS_PER_WINDOW = "0";
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});

describe("LIVESTREAM_AWAY_TIMEOUT_MS (a Host who stays away)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV, NODE_ENV: "development", INSTANCE_ID_OVERRIDE: "dev-host" } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it.each([undefined, ""])("is two minutes for %j", async (value) => {
    if (value !== undefined) process.env.LIVESTREAM_AWAY_TIMEOUT_MS = value;
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_AWAY_TIMEOUT_MS).toBe(120_000);
  });

  it("takes a value from the environment", async () => {
    process.env.LIVESTREAM_AWAY_TIMEOUT_MS = "300000";
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_AWAY_TIMEOUT_MS).toBe(300_000);
  });

  // Node fires a timer above 2^31-1 ms at once, which would end every live at the first pause.
  it.each(["0", "2147483648"])("refuses %s, which would end a live at once", async (value) => {
    process.env.LIVESTREAM_AWAY_TIMEOUT_MS = value;
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});

describe("LIVESTREAM_HLS_LOCK_RECHECK_MS", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it.each([
    [undefined, 30_000],
    ["", 30_000],
    ["5000", 5_000],
  ])("%s: %i ms", async (value, expected) => {
    if (value !== undefined) process.env.LIVESTREAM_HLS_LOCK_RECHECK_MS = value;
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_HLS_LOCK_RECHECK_MS).toBe(expected);
  });

  it.each(["0", "999", "2147483648"])("refuses %s, a timer that would never rest", async (value) => {
    process.env.LIVESTREAM_HLS_LOCK_RECHECK_MS = value;
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});

describe("LIVESTREAM_HLS_ENABLED and LIVESTREAM_WEBRTC_VIEWER_LIMIT", () => {
  const original = { ...process.env };
  const R2 = {
    HLS_R2_ENDPOINT: "https://acct.r2.test",
    HLS_R2_ACCESS_KEY_ID: "id",
    HLS_R2_SECRET_ACCESS_KEY: "secret",
    HLS_R2_BUCKET: "bucket",
    HLS_PUBLIC_BASE_URL: "https://live.test",
  };

  beforeEach(() => {
    process.env = { ...REQUIRED_ENV } as NodeJS.ProcessEnv;
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...original };
    vi.resetModules();
  });

  it.each([[undefined], [""], ["false"]])("%s: off, and no R2 setting is asked for", async (value) => {
    if (value !== undefined) process.env.LIVESTREAM_HLS_ENABLED = value;
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_HLS_ENABLED).toBe(false);
    expect(config.LIVESTREAM_WEBRTC_VIEWER_LIMIT).toBe(300);
  });

  it("on with every R2 setting: accepted, without the audio tier", async () => {
    Object.assign(process.env, R2, {
      LIVESTREAM_HLS_ENABLED: "true",
      LIVESTREAM_WEBRTC_VIEWER_LIMIT: "50",
    });
    const { config } = await import("@src/config/index.js");
    expect(config.LIVESTREAM_HLS_ENABLED).toBe(true);
    expect(config.BROADCAST_HLS_ENABLED).toBe(false);
    expect(config.LIVESTREAM_WEBRTC_VIEWER_LIMIT).toBe(50);
  });

  it.each(Object.keys(R2))("on without %s: refused at start", async (missing) => {
    Object.assign(process.env, R2, { LIVESTREAM_HLS_ENABLED: "true" });
    delete process.env[missing];
    await expect(import("@src/config/index.js")).rejects.toThrow();
  });
});
