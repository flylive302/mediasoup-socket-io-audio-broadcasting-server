import { describe, expect, it, vi } from "vitest";

const PRIVATE_CAP = 3;
const LIMIT = 9;
vi.mock("@src/config/index.js", () => ({
  config: { LIVESTREAM_PRIVATE_VIEWER_CAP: 3, LIVESTREAM_WEBRTC_VIEWER_LIMIT: 9 },
}));

import {
  assertRoomHasPlace,
  roomCapOf,
  RoomFullError,
} from "@src/domains/livestream-video/livestream-room-cap.gate.js";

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

describe("the Viewer cap of a Livestream Room", () => {
  // The Host's own socket is in the count: 3 Viewers and the Host are 4 sockets.
  it.each([
    [3, null],
    [3, 0],
    [3, 3],
    [2, 2],
  ])("cap %i, %s sockets in the Room: there is a place", (cap, sockets) => {
    expect(() => assertRoomHasPlace(ROOM, VIEWER_ID, cap, room(sockets))).not.toThrow();
  });

  it.each([
    [3, 4],
    [3, 5],
    [2, 3],
  ])("cap %i, %i sockets in the Room: refused, and the refusal carries the cap", (cap, sockets) => {
    let refusal: unknown;
    try {
      assertRoomHasPlace(ROOM, VIEWER_ID, cap, room(sockets));
    } catch (err) {
      refusal = err;
    }

    expect(refusal).toBeInstanceOf(RoomFullError);
    expect(refusal).toMatchObject({ cap });
    expect((refusal as Error).message).not.toMatch(/private/i);
  });

  it("always has a place for the Host", () => {
    expect(() => assertRoomHasPlace(ROOM, HOST_ID, 3, room(50))).not.toThrow();
  });

  it("always has a place for a user who still has a socket in the Room", () => {
    const context = room(50, ["old-socket"]);

    expect(() => assertRoomHasPlace(ROOM, VIEWER_ID, 3, context)).not.toThrow();
    expect(context.clientManager.getSocketIdsByUserInRoom).toHaveBeenCalledWith(VIEWER_ID, ROOM);
  });

  it("looks up neither while the Room is under the cap", () => {
    const context = room(3);
    assertRoomHasPlace(ROOM, VIEWER_ID, 3, context);

    expect(context.roomManager.livestreamHostOf).not.toHaveBeenCalled();
    expect(context.clientManager.getSocketIdsByUserInRoom).not.toHaveBeenCalled();
  });
});

describe("which cap a Livestream Room has", () => {
  const tier = (enabled: boolean, heardPrivate: boolean, isEdge = false) =>
    ({
      livestreamHls: { enabled, isPrivate: () => heardPrivate },
      cascadeCoordinator: isEdge ? { isEdgeRoom: () => true } : null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

  it.each([
    ["stored private, tier off", true, tier(false, false), PRIVATE_CAP],
    ["stored private, tier on", true, tier(true, false), PRIVATE_CAP],
    ["stored public, but this box knows it is private", false, tier(true, true), PRIVATE_CAP],
    ["public, tier off", false, tier(false, false), LIMIT],
    ["public, tier on, a cascade edge", false, tier(true, false, true), LIMIT],
    ["public, tier on: the tier places everyone", false, tier(true, false), null],
  ])("%s", (_name, isStoredPrivate, context, cap) => {
    expect(roomCapOf(ROOM, isStoredPrivate, context)).toBe(cap);
  });
});
