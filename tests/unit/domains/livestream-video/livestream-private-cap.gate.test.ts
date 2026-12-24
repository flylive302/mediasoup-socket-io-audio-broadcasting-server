import { describe, expect, it, vi } from "vitest";

vi.mock("@src/config/index.js", () => ({ config: { LIVESTREAM_PRIVATE_VIEWER_CAP: 3 } }));

import {
  assertPrivateRoomHasPlace,
  RoomFullError,
} from "@src/domains/livestream-video/livestream-private-cap.gate.js";

const ROOM = "room-1";
const HOST_ID = 7;
const VIEWER_ID = 42;

/** A Room with `sockets` sockets on this box; null = the box has none. */
function room(sockets: number | null, ownSockets: string[] = []) {
  const rooms = new Map<string, Set<string>>();
  if (sockets !== null) {
    rooms.set(ROOM, new Set(Array.from({ length: sockets }, (_, i) => `s${i}`)));
  }
  const context = {
    io: { sockets: { adapter: { rooms } } },
    roomManager: { livestreamHostOf: vi.fn().mockReturnValue(String(HOST_ID)) },
    clientManager: { getSocketIdsByUserInRoom: vi.fn().mockReturnValue(ownSockets) },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return context as any;
}

describe("the Viewer cap of a private Livestream Room", () => {
  // The Host's own socket is in the count: 3 Viewers and the Host are 4 sockets.
  it.each([null, 0, 3])("cap 3, %s sockets in the Room: there is a place", (sockets) => {
    expect(() => assertPrivateRoomHasPlace(ROOM, VIEWER_ID, room(sockets))).not.toThrow();
  });

  it.each([4, 5])("cap 3, %s sockets in the Room: refused, and the refusal carries the cap", (sockets) => {
    let refusal: unknown;
    try {
      assertPrivateRoomHasPlace(ROOM, VIEWER_ID, room(sockets));
    } catch (err) {
      refusal = err;
    }

    expect(refusal).toBeInstanceOf(RoomFullError);
    expect(refusal).toMatchObject({ cap: 3 });
  });

  it("always has a place for the Host", () => {
    expect(() => assertPrivateRoomHasPlace(ROOM, HOST_ID, room(50))).not.toThrow();
  });

  it("always has a place for a user who still has a socket in the Room", () => {
    const context = room(50, ["old-socket"]);

    expect(() => assertPrivateRoomHasPlace(ROOM, VIEWER_ID, context)).not.toThrow();
    expect(context.clientManager.getSocketIdsByUserInRoom).toHaveBeenCalledWith(VIEWER_ID, ROOM);
  });

  it("looks up neither while the Room is under the cap", () => {
    const context = room(3);
    assertPrivateRoomHasPlace(ROOM, VIEWER_ID, context);

    expect(context.roomManager.livestreamHostOf).not.toHaveBeenCalled();
    expect(context.clientManager.getSocketIdsByUserInRoom).not.toHaveBeenCalled();
  });
});
