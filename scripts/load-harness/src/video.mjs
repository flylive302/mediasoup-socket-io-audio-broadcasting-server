// Real video media for the load harness: a synthetic camera that feeds I420
// frames into libwebrtc's own VP8 encoder (wrtc's nonstandard RTCVideoSource),
// and a canary sink that proves Viewers really get decodable pictures.
//
// Sizes and bitrates mirror the spike page's own sender
// (frontend composables/livestream/spikeEncodings.ts) so a bot Host costs the
// server what a phone Host does.

import wrtc from '@roamhq/wrtc';

const { RTCVideoSource, RTCVideoSink } = wrtc.nonstandard;

export const FRAME_RATE = 30;
// Same value as the spike page's GOOGLE_START_BITRATE_KBPS.
export const GOOGLE_START_BITRATE_KBPS = 1000;
// mediasoup-client forces one temporal-layer count across simulcast streams.
const SCALABILITY_MODE = 'L1T3';

// Portrait, as the phone sends it. "480p" is 540×960 on purpose: it is the
// spike page's default size, ticket 02's measured size and simulcast's top
// layer, so the single-480p and simulcast figures describe the same picture.
export const VIDEO_MODES = {
  '360p': { width: 360, height: 640, topLayerBitrate: 600_000, layers: 1 },
  '480p': { width: 540, height: 960, topLayerBitrate: 1_200_000, layers: 1 },
  // Ticket 02's verdict: 2 layers, r0 270×480 + r1 540×960.
  simulcast: { width: 540, height: 960, topLayerBitrate: 1_200_000, layers: 2 },
};

export function videoMode(name) {
  const mode = VIDEO_MODES[name];
  if (!mode) throw new Error(`unknown video mode "${name}" (one of ${Object.keys(VIDEO_MODES).join(', ')})`);
  return mode;
}

// Same rule as buildSpikeEncodings(): lowest layer first, a half-size layer
// carries a quarter of the pixels and so a quarter of the bitrate.
export function encodingsFor(mode) {
  if (mode.layers === 1) return [{ maxBitrate: mode.topLayerBitrate }];
  const encodings = [];
  for (let step = mode.layers - 1; step >= 0; step--) {
    const scale = 2 ** step;
    encodings.push({
      scaleResolutionDownBy: scale,
      maxBitrate: Math.round(mode.topLayerBitrate / (scale * scale)),
      scalabilityMode: SCALABILITY_MODE,
    });
  }
  return encodings;
}

// A flat or static picture compresses to almost nothing and would understate
// both encode CPU and egress. Tuned on loopback 2026-12-15: a gradient, a block
// of 8×8-cell texture moving an EVEN number of pixels per frame (so the half-size
// simulcast layer still sees whole-pixel motion), and ±8 grain on every pixel
// encodes 540×960 at 30 fps / ~1.2 Mbps single and r0 at 30 fps in simulcast —
// what a phone camera does (ticket 02: 29–31 fps, 1150–1290 kbps at 1.2 Mbps).
// Per-pixel random texture or odd-pixel motion made VP8 drop r0 to ~20 fps.
const GRAIN = 16;
const CELL = 8;

export function createCameraTrack(botId, { width, height }) {
  const source = new RTCVideoSource();
  const track = source.createTrack();
  const ySize = width * height;
  const data = new Uint8ClampedArray(ySize * 1.5);
  const texW = Math.floor(width / 2);
  const texH = Math.floor(height / 4);
  let seed = (0x9e3779b1 ^ botId) | 1;
  const rnd = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed;
  };
  const cellsPerRow = Math.ceil(texW / CELL);
  const cells = Uint8Array.from({ length: cellsPerRow * Math.ceil(texH / CELL) }, () => rnd() & 0xff);
  const texture = new Uint8Array(texW * texH);
  for (let y = 0; y < texH; y++) {
    for (let x = 0; x < texW; x++) texture[y * texW + x] = cells[Math.floor(y / CELL) * cellsPerRow + Math.floor(x / CELL)];
  }
  const phase = botId % 64;
  data.fill(128, ySize);
  let t = 0;

  const timer = setInterval(() => {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) data[row + x] = ((x + y + t * 4 + phase) & 0xff) >> 1;
    }
    const bx = (t * 4) % (width - texW);
    const by = (t * 2) % (height - texH);
    for (let y = 0; y < texH; y++) data.set(texture.subarray(y * texW, (y + 1) * texW), (by + y) * width + bx);
    for (let i = 0; i < ySize; i++) data[i] += (rnd() & (GRAIN - 1)) - GRAIN / 2;
    t += 1;
    source.onFrame({ width, height, data });
  }, 1000 / FRAME_RATE);

  return {
    track,
    stop() {
      clearInterval(timer);
      track.stop();
    },
  };
}

// Canary only: an RTCVideoSink receives every decoded frame. Counts frames, in
// total and per decoded size, so the recorder can report decoded fps per canary.
export function attachVideoSink(track, counters) {
  const sink = new RTCVideoSink(track);
  sink.onframe = ({ frame }) => {
    counters.canaryFramesDecoded += 1;
    // Which simulcast layer the SFU actually delivered, as decoded frames per size.
    const size = `${frame.width}x${frame.height}`;
    counters.canaryFramesBySize[size] = (counters.canaryFramesBySize[size] ?? 0) + 1;
  };
  return sink;
}
