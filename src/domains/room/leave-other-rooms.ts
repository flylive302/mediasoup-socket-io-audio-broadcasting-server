/**
 * A user is inside one Room at a time, and the newest join wins: it overtakes the
 * joins still running on the user's other connections (a dead socket, a second tab),
 * and once it is in, those connections leave their Rooms.
 */
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import { logger } from "@src/infrastructure/logger.js";
import { reactError } from "@src/shared/react-error.js";
import { ejectRoomMember, type EjectTarget } from "./ejectRoomMember.js";
import { closeClientTransports, hasOtherLiveSocketInRoom } from "./leave-finalizer.js";
import { performRoomLeave } from "./room-leave.js";
import { enteredBy, runRoomOp, type RoomOp } from "./room-op-queue.js";

// A socket on another instance is known only by its Socket.IO rooms, which also hold its
// own id, direct-message threads and presence watches. Laravel's Room ids are bigints,
// although socket/schemas.ts lets a UUID through too.
const ROOM_ID = /^\d+$/;

interface RunningJoin {
  readonly socket: Socket;
  readonly roomId: string;
  readonly op: RoomOp;
}

/** Per user, this instance only. An entry lives as long as its join runs. */
const runningJoins = new Map<number, Set<RunningJoin>>();

/** Call once the join has passed its GATE: that order decides which one is the newest. */
export async function runNewestJoin<T>(
  socket: Socket,
  roomId: string,
  op: RoomOp,
  join: () => Promise<T>,
): Promise<T> {
  const userId: number = socket.data.user.id;
  const joins = runningJoins.get(userId) ?? new Set();
  runningJoins.set(userId, joins);
  for (const other of joins) {
    // The same Room on two sockets is a reconnect. On the same socket the queue decides.
    if (other.roomId !== roomId && other.socket !== socket) other.op.overtake();
  }
  const own = { socket, roomId, op };
  joins.add(own);
  try {
    return await join();
  } finally {
    joins.delete(own);
    if (joins.size === 0) runningJoins.delete(userId);
  }
}

/** The Room the user is joining now. One at most: a join overtakes those of other Rooms. */
export function roomBeingJoined(userId: number): string | null {
  for (const { roomId, op } of runningJoins.get(userId) ?? []) {
    if (!op.abandoned) return roomId;
  }
  return null;
}

/**
 * An abandoned join takes back its own client Room, Seat and membership, so the eviction
 * below skips that socket. Queued: an op that went ahead may have left the Room, or
 * entered it again, and must be over first.
 */
export async function undoAbandonedJoin(
  socket: Socket,
  roomId: string,
  op: RoomOp,
  context: AppContext,
): Promise<void> {
  await runRoomOp(socket, async () => {
    // The disconnect cleans up, and keeps the Seat for the reconnect.
    if (op.socketGone) return;
    if (context.clientManager.getClient(socket.id)?.roomId === roomId) {
      if (enteredBy(socket) !== op) return;
      await takeOut(socket, roomId, context);
    }
    // Without it the old tab would join again, and the two would push each other out.
    if (op.overtaken) tellJoinedAnotherRoom([socket], roomId, context);
  });
}

async function takeOut(socket: Socket, roomId: string, context: AppContext): Promise<void> {
  const userId: number = socket.data.user.id;
  const userStaysInRoom =
    roomBeingJoined(userId) === roomId ||
    hasOtherLiveSocketInRoom(socket, context, userId, roomId);
  if (!userStaysInRoom) return performRoomLeave(socket, context, roomId);

  // The Seat, the record and the roster entry belong to the user's other socket.
  const wasCounted = socket.rooms.has(roomId);
  context.clientManager.clearClientRoom(socket.id);
  socket.leave(roomId);
  if (wasCounted) await context.roomManager.state.adjustParticipantCount(roomId, -1);
}

/** Call after `user:{id}:room` was written for this join. */
export async function leaveOtherRooms(
  socket: Socket,
  roomId: string,
  context: AppContext,
): Promise<void> {
  const { io, userRoomRepository, userSocketRepository } = context;
  const userId: number = socket.data.user.id;

  // GATE — outside the queue: the next join or leave never waits for these lookups.
  const otherIds = (await userSocketRepository.getSocketIds(userId)).filter(
    (id) => id !== socket.id,
  );
  if (otherIds.length === 0) return;
  const localSockets = otherIds.flatMap((id) => io.sockets.sockets.get(id) ?? []);
  const remoteIds = otherIds.filter((id) => !io.sockets.sockets.has(id));
  const remote = await remoteSocketsByRoom(remoteIds, userId, context);
  const inOtherRooms = () => socketsInOtherRooms(roomId, localSockets, remote, context);
  if (inOtherRooms().size === 0) return;

  // In the queue: a next join of the Room being left must find the eviction finished, or
  // it would lose its new Seat to it.
  await runRoomOp(socket, async (op) => {
    // Each instance orders only its own joins. Across instances the last writer of this
    // record is the newest, and it was in its Room before it wrote.
    if ((await userRoomRepository.getUserRoom(userId)) !== roomId) return;
    if (op.abandoned) return;
    const joining = roomBeingJoined(userId);
    if (joining !== null && joining !== roomId) return;

    // EXECUTE
    await Promise.all(
      [...inOtherRooms()].map(([otherRoomId, targets]) =>
        evict(targets, otherRoomId, userId, context).catch((err) =>
          reactError(err, { roomId: otherRoomId, userId }, "Leaving the user's other Room failed"),
        ),
      ),
    );
  });
}

function socketsInOtherRooms(
  roomId: string,
  localSockets: readonly Socket[],
  remote: ReadonlyMap<string, readonly EjectTarget[]>,
  context: AppContext,
): Map<string, readonly EjectTarget[]> {
  const byRoom = new Map(remote);
  for (const other of localSockets) {
    const otherRoomId = context.clientManager.getClient(other.id)?.roomId;
    // An abandoned join takes itself out: see undoAbandonedJoin.
    if (!otherRoomId || enteredBy(other)?.abandoned) continue;
    byRoom.set(otherRoomId, [other, ...(byRoom.get(otherRoomId) ?? [])]);
  }
  byRoom.delete(roomId);
  return byRoom;
}

async function remoteSocketsByRoom(
  socketIds: string[],
  userId: number,
  context: AppContext,
): Promise<Map<string, EjectTarget[]>> {
  const byRoom = new Map<string, EjectTarget[]>();
  if (socketIds.length === 0) return byRoom;
  try {
    for (const remote of await context.io.in(socketIds).fetchSockets()) {
      for (const name of remote.rooms) {
        if (ROOM_ID.test(name)) byRoom.set(name, [...(byRoom.get(name) ?? []), remote]);
      }
    }
  } catch (err) {
    reactError(err, { userId }, "Lookup of the user's sockets on other instances failed");
  }
  return byRoom;
}

async function evict(
  targets: readonly EjectTarget[],
  roomId: string,
  userId: number,
  context: AppContext,
): Promise<void> {
  const { clientManager, io, roomManager } = context;

  // Nothing else would: a dead phone never closes them, and the eject below makes
  // its later disconnect forget which they are.
  for (const { id } of targets) {
    const client = clientManager.getClient(id);
    if (client?.roomId === roomId) closeClientTransports(client, roomManager.getRoom(roomId));
  }

  await ejectRoomMember(
    {
      io,
      seatRepository: context.seatRepository,
      clientManager,
      roomStateRepo: roomManager.state,
      statusCoalescer: context.statusCoalescer,
      userRoomRepository: context.userRoomRepository,
      logger,
      redis: context.redis,
      cascadeRelay: context.cascadeRelay,
      getRoom: (id) => roomManager.getRoom(id),
      livestreamHostOf: (id) => roomManager.livestreamHostOf(id),
    },
    roomId,
    userId,
    targets,
  );
  tellJoinedAnotherRoom(targets, roomId, context);
}

// Not a disconnect: the app would reconnect and join its old Room again.
function tellJoinedAnotherRoom(
  sockets: readonly { readonly id: string }[],
  roomId: string,
  { io }: AppContext,
): void {
  io.to(sockets.map(({ id }) => id)).emit("room:closed", {
    roomId,
    reason: "joined_another_room",
    timestamp: Date.now(),
  });
}
