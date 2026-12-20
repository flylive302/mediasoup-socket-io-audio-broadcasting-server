#!/usr/bin/env node
// Video ramp. Each Room gets one Host (VP8 picture +
// Opus sound, src/video-bot.mjs) and a growing crowd of Viewers; a few
// Viewers per Room are canaries that decode and count frames. Each step:
// scale up → warm up → hold → record bot-side and host-side figures → apply
// the stop rule (src/video-queries.mjs).
//
// Usage:
//   LOAD_HARNESS_ALLOW_TARGET=<host> LOAD_JWT_SECRET=<secret> [LOAD_INTERNAL_KEY=<key>] \
//     node run-video.mjs --config config.video-ramp-360p-c7i-xlarge.json [--dry-run]
//
// The target MSAB needs LIVESTREAM_VIDEO_ENABLED=true and LARAVEL_API_URL pointing at
// src/laravel-stub.mjs (same LARAVEL_INTERNAL_KEY as LOAD_INTERNAL_KEY). Each Host's
// Room is registered there with the Host as owner before the Host joins.

import { fork } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { assertSafeTarget } from './src/guard.mjs';
import { mintToken } from './src/token.mjs';
import { PromClient } from './src/prom.mjs';
import { videoMode } from './src/video.mjs';
import { BOT_BOX_CPU_VOID_PCT, botBoxCpuPct, sampleBotBoxCpu } from './src/bot-box-cpu.mjs';
import { BOT_BOX_TIME_LEAD_SECONDS, startTimeWatch, timeUpsetFigures } from './src/bot-box-time.mjs';
import { scrapeSelfChecks, selfCheckDelta } from './src/msab-scrape.mjs';
import { evaluateVideoStep, readHostFigures } from './src/video-queries.mjs';
import { DEFAULT_STUB_PORT } from './src/laravel-stub.mjs';
import { VideoRunRecorder } from './src/video-recorder.mjs';

// vCPU per Viewer measured by bot-cpu-probe.mjs (README § Bot box sizing). Every
// wrtc Viewer decodes, sink or not. Simulcast uses the 480p figure: a Viewer on
// the top layer decodes the same 540×960 picture.
const BOT_VCPU_PER_VIEWER = { '360p': 0.064, '480p': 0.116, simulcast: 0.116 };
const BOT_USER_ID_BASE = 9_000_000;

const { values: argv } = parseArgs({
  options: {
    config: { type: 'string', default: 'config.json' },
    'dry-run': { type: 'boolean', default: false },
  },
});

const config = JSON.parse(readFileSync(argv.config, 'utf8'));
assertSafeTarget(config);
videoMode(config.mode);
if (config.fleet?.userIdBase !== undefined) {
  throw new Error('fleet.userIdBase must be absent — setting it pins every bot to one JWT id (README).');
}
const jwtSecret = process.env.LOAD_JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('LOAD_JWT_SECRET (the load-test environment JWT secret, ≥32 chars) is required.');
}
const region = config.target.region;
const prom = config.prometheus?.url ? new PromClient(config.prometheus.url) : null;
if (prom && !region) throw new Error('config.target.region is required when prometheus.url is set (README § region).');

const holdSeconds = config.ramp.holdSeconds ?? 600;
const warmupSeconds = config.ramp.warmupSeconds ?? 30;
const canariesPerRoom = config.fleet?.canariesPerRoom ?? 2;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const timeWatch = startTimeWatch();

function dryRun() {
  const top = config.ramp.steps.reduce(
    (acc, s) => ({ rooms: Math.max(acc.rooms, s.rooms), viewers: Math.max(acc.viewers, s.rooms * s.viewersPerRoom) }),
    { rooms: 0, viewers: 0 }
  );
  console.log(`Dry run: guard passed, config valid. mode=${config.mode} roomPrefix=${config.ramp.roomPrefix}`);
  console.table(config.ramp.steps.map((s) => ({ ...s, viewers: s.rooms * s.viewersPerRoom, hosts: s.rooms })));
  if (holdSeconds < 600) console.warn(`⚠️ holdSeconds=${holdSeconds} < 600 — this run cannot certify a capacity level.`);
  const perViewer = BOT_VCPU_PER_VIEWER[config.mode];
  const busy = top.viewers * perViewer;
  console.log(
    `Top step: ${top.viewers} Viewers + ${top.rooms} Hosts. Bot box ≈ ${busy.toFixed(1)} vCPU busy ` +
      `(${perViewer} vCPU/Viewer) → needs ≥ ${Math.ceil((100 * busy) / BOT_BOX_CPU_VOID_PCT)} vCPU to stay under ${BOT_BOX_CPU_VOID_PCT} %.`
  );
  console.log('\nTarget MSAB env:');
  console.log('LIVESTREAM_VIDEO_ENABLED=true');
  console.log(`LARAVEL_API_URL=${stubUrl()}   (src/laravel-stub.mjs, reachable from MSAB)`);
}

// The stub runs beside MSAB: same host as target.url.
function stubUrl() {
  return `http://${new URL(config.target.url).hostname}:${process.env.LARAVEL_STUB_PORT ?? DEFAULT_STUB_PORT}`;
}

async function registerOwner(roomId, ownerId) {
  const key = process.env.LOAD_INTERNAL_KEY;
  if (!key) throw new Error('LOAD_INTERNAL_KEY (= the stub\'s LARAVEL_INTERNAL_KEY) is required to register Livestream Rooms.');
  const res = await fetch(`${stubUrl()}/__harness/rooms/${encodeURIComponent(roomId)}/owner`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-key': key },
    body: JSON.stringify({ ownerId }),
  });
  if (!res.ok) throw new Error(`Laravel stub refused owner registration for ${roomId}: ${res.status}`);
}

const runDir = `runs/video-${config.mode}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const workers = [];
let nextBotId = 1;
const roomState = new Map(); // roomId → { producerId, viewers }
const joinSeen = []; // per worker: joins already attributed to earlier steps

function spawnWorkers() {
  const count = config.fleet?.processes ?? 4;
  for (let i = 0; i < count; i++) {
    const w = fork(new URL('./src/video-fleet-worker.mjs', import.meta.url), { stdio: 'inherit' });
    w.on('message', (m) => {
      if (m.type === 'log') console.log(`[worker ${i}] ${m.line}`);
    });
    workers.push(w);
    joinSeen.push(0);
  }
}

function workerCall(w, msg, replyType) {
  return new Promise((resolve) => {
    const onMsg = (m) => {
      if (m.type === replyType) {
        w.off('message', onMsg);
        resolve({ ...m, receivedAt: performance.now() });
      }
    };
    w.on('message', onMsg);
    w.send(msg);
  });
}

function botSpec(roomId, role, extra = {}) {
  const id = nextBotId++;
  return {
    id,
    role,
    roomId,
    mode: config.mode,
    url: config.target.url,
    origin: config.target.origin,
    token: mintToken(jwtSecret, BOT_USER_ID_BASE + id),
    ...extra,
  };
}

async function addHosts(roomIds) {
  const perWorker = workers.map(() => []);
  const hostSpecs = roomIds.map((roomId) => botSpec(roomId, 'host'));
  await Promise.all(hostSpecs.map((spec) => registerOwner(spec.roomId, BOT_USER_ID_BASE + spec.id)));
  hostSpecs.forEach((spec, i) => perWorker[i % workers.length].push(spec));
  const replies = await Promise.all(
    workers.map((w, i) =>
      perWorker[i].length
        ? workerCall(w, { cmd: 'add', bots: perWorker[i], staggerMs: config.fleet?.staggerMs ?? 150, awaitStart: true }, 'added')
        : { producers: [] }
    )
  );
  for (const { producers } of replies) {
    for (const p of producers) roomState.get(p.roomId).producerId = p.videoProducerId;
  }
  for (const roomId of roomIds) {
    if (!roomState.get(roomId).producerId) console.log(`  ⚠️ ${roomId}: Host did not publish video — its Viewers will see no picture.`);
  }
}

async function scaleTo(rooms, viewersPerRoom) {
  const newRooms = [];
  for (let r = 0; r < rooms; r++) {
    const roomId = `${config.ramp.roomPrefix}-${r}`;
    if (!roomState.has(roomId)) {
      roomState.set(roomId, { producerId: null, viewers: 0 });
      newRooms.push(roomId);
    }
  }
  if (newRooms.length) await addHosts(newRooms);

  const specs = [];
  for (const [roomId, state] of roomState) {
    for (let v = state.viewers; v < viewersPerRoom; v++) {
      const role = v < canariesPerRoom ? 'canary' : 'viewer';
      specs.push(botSpec(roomId, role, { videoProducerIds: state.producerId ? [state.producerId] : [] }));
    }
    state.viewers = Math.max(state.viewers, viewersPerRoom);
  }
  const perWorker = workers.map(() => []);
  specs.forEach((s, i) => perWorker[i % workers.length].push(s));
  await Promise.all(
    workers.map((w, i) =>
      perWorker[i].length
        ? workerCall(w, { cmd: 'add', bots: perWorker[i], staggerMs: config.fleet?.staggerMs ?? 150 }, 'added')
        : null
    )
  );
}

async function snapshot() {
  const replies = await Promise.all(workers.map((w) => workerCall(w, { cmd: 'stats' }, 'stats')));
  return { at: performance.now(), replies, botBox: sampleBotBoxCpu(), ownTime: { receivedAt: performance.now(), upsets: timeWatch.report() }, selfChecks: await scrapeSelfChecks(config.target.url).catch(() => null) };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function sum(replies, pick) {
  return replies.reduce((acc, r) => acc + pick(r), 0);
}

// Share of canary frames decoded at each size during the window, e.g.
// { "540x960": 0.93, "270x480": 0.07 } — which simulcast layer Viewers really got.
function framesBySizeDelta(a, b) {
  const counts = {};
  for (const [snap, sign] of [[b, 1], [a, -1]]) {
    for (const r of snap.replies) {
      for (const [size, n] of Object.entries(r.counters.canaryFramesBySize)) counts[size] = (counts[size] ?? 0) + sign * n;
    }
  }
  const total = Object.values(counts).reduce((x, y) => x + y, 0);
  if (total <= 0) return null;
  return Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).map(([size, n]) => [size, +(n / total).toFixed(3)]));
}

function fleetFigures(a, b, viewersExpected) {
  const dt = (b.at - a.at) / 1000;
  const rx = (k) => sum(b.replies, (r) => r.rx[k]) - sum(a.replies, (r) => r.rx[k]);
  const c = (k) => sum(b.replies, (r) => r.counters[k]);
  const lossPct = (lost, recv) => (recv + lost > 0 ? (100 * lost) / (recv + lost) : null);

  const joins = [];
  b.replies.forEach((r, i) => {
    joins.push(...r.counters.joinLatenciesMs.slice(joinSeen[i]));
    joinSeen[i] = r.counters.joinLatenciesMs.length;
  });
  joins.sort((x, y) => x - y);

  const viewers = c('botsConnected') - c('hostsPublishing');
  const bytesPerViewerPerSec = viewers > 0 ? rx('transportBytesReceived') / dt / viewers : null;
  const canaries = c('canaries');
  const botVcpu = (sum(b.replies, (r) => r.cpuMicros) - sum(a.replies, (r) => r.cpuMicros)) / 1e6 / dt;
  return {
    windowSeconds: dt,
    viewersExpected,
    viewersConnected: viewers,
    hostsPublishing: c('hostsPublishing'),
    videoConsumersActive: c('videoConsumersActive'),
    audioConsumersActive: c('audioConsumersActive'),
    canaries,
    errors: c('errors'),
    joinMs: { n: joins.length, p50: percentile(joins, 50), p95: percentile(joins, 95), p99: percentile(joins, 99) },
    videoLossPct: lossPct(rx('videoPacketsLost'), rx('videoPacketsReceived')),
    audioLossPct: lossPct(rx('audioPacketsLost'), rx('audioPacketsReceived')),
    rxKbpsPerViewer: bytesPerViewerPerSec === null ? null : (bytesPerViewerPerSec * 8) / 1000,
    gbPerViewerHour: bytesPerViewerPerSec === null ? null : (bytesPerViewerPerSec * 3600) / 1e9,
    decodedFpsPerViewer: viewers > 0 ? rx('videoFramesDecoded') / dt / viewers : null,
    canaryDecodedFps:
      canaries > 0 ? (c('canaryFramesDecoded') - sum(a.replies, (r) => r.counters.canaryFramesDecoded)) / dt / canaries : null,
    canaryFramesBySize: framesBySizeDelta(a, b),
    botVcpu,
    botVcpuPerViewer: viewers > 0 ? botVcpu / viewers : null,
    botBoxCpuPct: botBoxCpuPct(a.botBox, b.botBox),
    botBoxTime: timeUpsetFigures(
      [b.ownTime, ...b.replies.map((r) => ({ receivedAt: r.receivedAt, upsets: r.timeUpsets }))],
      a.at - BOT_BOX_TIME_LEAD_SECONDS * 1000,
      b.at
    ),
    hostLayers: b.replies.flatMap((r) => r.hosts),
  };
}

async function main() {
  if (argv['dry-run']) return dryRun();

  mkdirSync(runDir, { recursive: true });
  const recorder = new VideoRunRecorder(runDir, { config, argv, runner: 'run-video.mjs' });
  spawnWorkers();
  const baseline = prom ? await readHostFigures(prom, { region, windowSeconds: 60 }).catch((e) => ({ error: e.message })) : null;
  await recorder.recordBaseline(baseline);
  const steps = [];

  for (const [i, step] of config.ramp.steps.entries()) {
    const { rooms, viewersPerRoom } = step;
    console.log(`\n▶ step ${i}: ${rooms} rooms × ${viewersPerRoom} Viewers (+${rooms} Hosts), mode ${config.mode}`);
    const startedAt = new Date().toISOString();
    await scaleTo(rooms, viewersPerRoom);
    console.log(`  warming up ${warmupSeconds}s, then holding ${holdSeconds}s…`);
    await sleep(warmupSeconds);
    const a = await snapshot();
    const measureStartedAt = new Date().toISOString();
    await sleep(holdSeconds);
    const b = await snapshot();
    const fleet = fleetFigures(a, b, rooms * viewersPerRoom);
    const selfChecks = selfCheckDelta(a.selfChecks, b.selfChecks);
    const evaluation = await evaluateVideoStep({
      prom,
      region,
      windowSeconds: fleet.windowSeconds,
      expectedWorkers: config.target.expectedWorkers,
      fleet: { videoLossPct: fleet.videoLossPct, joinP95Ms: fleet.joinMs.p95, botBoxCpuPct: fleet.botBoxCpuPct, botBoxTime: fleet.botBoxTime },
      selfChecks,
    });
    const record = {
      stepIndex: i,
      mode: config.mode,
      rooms,
      viewersPerRoom,
      startedAt,
      measureStartedAt,
      endedAt: new Date().toISOString(),
      fleet,
      selfChecks,
      evaluation,
    };
    await recorder.recordStep(record, baseline);
    steps.push(record);
    console.log(
      `  viewers ${fleet.viewersConnected}/${fleet.viewersExpected} · video loss ${fmt(fleet.videoLossPct, 3)} % · ` +
        `${fmt(fleet.rxKbpsPerViewer, 0)} kbps/Viewer · canary ${fmt(fleet.canaryDecodedFps, 1)} fps · ` +
        `join p95 ${fmt(fleet.joinMs.p95, 0)} ms · bot box ${fmt(fleet.botBoxCpuPct, 1)} %, clock steps ${fleet.botBoxTime.clockSteps} / freezes ${fleet.botBoxTime.freezes} · errors ${fleet.errors}`
    );
    console.log(`  verdict: ${evaluation.verdict}${evaluation.firstFailingGate ? ` (${evaluation.verdict === 'VOID' ? 'also tripped' : 'first failing gate'}: ${evaluation.firstFailingGate})` : ''}${evaluation.voidReasons.length ? ` — ${evaluation.voidReasons.join('; ')}` : ''}`);

    if (evaluation.verdict === 'FAIL' && (config.ramp.stopOnFail ?? true)) {
      console.log('  first gate failure — ceiling found, stopping ramp.');
      break;
    }
    if (evaluation.verdict === 'VOID') {
      console.log('  ⚠️ VOID step — this run certifies nothing above here; fix the environment or the bot box.');
      break;
    }
  }

  await recorder.writeSummary(steps, baseline);
  console.log(`\nRun recorded in ${runDir}`);
  await Promise.all(workers.map((w) => workerCall(w, { cmd: 'stop' }, 'stopped')));
}

function fmt(n, digits) {
  return n === null || n === undefined || Number.isNaN(n) ? '—' : Number(n).toFixed(digits);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
