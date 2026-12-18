/**
 * The Go Live lookup fixture is byte-identical in both repos. The backend copy is the source of
 * truth (asserted against the live endpoint by GoLiveLookupContractTest); this copy is fed
 * through MSAB's real parser. When both repos sit side by side the two files are compared.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("@src/config/index.js", () => ({
  config: {
    LARAVEL_API_URL: "http://laravel.test",
    LARAVEL_API_TIMEOUT_MS: 50,
    LARAVEL_INTERNAL_KEY: "test-internal-key-0123456789ab",
    INSTANCE_ID: "i-test-box-1",
  },
}));

vi.mock("@sentry/node", () => ({
  withScope: vi.fn(),
  captureException: vi.fn(),
}));

import { LaravelClient } from "@src/integrations/laravelClient.js";

const local = resolve(__dirname, "../../fixtures/contracts/go-live-lookup-contract.json");
const backend = resolve(__dirname, "../../../../backend/tests/Fixtures/contracts/go-live-lookup-contract.json");

function stubBody(body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "200",
      json: async () => body,
      text: async () => JSON.stringify(body),
    }),
  );
}

describe("go-live lookup contract fixture", () => {
  const fixture = JSON.parse(readFileSync(local, "utf8"));
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client = new LaravelClient(logger as any);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the allowed body parses to the same verdict through the real getGoLiveVerdict", async () => {
    stubBody(fixture.allowed);
    expect(await client.getGoLiveVerdict("1", "2")).toEqual(fixture.allowed);
    client.stopPruner();
  });

  it("the refused body parses to the same verdict through the real getGoLiveVerdict", async () => {
    stubBody(fixture.refused);
    expect(await client.getGoLiveVerdict("1", "2")).toEqual(fixture.refused);
    client.stopPruner();
  });

  it.skipIf(!existsSync(backend))("is identical to the backend copy", () => {
    expect(JSON.parse(readFileSync(backend, "utf8"))).toEqual(fixture);
  });
});

