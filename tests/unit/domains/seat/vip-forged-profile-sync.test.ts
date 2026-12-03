import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: {
    eventsTotal: { inc: vi.fn() },
    eventLatency: { observe: vi.fn() },
  },
}));

import { userHandler } from "@src/domains/user/user.handler.js";
import { muteSeatHandler } from "@src/domains/seat/handlers/mute-seat.handler.js";
import { clearRoomOwner } from "@src/domains/seat/seat.owner.js";
import { ClientManager } from "@src/client/clientManager.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "room-1";
const OWNER_ID = 99;
const TARGET_ID = 7;

type Listener = (payload: unknown, ack?: unknown) => Promise<void>;

function setup({ targetVipLevel = 0 } = {}) {
  const emit = vi.fn();
  const io = {
    sockets: { sockets: new Map<string, unknown>() },
    to: vi.fn(() => ({ emit })),
  };

  const listeners = new Map<string, Listener>();
  const targetSocket = {
    id: "sock-target",
    data: {
      user: { id: TARGET_ID, name: "T", vip_level: targetVipLevel, wealth_xp: "100", charm_xp: "50" },
    },
    nsp: io,
    rooms: new Set([ROOM]),
    on: (event: string, fn: Listener) => listeners.set(event, fn),
  };
  io.sockets.sockets.set(targetSocket.id, targetSocket);

  const clientManager = new ClientManager();
  clientManager.addClient(targetSocket as never);
  clientManager.setClientRoom(targetSocket.id, ROOM);

  const context = {
    io,
    clientManager,
    userSocketRepository: {
      getSocketIds: vi.fn(async (userId: number) =>
        userId === TARGET_ID ? [targetSocket.id] : [],
      ),
    },
    laravelClient: {
      getRoomData: vi.fn().mockResolvedValue({ owner_id: OWNER_ID, max_seats: null }),
      canManageRoom: vi.fn().mockResolvedValue(false),
      getMemberRole: vi.fn().mockResolvedValue(null),
    },
    seatRepository: {
      getUserSeat: vi.fn().mockResolvedValue(2),
      setMute: vi.fn().mockResolvedValue(true),
    },
    roomManager: { getRoom: vi.fn().mockReturnValue(undefined) },
    cascadeRelay: null,
    broadcastController: { onSpeakerChange: vi.fn() },
  };

  userHandler(targetSocket as never, context as never);
  const profileSync = listeners.get("user:profileSync")!;

  const ownerSocket = {
    id: "sock-owner",
    data: { user: { id: OWNER_ID } },
    nsp: io,
    rooms: new Set([ROOM]),
  };
  const mute = muteSeatHandler(ownerSocket as never, context as never) as Listener;

  const profileUpdates = () =>
    emit.mock.calls
      .filter(([event]) => event === "user:profile_updated")
      .map(([, data]) => (data as { profile: Record<string, unknown> }).profile);

  return { context, targetSocket, profileSync, mute, profileUpdates };
}

describe("user:profileSync cannot forge VIP or XP", () => {
  beforeEach(() => clearRoomOwner(ROOM));
  afterEach(() => clearRoomOwner(ROOM));

  it("control: the owner can mute a non-VIP seated user", async () => {
    const { mute, context } = setup();
    const ack = vi.fn();

    await mute({ roomId: ROOM, userId: TARGET_ID }, ack);

    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(context.seatRepository.setMute).toHaveBeenCalledWith(ROOM, 2, true);
  });

  it("control: a genuine (JWT) VIP 9 is protected from the owner's mute", async () => {
    const { mute, context } = setup({ targetVipLevel: 9 });
    const ack = vi.fn();

    await mute({ roomId: ROOM, userId: TARGET_ID }, ack);

    expect(ack).toHaveBeenCalledWith({ success: false, error: Errors.VIP_PROTECTED });
    expect(context.userSocketRepository.getSocketIds).toHaveBeenCalledWith(TARGET_ID);
  });

  it("a self-sent vip_level does not shield the sender from the owner's mute", async () => {
    const { profileSync, mute, context } = setup({ targetVipLevel: 0 });

    await profileSync({ profile: { vip_level: 9 } }, vi.fn());
    const ack = vi.fn();
    await mute({ roomId: ROOM, userId: TARGET_ID }, ack);

    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(context.seatRepository.setMute).toHaveBeenCalledWith(ROOM, 2, true);
  });

  it.each([
    ["non-numeric", "lots-of-xp"],
    // ~1 KB: far above any real XP, far under the 16 KB socket buffer cap.
    ["unbounded", "9".repeat(1000)],
  ])("a %s wealth_xp is neither stored on the socket nor broadcast", async (_label, forged) => {
    const { profileSync, targetSocket, profileUpdates } = setup();

    await profileSync({ profile: { wealth_xp: forged } }, vi.fn());

    expect.soft(targetSocket.data.user.wealth_xp).not.toBe(forged);
    expect.soft(profileUpdates()).not.toContainEqual(
      expect.objectContaining({ wealth_xp: forged }),
    );
  });
});

describe("user:profileSync drops bad fields instead of rejecting the sync", () => {
  beforeEach(() => clearRoomOwner(ROOM));
  afterEach(() => clearRoomOwner(ROOM));

  it("keeps the stored XP when the sent one is malformed, and still applies the valid fields", async () => {
    const { profileSync, targetSocket, profileUpdates, context } = setup();
    const ack = vi.fn();

    await profileSync(
      { profile: { wealth_xp: "lots-of-xp", charm_xp: "60.5000", name: "New name" } },
      ack,
    );

    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(targetSocket.data.user).toMatchObject({
      wealth_xp: "100",
      charm_xp: "60.5000",
      name: "New name",
    });
    expect(context.clientManager.getClient(targetSocket.id)?.user).toMatchObject({
      wealth_xp: "100",
      charm_xp: "60.5000",
      name: "New name",
    });
    expect(profileUpdates()).toEqual([{ charm_xp: "60.5000", name: "New name" }]);
  });

  it("applies the live app's sync (decimal XP from balance.updated, plus vip_level) without the vip_level", async () => {
    const { profileSync, targetSocket, profileUpdates, context, mute } = setup({ targetVipLevel: 0 });
    const ack = vi.fn();

    await profileSync(
      {
        profile: {
          wealth_xp: "1234.0000",
          charm_xp: "98765432101",
          vip_level: 9,
          gender: 2,
          frame_id: null,
          name: "New name",
        },
      },
      ack,
    );

    expect(ack).toHaveBeenCalledWith({ success: true });
    const applied = {
      wealth_xp: "1234.0000",
      charm_xp: "98765432101",
      gender: 2,
      frame_id: null,
      name: "New name",
      vip_level: 0,
    };
    expect(targetSocket.data.user).toMatchObject(applied);
    expect(context.clientManager.getClient(targetSocket.id)?.user).toMatchObject(applied);
    expect(profileUpdates()).toHaveLength(1);
    expect(profileUpdates()[0]).not.toHaveProperty("vip_level");

    const muteAck = vi.fn();
    await mute({ roomId: ROOM, userId: TARGET_ID }, muteAck);
    expect(muteAck).toHaveBeenCalledWith({ success: true });
  });

  it.each([
    ["a string", "male"],
    ["out of range", 99],
    ["a fraction", 1.5],
  ])("drops a gender that is %s and keeps the rest", async (_label, forged) => {
    const { profileSync, targetSocket, profileUpdates } = setup();
    const ack = vi.fn();

    await profileSync({ profile: { gender: forged, name: "New name" } }, ack);

    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(targetSocket.data.user).not.toHaveProperty("gender");
    expect(targetSocket.data.user).toMatchObject({ name: "New name" });
    expect(profileUpdates()).toEqual([{ name: "New name" }]);
  });

  it("acks a sync whose every field was dropped without broadcasting an empty update", async () => {
    const { profileSync, profileUpdates } = setup();
    const ack = vi.fn();

    await profileSync({ profile: { vip_level: 9, wealth_xp: "lots-of-xp" } }, ack);

    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(profileUpdates()).toEqual([]);
  });
});
