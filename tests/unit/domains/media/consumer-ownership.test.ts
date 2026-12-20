import { describe, expect, it } from "vitest";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { findOwnedConsumer } from "@src/domains/media/consumer-ownership.js";

type FakeConsumer = { id: string; closed: boolean; appData: Record<string, unknown> };

function world(opts: {
  consumers: FakeConsumer[];
  clients: Record<string, string[]>;
}) {
  const cluster = {
    getConsumer: (id: string) => opts.consumers.find((c) => c.id === id),
  } as unknown as RoomMediaCluster;
  const context = {
    clientManager: {
      getClient: (socketId: string) => {
        const transports = opts.clients[socketId];
        return transports
          ? { transports: new Map(transports.map((t) => [t, "consumer"])) }
          : undefined;
      },
    },
  } as unknown as AppContext;
  const socket = (id: string) => ({ id }) as unknown as Socket;
  return { cluster, context, socket };
}

const mine: FakeConsumer = { id: "c-mine", closed: false, appData: { transportId: "t-mine" } };
const theirs: FakeConsumer = { id: "c-theirs", closed: false, appData: { transportId: "t-theirs" } };

describe("findOwnedConsumer", () => {
  const { cluster, context, socket } = world({
    consumers: [
      mine,
      theirs,
      { id: "c-closed", closed: true, appData: { transportId: "t-mine" } },
      { id: "c-legacy", closed: false, appData: {} },
      { id: "c-numeric", closed: false, appData: { transportId: 7 } },
    ],
    clients: { "s-mine": ["t-mine"], "s-theirs": ["t-theirs"] },
  });

  it("returns the consumer on one of the socket's own transports", () => {
    expect(findOwnedConsumer(cluster, "c-mine", socket("s-mine"), context)).toBe(mine);
  });

  it("refuses a consumer on another socket's transport", () => {
    expect(findOwnedConsumer(cluster, "c-theirs", socket("s-mine"), context)).toBeUndefined();
  });

  it("refuses an unknown consumer id", () => {
    expect(findOwnedConsumer(cluster, "c-none", socket("s-mine"), context)).toBeUndefined();
  });

  it("refuses a closed consumer", () => {
    expect(findOwnedConsumer(cluster, "c-closed", socket("s-mine"), context)).toBeUndefined();
  });

  it.each(["c-legacy", "c-numeric"])("refuses %s, whose transportId is not a string", (id) => {
    expect(findOwnedConsumer(cluster, id, socket("s-mine"), context)).toBeUndefined();
  });

  it("refuses when the socket has no client record", () => {
    expect(findOwnedConsumer(cluster, "c-mine", socket("s-gone"), context)).toBeUndefined();
  });
});

