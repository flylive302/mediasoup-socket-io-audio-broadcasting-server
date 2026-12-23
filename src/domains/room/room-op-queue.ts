/**
 * Joins and leaves of one socket run one after the other, in the order received.
 * Without it a slow join of one Room can finish after the switch to the next and
 * put the user back into the first.
 */
import type { Socket } from "socket.io";

// How long an op may keep the next one waiting. Half the app's 10 s ack timeout,
// so the op behind a hung one can still answer in time.
export const ROOM_OP_HOLD_MS = 5_000;

export interface RoomOp {
  /**
   * It must not enter a Room any more: the socket is gone, the op hung and the next
   * one went ahead, or the user joined another Room on another socket.
   */
  readonly abandoned: boolean;
  readonly socketGone: boolean;
  /** A newer join on another socket of the user went ahead. */
  readonly overtaken: boolean;
  overtake(): void;
}

class QueuedOp implements RoomOp {
  givenUp = false;
  overtaken = false;
  startedAt = 0;
  readonly started = Promise.withResolvers<void>();
  readonly settled = Promise.withResolvers<void>();

  constructor(private readonly queue: RoomOpQueue) {}

  get socketGone(): boolean {
    return this.queue.closed;
  }

  get abandoned(): boolean {
    return this.givenUp || this.overtaken || this.queue.closed;
  }

  overtake(): void {
    this.overtaken = true;
  }

  start(): void {
    this.startedAt = performance.now();
    this.started.resolve();
  }
}

interface RoomOpQueue {
  last: QueuedOp | null;
  closed: boolean;
  /** The join that last set the client's Room. */
  enteredBy: RoomOp | null;
}

const queues = new WeakMap<Socket, RoomOpQueue>();

export async function runRoomOp<T>(
  socket: Socket,
  run: (op: RoomOp) => Promise<T>,
): Promise<T> {
  const queue = queueOf(socket);
  const previous = queue.last;
  const op = new QueuedOp(queue);
  queue.last = op;
  try {
    if (previous && !(await settlesInTime(previous))) previous.givenUp = true;
    op.start();
    return await run(op);
  } finally {
    op.settled.resolve();
    if (queue.last === op) queue.last = null;
  }
}

/** The socket is gone: no op may enter a Room any more. Resolves once none is running. */
export function closeRoomOps(socket: Socket): Promise<void> {
  queueOf(socket).closed = true;
  return runRoomOp(socket, async () => {});
}

export function setEnteredBy(socket: Socket, op: RoomOp): void {
  queueOf(socket).enteredBy = op;
}

export function enteredBy(socket: Socket): RoomOp | null {
  return queues.get(socket)?.enteredBy ?? null;
}

function queueOf(socket: Socket): RoomOpQueue {
  let queue = queues.get(socket);
  if (!queue) {
    queue = { last: null, closed: false, enteredBy: null };
    queues.set(socket, queue);
  }
  return queue;
}

/** The hold counts from the op's own start, not from when the next one came. */
async function settlesInTime(op: QueuedOp): Promise<boolean> {
  await op.started.promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const heldTooLong = new Promise<false>((resolve) => {
    const ranFor = performance.now() - op.startedAt;
    timer = setTimeout(() => resolve(false), Math.max(0, ROOM_OP_HOLD_MS - ranFor));
  });
  try {
    return await Promise.race([op.settled.promise.then(() => true as const), heldTooLong]);
  } finally {
    clearTimeout(timer);
  }
}
