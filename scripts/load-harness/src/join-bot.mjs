// Signaling-only client: connect, listen for room:userJoined, send room:join,
// record what the join cost. No mediasoup, no wrtc, no transports.

import { io } from 'socket.io-client';

const JOIN_ACK_TIMEOUT_MS = 15000;
const LEAVE_ACK_TIMEOUT_MS = 3000;

function emitWithAck(socket, event, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event}: ack timeout`)), timeoutMs);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

export class JoinBot {
  constructor({ id, url, origin, token, roomId, observeEntries = false, counters, log }) {
    Object.assign(this, { id, url, origin, token, roomId, observeEntries, counters, log });
    this.stopped = false;
  }

  async start() {
    try {
      this.socket = io(this.url, {
        transports: ['websocket'],
        extraHeaders: { Origin: this.origin },
        auth: { token: this.token, correlationId: `load-harness-join-${this.id}` },
        reconnection: false,
      });

      await new Promise((resolve, reject) => {
        this.socket.once('connect', resolve);
        this.socket.once('connect_error', (err) => reject(new Error(`connect: ${err.message}`)));
      });

      // Before the emit: this bot's own join can already trigger broadcasts for others.
      this.socket.on('room:userJoined', (payload) => {
        this.counters.userJoinedReceived += 1;
        this.counters.userJoinedBytes += Buffer.byteLength(JSON.stringify(payload));
      });
      // Only the one observer records: every member would receive the same fan-out.
      if (this.observeEntries) {
        this.socket.on('livestream:entry', (payload) => {
          this.counters.entries.push({ at: Date.now(), userId: payload?.userId });
        });
      }
      this.socket.on('disconnect', (reason) => {
        if (!this.stopped) this.#err('disconnect', reason);
      });

      const started = performance.now();
      const ack = await emitWithAck(this.socket, 'room:join', { roomId: this.roomId }, JOIN_ACK_TIMEOUT_MS);
      const ms = performance.now() - started;
      if (!ack || ack.success === false) {
        this.#err('join refused', ack?.error ?? 'unknown error');
        return;
      }
      // The handler returns the ack flat today; tolerate a `data` envelope.
      const participants = ack.data?.participants ?? ack.participants;
      this.counters.joins.push({
        ms,
        ackBytes: Buffer.byteLength(JSON.stringify(ack)),
        participants: Array.isArray(participants) ? participants.length : 0,
        at: Date.now(),
      });
      this.counters.botsConnected += 1;
    } catch (e) {
      this.#err('join', e.message);
    }
  }

  #err(reason, detail) {
    const key = `${reason}: ${detail}`.slice(0, 120);
    this.counters.errors += 1;
    this.counters.errorReasons[key] = (this.counters.errorReasons[key] ?? 0) + 1;
    this.log?.(`bot ${this.id} ${key}`);
  }

  async stop() {
    this.stopped = true;
    try {
      if (this.socket?.connected) {
        await emitWithAck(this.socket, 'room:leave', { roomId: this.roomId }, LEAVE_ACK_TIMEOUT_MS).catch(() => {});
      }
    } finally {
      this.socket?.disconnect();
    }
  }
}
