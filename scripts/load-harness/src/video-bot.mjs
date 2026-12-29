// One headless video leg against the spike contract (MSAB c12e162,
// docs/issues/video-rooms/01-camera-spike.md § Contract as built). Mirrors the
// spike page's client (frontend composables/livestream/): one send and one
// receive transport, routed by kind — audio → audio:*, video → video:*.
//
//   host    : room:join → seat:take 0 → send transport → audio:produce (Opus) → video:produce (VP8)
//             (the Host is the Room's owner per the Laravel stub, src/laravel-stub.mjs)
//   viewer  : room:join → recv transport → audio:consume + video:consume → consumer:resume
//   canary  : a viewer that also decodes (RTCVideoSink / RTCAudioSink) and counts frames
//   A viewer whose ack says playback.tier 'hls' makes no transport: src/hls-viewer.mjs.
//
// Ordering rule (SLO gate Q11): nothing media-related before the room:join ack.
//
// The join ack lists audio producers only — video producers are announced by
// video:newProducer to sockets already in the Room, nothing else. A Viewer that
// joins after its Host published therefore gets the Host's video producer id
// from the harness (spec.videoProducerIds, relayed by the parent from the Host
// bot's own produce ack). The server still gates every video:consume exactly
// as for a real client; only discovery is out of band.

import wrtc from '@roamhq/wrtc';
import { Device } from 'mediasoup-client';
import { io } from 'socket.io-client';
import { attachSink, createSpeakerTrack } from './audio.mjs';
import { HlsViewer } from './hls-viewer.mjs';
import { attachVideoSink, createCameraTrack, encodingsFor, GOOGLE_START_BITRATE_KBPS, videoMode } from './video.mjs';

for (const key of ['RTCPeerConnection', 'RTCSessionDescription', 'RTCIceCandidate', 'MediaStream', 'MediaStreamTrack']) {
  if (!globalThis[key]) globalThis[key] = wrtc[key];
}
globalThis.navigator ??= { userAgent: 'flylive-load-harness' };

function ack(socket, event, payload, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event}: ack timeout`)), timeoutMs);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      if (res && res.success === false) reject(new Error(`${event}: ${res.error ?? 'unknown error'}`));
      else resolve(res?.data ?? res);
    });
  });
}

// Cumulative receive totals for one Viewer, read from libwebrtc's own
// inbound-rtp stats (real RTCP-producing receivers, so loss is what the SFU
// actually delivered after retransmission).
export function emptyRx() {
  return {
    videoPacketsReceived: 0,
    videoPacketsLost: 0,
    videoBytesReceived: 0,
    videoFramesDecoded: 0,
    audioPacketsReceived: 0,
    audioPacketsLost: 0,
    audioBytesReceived: 0,
    videoNackCount: 0,
    videoPliCount: 0,
    // Everything the SFU sent this Viewer (media, RTX, probation padding, RTCP):
    // the egress the cost figure must count.
    transportBytesReceived: 0,
  };
}

export class VideoBot {
  constructor({ id, url, origin, token, roomId, role, mode, videoProducerIds, counters, log, socketOptions }) {
    Object.assign(this, { id, url, origin, token, roomId, role, counters, log, socketOptions });
    this.mode = mode ? videoMode(mode) : null;
    this.knownVideoProducers = new Set(videoProducerIds ?? []);
    this.consumers = new Map();
    this.sinks = [];
    this.rx = emptyRx();
    this.stopped = false;
  }

  get decodes() {
    return this.role === 'canary';
  }

  async start() {
    this.socket = io(this.url, {
      transports: ['websocket'],
      extraHeaders: { Origin: this.origin },
      auth: { token: this.token, correlationId: `load-harness-video-${this.id}` },
      reconnection: false,
      ...this.socketOptions,
    });
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve);
      this.socket.once('connect_error', (err) => reject(new Error(`connect: ${err.message}`)));
    });

    // Attached before the join: the event may follow the ack immediately.
    this.socket.on('room:playbackChanged', (event) => this.#onPlayback(event));

    const joinStarted = performance.now();
    const join = await ack(this.socket, 'room:join', { roomId: this.roomId }, 15000);
    this.counters.joinLatenciesMs.push(performance.now() - joinStarted);

    this.socket.on('disconnect', (reason) => {
      if (!this.stopped) this.#err('disconnect', new Error(reason));
    });

    if (this.role !== 'host') {
      // An event that already arrived is newer than the ack; an older server sends neither.
      const playback = this.playback ?? join.playback;
      this.tier = playback?.tier === 'hls' ? 'hls' : 'webrtc';
      this.counters[`${this.tier}Viewers`] += 1;
      if (this.tier === 'hls') {
        this.hls = new HlsViewer(this.counters, (line) => this.log?.(`bot ${this.id} ${line}`));
        if (playback.hlsUrl) this.hls.start(playback.hlsUrl);
        this.counters.botsConnected += 1;
        return;
      }
    }

    this.device = new Device({ handlerName: 'Chrome111' });
    await this.device.load({ routerRtpCapabilities: join.rtpCapabilities });
    if (!this.device.rtpCapabilities.codecs.some((c) => c.mimeType.toLowerCase() === 'video/vp8')) {
      throw new Error(`room ${this.roomId} has no VP8 — not a Livestream Room — flag off, Laravel stub has no owner for it, or created before the owner was registered`);
    }

    if (this.role === 'host') {
      // Only the owner on Seat 0 may produce in a Livestream Room.
      await ack(this.socket, 'seat:take', { roomId: this.roomId, seatIndex: 0 });
      await this.#publish();
    } else {
      await this.#watch(join);
    }
    this.counters.botsConnected += 1;
  }

  #onPlayback({ roomId, playback }) {
    if (roomId !== this.roomId || this.stopped) return;
    this.playback = playback;
    if (!this.tier) return;
    if (playback.tier !== this.tier) this.#err('playback-changed', new Error(`tier ${this.tier} → ${playback.tier}`));
    else if (this.tier !== 'hls') return;
    else if (playback.hlsUrl) this.hls.start(playback.hlsUrl);
    else this.hls.stop();
  }

  async #publish() {
    const info = await ack(this.socket, 'transport:create', { type: 'producer', roomId: this.roomId });
    this.sendTransport = this.device.createSendTransport(info);
    this.#wireConnect(this.sendTransport);
    this.sendTransport.on('produce', ({ kind, rtpParameters }, callback, errback) => {
      const produce =
        kind === 'video'
          ? ack(this.socket, 'video:produce', { roomId: this.roomId, transportId: this.sendTransport.id, kind, rtpParameters })
          : ack(this.socket, 'audio:produce', {
              roomId: this.roomId,
              transportId: this.sendTransport.id,
              kind,
              rtpParameters,
              source: 'mic',
            });
      produce.then(({ id }) => callback({ id })).catch(errback);
    });

    this.mic = createSpeakerTrack(this.id);
    this.audioProducer = await this.sendTransport.produce({ track: this.mic.track });
    this.camera = createCameraTrack(this.id, this.mode);
    this.videoProducer = await this.sendTransport.produce({
      track: this.camera.track,
      encodings: encodingsFor(this.mode),
      codecOptions: { videoGoogleStartBitrate: GOOGLE_START_BITRATE_KBPS },
    });
    this.counters.hostsPublishing += 1;
  }

  async #watch(join) {
    const info = await ack(this.socket, 'transport:create', { type: 'consumer', roomId: this.roomId });
    this.recvTransport = this.device.createRecvTransport(info);
    this.#wireConnect(this.recvTransport);

    this.socket.on('audio:newProducer', ({ producerId }) => {
      if (!this.stopped) this.#consume('audio', producerId).catch((e) => this.#err('audio-consume-new', e));
    });
    this.socket.on('audio:producerClosed', ({ producerId }) => this.#closeConsumer(producerId));
    this.socket.on('video:newProducer', ({ producerId }) => {
      if (!this.stopped) this.#consume('video', producerId).catch((e) => this.#err('video-consume-new', e));
    });
    this.socket.on('video:producerClosed', ({ producerId }) => this.#closeConsumer(producerId));

    for (const producer of join.existingProducers ?? []) {
      await this.#consume('audio', producer.producerId ?? producer.id).catch((e) => this.#err('audio-consume-existing', e));
    }
    for (const producerId of this.knownVideoProducers) {
      await this.#consume('video', producerId).catch((e) => this.#err('video-consume-known', e));
    }
  }

  #wireConnect(transport) {
    transport.on('connect', ({ dtlsParameters }, callback, errback) => {
      ack(this.socket, 'transport:connect', { roomId: this.roomId, transportId: transport.id, dtlsParameters })
        .then(() => callback())
        .catch(errback);
    });
  }

  async #consume(kind, producerId) {
    if (this.consumers.has(producerId)) return;
    this.consumers.set(producerId, null);
    try {
      const data = await ack(this.socket, `${kind}:consume`, {
        roomId: this.roomId,
        transportId: this.recvTransport.id,
        producerId,
        rtpCapabilities: this.device.rtpCapabilities,
      });
      const consumer = await this.recvTransport.consume(data);
      this.consumers.set(producerId, consumer);
      if (this.decodes) {
        this.sinks.push(kind === 'video' ? attachVideoSink(consumer.track, this.counters) : attachSink(consumer.track, this.counters));
      }
      await ack(this.socket, 'consumer:resume', { roomId: this.roomId, consumerId: consumer.id });
      if (kind === 'video') this.counters.videoConsumersActive += 1;
      else this.counters.audioConsumersActive += 1;
    } catch (e) {
      this.consumers.delete(producerId);
      throw e;
    }
  }

  #closeConsumer(producerId) {
    const consumer = this.consumers.get(producerId);
    if (!consumer) return;
    consumer.close();
    this.consumers.delete(producerId);
    if (consumer.kind === 'video') this.counters.videoConsumersActive -= 1;
    else this.counters.audioConsumersActive -= 1;
  }

  // Refreshes this.rx from the receive transport's inbound-rtp entries.
  async refreshRx() {
    if (!this.recvTransport || this.recvTransport.closed) return;
    const report = await this.recvTransport.getStats();
    // Count only our consumers' SSRCs. mediasoup's RTP probator (ssrc 1234) also
    // reaches the receiver; libwebrtc opens an unsignaled stream for it and reports
    // its padding gaps as packetsLost plus ~1 PLI/s — 1–3 % phantom loss, 0 real.
    const ssrcs = new Set();
    for (const c of this.consumers.values()) for (const e of c?.rtpParameters.encodings ?? []) ssrcs.add(e.ssrc);
    const rx = emptyRx();
    for (const s of report.values()) {
      if (s.type === 'transport') rx.transportBytesReceived += s.bytesReceived ?? 0;
      if (s.type !== 'inbound-rtp' || !ssrcs.has(s.ssrc)) continue;
      const kind = s.kind ?? s.mediaType;
      const prefix = kind === 'video' ? 'video' : 'audio';
      rx[`${prefix}PacketsReceived`] += s.packetsReceived ?? 0;
      rx[`${prefix}PacketsLost`] += Math.max(0, s.packetsLost ?? 0);
      rx[`${prefix}BytesReceived`] += s.bytesReceived ?? 0;
      if (kind === 'video') {
        rx.videoFramesDecoded += s.framesDecoded ?? 0;
        rx.videoNackCount += s.nackCount ?? 0;
        rx.videoPliCount += s.pliCount ?? 0;
      }
    }
    this.rx = rx;
  }

  async senderLayers() {
    if (!this.videoProducer) return null;
    // wrtc throws "Not yet implemented" on RTCRtpSender.getStats(), so read the
    // send transport's whole-pc report; it holds only this Host's streams.
    const report = await this.sendTransport.getStats();
    const layers = [];
    const remote = new Map();
    let availableOutgoingBitrate = null;
    for (const s of report.values()) {
      if (s.type === 'remote-inbound-rtp') remote.set(s.localId, s);
      if (s.type === 'candidate-pair' && s.nominated) availableOutgoingBitrate = s.availableOutgoingBitrate ?? null;
    }
    for (const s of report.values()) {
      if (s.type !== 'outbound-rtp' || (s.kind ?? s.mediaType) !== 'video') continue;
      const upstream = remote.get(s.id);
      layers.push({
        rid: s.rid ?? null,
        frameWidth: s.frameWidth ?? null,
        frameHeight: s.frameHeight ?? null,
        framesPerSecond: s.framesPerSecond ?? null,
        framesEncoded: s.framesEncoded ?? 0,
        bytesSent: s.bytesSent ?? 0,
        packetsSent: s.packetsSent ?? 0,
        retransmittedPacketsSent: s.retransmittedPacketsSent ?? 0,
        totalEncodeTime: s.totalEncodeTime ?? null,
        qualityLimitationReason: s.qualityLimitationReason ?? null,
        nackCount: s.nackCount ?? null,
        pliCount: s.pliCount ?? null,
        keyFramesEncoded: s.keyFramesEncoded ?? null,
        // What the SFU reported back about this layer: upstream (Host → MSAB) loss.
        upstreamPacketsLost: upstream?.packetsLost ?? null,
        availableOutgoingBitrate,
      });
    }
    return layers.sort((a, b) => String(a.rid).localeCompare(String(b.rid)));
  }

  #err(where, error) {
    this.counters.errors += 1;
    this.log?.(`bot ${this.id} [${where}] ${error.message}`);
  }

  async stop() {
    this.stopped = true;
    try {
      this.hls?.stop();
      this.camera?.stop();
      this.mic?.stop();
      this.videoProducer?.close();
      this.audioProducer?.close();
      for (const sink of this.sinks) sink.stop();
      for (const consumer of this.consumers.values()) consumer?.close();
      this.recvTransport?.close();
      this.sendTransport?.close();
      if (this.socket?.connected) await ack(this.socket, 'room:leave', { roomId: this.roomId }, 3000).catch(() => {});
    } finally {
      this.socket?.disconnect();
    }
  }
}
