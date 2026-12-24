import { beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({
  LIVESTREAM_VIDEO_ENABLED: true,
  AFFINITY_ENABLED: true,
  RATE_LIMIT_LIVESTREAM_VIEWERS_PER_WINDOW: 20,
  RATE_LIMIT_LIVESTREAM_VIEWERS_WINDOW_SECONDS: 10,
}));

// `src/config` validates env via Zod at module load and `process.env` is empty in CI.
vi.mock("@src/config/index.js", () => ({ config: flags }));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: { eventsTotal: { inc: vi.fn() }, eventLatency: { observe: vi.fn() } },
}));

import { livestreamViewersHandler } from "@src/domains/livestream-video/livestream-viewers.handler.js";
import { clearRoomOwner } from "@src/domains/seat/seat.owner.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "room-1";
const HOST_ID = 42;

interface Row {
  userId: number;
  name: string;
  avatar: string | null;
}
interface Ack {
  success: boolean;
  error?: string;
  viewers: Row[];
  nextCursor: string | null;
}
type FakeSocket = { data: { user?: Record<string, unknown> } };

const member = (id: number, over: Record<string, unknown> = {}): FakeSocket => ({
  data: {
    user: {
      id,
      name: `User ${id}`,
      avatar: `https://cdn.example.com/${id}.jpg`,
      email: `${id}@example.com`,
      phone: "+100000",
      coins: "999",
      ...over,
    },
  },
});
const host = member(HOST_ID);
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

interface Setup {
  kind?: "audio" | "livestream";
  ownerId?: number;
  ownerFails?: boolean;
  seat?: number | null;
  allowed?: boolean;
  local?: FakeSocket[] | Error;
  fleet?: FakeSocket[];
}

function makeContext(opts: Setup = {}) {
  const sockets = {
    local: opts.local ?? [host],
    fleet: opts.fleet ?? [],
  };
  const answer = (list: FakeSocket[] | Error) =>
    list instanceof Error ? Promise.reject(list) : Promise.resolve([...list]);
  const fetchLocal = vi.fn(() => answer(sockets.local));
  const fetchFleet = vi.fn(() => answer(sockets.fleet));
  const context = {
    io: { in: vi.fn(() => ({ local: { fetchSockets: fetchLocal }, fetchSockets: fetchFleet })) },
    roomManager: { getRoom: vi.fn(() => ({ kind: opts.kind ?? "livestream" })) },
    laravelClient: {
      getRoomData: opts.ownerFails
        ? vi.fn().mockRejectedValue(new Error("laravel down"))
        : vi.fn().mockResolvedValue({
            owner_id: opts.ownerId ?? HOST_ID,
            kind: opts.kind ?? "livestream",
            max_seats: null,
          }),
    },
    seatRepository: { getUserSeat: vi.fn().mockResolvedValue(opts.seat === undefined ? 0 : opts.seat) },
    rateLimiter: { isAllowed: vi.fn().mockResolvedValue(opts.allowed ?? true) },
    cascadeCoordinator: null,
  };
  return { context, sockets, fetchLocal, fetchFleet };
}

async function list(
  { context }: ReturnType<typeof makeContext>,
  cursor?: string,
  rooms: string[] = [ROOM],
): Promise<Ack> {
  const ack = vi.fn();
  const socket = { ...host, rooms: new Set(rooms) };
  await livestreamViewersHandler(socket as never, context as never)(
    { roomId: ROOM, ...(cursor !== undefined && { cursor }) },
    ack,
  );
  expect(ack).toHaveBeenCalledOnce();
  return ack.mock.calls[0]![0] as Ack;
}

async function walk(world: ReturnType<typeof makeContext>, betweenPages: (page: number) => void = () => {}) {
  const pages: number[][] = [];
  let cursor: string | undefined;
  for (;;) {
    const ack = await list(world, cursor);
    pages.push(ack.viewers.map((v) => v.userId));
    if (ack.nextCursor === null) return pages;
    cursor = ack.nextCursor;
    betweenPages(pages.length);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRoomOwner(ROOM);
  flags.AFFINITY_ENABLED = true;
  flags.LIVESTREAM_VIDEO_ENABLED = true;
});

describe("livestream:viewers — the list", () => {
  it("answers the Host with one row per Viewer, the Host left out", async () => {
    const ack = await list(makeContext({ local: [member(9), host, member(3), member(9)] }));

    expect(ack).toEqual({
      success: true,
      viewers: [
        { userId: 3, name: "User 3", avatar: "https://cdn.example.com/3.jpg" },
        { userId: 9, name: "User 9", avatar: "https://cdn.example.com/9.jpg" },
      ],
      nextCursor: null,
    });
  });

  it("gives a row exactly userId, name and avatar", async () => {
    const ack = await list(makeContext({ local: [host, member(3)] }));

    expect(Object.keys(ack.viewers[0]!).sort()).toEqual(["avatar", "name", "userId"]);
  });

  it.each([null, "", undefined])("sends photo %j as null", async (avatar) => {
    const ack = await list(makeContext({ local: [host, member(3, { avatar })] }));

    expect(ack.viewers).toEqual([{ userId: 3, name: "User 3", avatar: null }]);
  });

  it("still answers after the video flag was flipped off mid-live", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = false;

    expect((await list(makeContext({ local: [host, member(3)] }))).viewers).toHaveLength(1);
  });
});

describe("livestream:viewers — paging", () => {
  const VIEWERS = ids(1001, 1300);

  it("walks 300 Viewers in pages of 30, each exactly once, ending with null", async () => {
    const local = [host, ...VIEWERS.map((id) => member(id)).reverse(), member(1150)];

    const pages = await walk(makeContext({ local }));

    expect(pages.map((p) => p.length)).toEqual(Array(10).fill(30));
    expect(pages.flat()).toEqual(VIEWERS);
  });

  it.each([
    [30, [30]],
    [31, [30, 1]],
  ])("%i Viewers give pages of %j", async (count, sizes) => {
    const pages = await walk(makeContext({ local: [host, ...ids(1, count).map((id) => member(id + 100))] }));

    expect(pages.map((p) => p.length)).toEqual(sizes);
  });

  it("never repeats or skips a Viewer who stays while others leave and join", async () => {
    const world = makeContext({ local: [host, ...VIEWERS.map((id) => member(id))] });
    // 1030 is the Viewer the first cursor points at.
    const leavers = [1005, 1030, 1200];

    const pages = await walk(world, (page) => {
      if (page !== 1) return;
      const stay = (world.sockets.local as FakeSocket[]).filter(
        (s) => !leavers.includes(s.data.user!.id as number),
      );
      world.sockets.local = [member(2), member(1_500), ...stay];
    });

    const seen = pages.flat();
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining(VIEWERS.filter((id) => !leavers.includes(id))));
    expect(seen).toContain(1_500);
  });

  it("answers an empty last page when everyone past the cursor left", async () => {
    const ack = await list(makeContext({ local: [host, member(3)] }), "50");

    expect(ack).toEqual({ success: true, viewers: [], nextCursor: null });
  });
});

describe("livestream:viewers — where the sockets are read", () => {
  it("affinity on with local Viewers: no fleet read", async () => {
    const world = makeContext({ local: [host, member(3)], fleet: [host, member(3), member(4)] });

    expect((await list(world)).viewers.map((v) => v.userId)).toEqual([3]);
    expect(world.fetchFleet).not.toHaveBeenCalled();
  });

  it("affinity on, a later page past the last local Viewer: still no fleet read", async () => {
    const world = makeContext({ local: [host, member(3)], fleet: [host, member(3), member(99)] });

    expect((await list(world, "3")).viewers).toEqual([]);
    expect(world.fetchFleet).not.toHaveBeenCalled();
  });

  it("affinity on with only the Host local: reads the fleet", async () => {
    const world = makeContext({ local: [host], fleet: [host, member(4)] });

    expect((await list(world)).viewers.map((v) => v.userId)).toEqual([4]);
  });

  it("affinity on, local read fails: reads the fleet", async () => {
    const world = makeContext({ local: new Error("adapter"), fleet: [host, member(4)] });

    expect((await list(world)).viewers.map((v) => v.userId)).toEqual([4]);
  });

  it("affinity off: always reads the fleet", async () => {
    flags.AFFINITY_ENABLED = false;
    const world = makeContext({ local: [host, member(3)], fleet: [host, member(3), member(4)] });

    expect((await list(world)).viewers.map((v) => v.userId)).toEqual([3, 4]);
    expect(world.fetchLocal).not.toHaveBeenCalled();
  });

  it("skips a remote socket without user data", async () => {
    const bare = [{ data: {} }, { data: undefined }] as unknown as FakeSocket[];
    const world = makeContext({ local: [host], fleet: [...bare, member(4)] });

    expect((await list(world)).viewers.map((v) => v.userId)).toEqual([4]);
  });
});

describe("livestream:viewers — refusals", () => {
  async function expectRefused(opts: Setup, error: string, rooms?: string[]) {
    const world = makeContext({ local: [host, member(3)], ...opts });

    expect(await list(world, undefined, rooms)).toEqual({ success: false, error });
    expect(world.fetchLocal).not.toHaveBeenCalled();
    expect(world.fetchFleet).not.toHaveBeenCalled();
    return world.context;
  }

  it("a Viewer", async () => {
    await expectRefused({ ownerId: 7, seat: null }, Errors.NOT_HOST);
  });

  it("the owner while not on Seat 0", async () => {
    await expectRefused({ seat: null }, Errors.NOT_HOST);
  });

  it("a socket not in the Room, before any lookup", async () => {
    const context = await expectRefused({}, Errors.NOT_IN_ROOM, []);
    expect(context.rateLimiter.isAllowed).not.toHaveBeenCalled();
    expect(context.laravelClient.getRoomData).not.toHaveBeenCalled();
  });

  it("an Audio Room", async () => {
    await expectRefused({ kind: "audio" }, Errors.NOT_LIVESTREAM_ROOM);
  });

  it("a failed owner lookup", async () => {
    await expectRefused({ ownerFails: true }, Errors.AUTH_CHECK_FAILED);
  });

  it("over the rate limit, counted per user and Room, before the owner lookup", async () => {
    const context = await expectRefused({ allowed: false }, Errors.RATE_LIMITED);
    expect(context.rateLimiter.isAllowed).toHaveBeenCalledExactlyOnceWith(
      `livestream:viewers:${HOST_ID}:${ROOM}`,
      20,
      10,
    );
    expect(context.laravelClient.getRoomData).not.toHaveBeenCalled();
  });
});
