// Child process hosting a shard of video bots (the video twin of
// fleet-worker.mjs, which stays audio-only). The parent assigns bots and
// polls counters over IPC.
//
// IPC:
//   { cmd: 'add', bots, staggerMs, awaitStart } → { type: 'added', producers: [{ roomId, videoProducerId }] }
//       awaitStart: wait for every bot's start() (used for Hosts, whose
//       producer ids the parent relays to later Viewers)
//   { cmd: 'stats' }  → { type: 'stats', counters, rx, cpuMicros, hosts, hls, timeUpsets }
//   { cmd: 'stop' }   → { type: 'stopped' }

import { startTimeWatch } from './bot-box-time.mjs';
import { emptyRx, VideoBot } from './video-bot.mjs';

const STATS_TIMEOUT_MS = 5000;
const timeWatch = startTimeWatch();

const bots = new Map();
const counters = {
  botsConnected: 0,
  hostsPublishing: 0,
  videoConsumersActive: 0,
  audioConsumersActive: 0,
  canaries: 0,
  canaryFramesDecoded: 0,
  canaryFramesBySize: {},
  audioFramesReceived: 0,
  errors: 0,
  joinLatenciesMs: [],
  webrtcViewers: 0,
  hlsViewers: 0,
  hlsSegments: 0,
  hlsBytes: 0,
  hlsFailedFetches: 0,
  hlsStalls: 0,
  hlsLiveDelaySumMs: 0,
  hlsLiveDelaySamples: 0,
  hlsFirstSegmentMs: [],
};

function log(line) {
  process.send({ type: 'log', line });
}

async function addBots(specs, staggerMs, awaitStart) {
  const starts = [];
  for (const spec of specs) {
    const bot = new VideoBot({ ...spec, counters, log });
    bots.set(spec.id, bot);
    if (spec.role === 'canary') counters.canaries += 1;
    starts.push(
      bot.start().then(
        () => bot,
        (e) => {
          counters.errors += 1;
          log(`bot ${spec.id} (${spec.role}) start failed: ${e.message}`);
          return null;
        }
      )
    );
    // Stagger joins so a ramp step doesn't burst-flood signaling (Q12).
    await new Promise((r) => setTimeout(r, staggerMs ?? 150));
  }
  if (!awaitStart) return [];
  const started = await Promise.all(starts);
  return started
    .filter((b) => b?.videoProducer)
    .map((b) => ({ roomId: b.roomId, videoProducerId: b.videoProducer.id }));
}

async function readStats() {
  const viewers = [...bots.values()].filter((b) => b.role !== 'host');
  await Promise.all(
    viewers.map((b) =>
      Promise.race([b.refreshRx(), new Promise((r) => setTimeout(r, STATS_TIMEOUT_MS))]).catch(() => {})
    )
  );
  const rx = emptyRx();
  for (const b of viewers) for (const k of Object.keys(rx)) rx[k] += b.rx[k];
  const hosts = [];
  for (const b of bots.values()) {
    if (b.role !== 'host' || !b.videoProducer) continue;
    hosts.push({ roomId: b.roomId, layers: await b.senderLayers().catch(() => null) });
  }
  const hlsClients = viewers.map((b) => b.hls).filter(Boolean);
  // Before the counters are copied: checkStall() adds an ongoing stall to them.
  const hls = {
    stalledNow: hlsClients.filter((h) => h.checkStall()).length,
    liveDelaysMs: hlsClients.map((h) => h.liveDelayMs).filter((ms) => ms !== null),
  };
  const cpu = process.cpuUsage();
  return {
    counters: {
      ...counters,
      joinLatenciesMs: [...counters.joinLatenciesMs],
      canaryFramesBySize: { ...counters.canaryFramesBySize },
      hlsFirstSegmentMs: [...counters.hlsFirstSegmentMs],
    },
    hls,
    rx,
    cpuMicros: cpu.user + cpu.system,
    hosts,
    timeUpsets: timeWatch.report(),
  };
}

process.on('message', async (msg) => {
  if (msg.cmd === 'add') {
    const producers = await addBots(msg.bots, msg.staggerMs, msg.awaitStart);
    process.send({ type: 'added', producers });
  } else if (msg.cmd === 'stats') {
    process.send({ type: 'stats', ...(await readStats()) });
  } else if (msg.cmd === 'stop') {
    await Promise.allSettled([...bots.values()].map((b) => b.stop()));
    process.send({ type: 'stopped' });
    process.exit(0);
  }
});

process.send({ type: 'ready' });
