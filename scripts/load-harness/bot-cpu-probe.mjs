#!/usr/bin/env node
// Bot-side CPU per video Viewer — sizes the loadgen box before a ramp
// (70 % generator-headroom rule). One Host in its own process; then, per
// variant, N Viewers in a fresh process whose whole-process CPU (all libwebrtc
// threads included) is read over a fixed window.
//
//   viewer : consumes picture + sound, no sink attached
//   canary : also attaches RTCVideoSink + RTCAudioSink and counts frames
//
// Usage (same guard and env as run.mjs):
//   LOAD_HARNESS_ALLOW_TARGET=<host> LOAD_JWT_SECRET=<secret> \
//     node bot-cpu-probe.mjs --config config.video-smoke-360p.json --viewers 20 --seconds 60

import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { parseArgs } from 'node:util';
import { assertSafeTarget } from './src/guard.mjs';
import { mintToken } from './src/token.mjs';

const { values: argv } = parseArgs({
  options: {
    config: { type: 'string' },
    viewers: { type: 'string', default: '20' },
    seconds: { type: 'string', default: '60' },
    warmup: { type: 'string', default: '20' },
    variants: { type: 'string', default: 'viewer,canary' },
    processes: { type: 'string', default: '1' },
  },
});
if (!argv.config) throw new Error('--config <video config> is required (its target, mode and roomPrefix are used).');

const config = JSON.parse(readFileSync(argv.config, 'utf8'));
assertSafeTarget(config);
const jwtSecret = process.env.LOAD_JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) throw new Error('LOAD_JWT_SECRET (≥32 chars) is required.');

const viewers = Number(argv.viewers);
const seconds = Number(argv.seconds);
const warmup = Number(argv.warmup);
const roomId = `${config.ramp.roomPrefix}-0`;
const mode = config.mode;
let nextId = 1;

function spawn() {
  const w = fork(new URL('./src/video-fleet-worker.mjs', import.meta.url), { stdio: 'inherit' });
  w.on('message', (m) => m.type === 'log' && console.log(`  [bot] ${m.line}`));
  return w;
}

function call(w, msg, replyType) {
  return new Promise((resolve) => {
    const on = (m) => {
      if (m.type === replyType) {
        w.off('message', on);
        resolve(m);
      }
    };
    w.on('message', on);
    w.send(msg);
  });
}

function spec(role, extra = {}) {
  const id = nextId++;
  return {
    id,
    role,
    mode,
    roomId,
    url: config.target.url,
    origin: config.target.origin,
    token: mintToken(jwtSecret, 9_500_000 + id),
    ...extra,
  };
}

// Sums every shard's reply into one { counters, rx, cpuMicros } — per-process
// figures would hide a per-process bottleneck (wrtc runs one network thread per process).
async function statsOf(procs) {
  const replies = await Promise.all(procs.map((p) => call(p, { cmd: 'stats' }, 'stats')));
  const merged = { counters: {}, rx: {}, cpuMicros: 0 };
  for (const r of replies) {
    merged.cpuMicros += r.cpuMicros;
    for (const [k, v] of Object.entries(r.rx)) merged.rx[k] = (merged.rx[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.counters)) if (typeof v === 'number') merged.counters[k] = (merged.counters[k] ?? 0) + v;
  }
  return merged;
}

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

async function main() {
  console.log(`bot-cpu-probe: mode=${mode} room=${roomId} viewers=${viewers} in ${argv.processes} process(es) window=${seconds}s warmup=${warmup}s, ${cpus().length} cores here`);
  const hostProc = spawn();
  const added = await call(hostProc, { cmd: 'add', bots: [spec('host')], staggerMs: 0, awaitStart: true }, 'added');
  const producerId = added.producers[0]?.videoProducerId;
  if (!producerId) throw new Error('Host did not publish video — see the [bot] log above.');
  await sleep(5);
  const h0 = await call(hostProc, { cmd: 'stats' }, 'stats');
  await sleep(10);
  const h1 = await call(hostProc, { cmd: 'stats' }, 'stats');
  const hostCpu = (h1.cpuMicros - h0.cpuMicros) / 1e6 / 10;
  console.log(`host: ${hostCpu.toFixed(3)} vCPU (encode + Opus), layers:`);
  console.table(h1.hosts[0]?.layers ?? []);

  const results = [];
  for (const role of argv.variants.split(',')) {
    const procs = Array.from({ length: Number(argv.processes) }, spawn);
    const shards = procs.map(() => []);
    for (let v = 0; v < viewers; v++) shards[v % procs.length].push(spec(role, { videoProducerIds: [producerId] }));
    await Promise.all(procs.map((p, i) => call(p, { cmd: 'add', bots: shards[i], staggerMs: 100, awaitStart: true }, 'added')));
    await sleep(warmup);
    const a = await statsOf(procs);
    const t0 = performance.now();
    await sleep(seconds);
    const b = await statsOf(procs);
    const dt = (performance.now() - t0) / 1000;
    const vcpu = (b.cpuMicros - a.cpuMicros) / 1e6 / dt;
    const dRecv = b.rx.videoPacketsReceived - a.rx.videoPacketsReceived;
    const dLost = b.rx.videoPacketsLost - a.rx.videoPacketsLost;
    const dBytes = b.rx.transportBytesReceived - a.rx.transportBytesReceived;
    const row = {
      variant: role,
      viewers,
      connected: b.counters.botsConnected,
      videoConsumers: b.counters.videoConsumersActive,
      errors: b.counters.errors,
      vcpuTotal: +vcpu.toFixed(3),
      vcpuPerViewer: +(vcpu / viewers).toFixed(4),
      rxKbpsPerViewer: +((dBytes * 8) / 1000 / dt / viewers).toFixed(0),
      videoLossPct: dRecv + dLost > 0 ? +((100 * dLost) / (dRecv + dLost)).toFixed(3) : null,
      audioLossPct: (() => {
        const r = b.rx.audioPacketsReceived - a.rx.audioPacketsReceived;
        const l = b.rx.audioPacketsLost - a.rx.audioPacketsLost;
        return r + l > 0 ? +((100 * l) / (r + l)).toFixed(3) : null;
      })(),
      framesDecodedPerViewerFps: +((b.rx.videoFramesDecoded - a.rx.videoFramesDecoded) / dt / viewers).toFixed(1),
      nacksPerViewerPerSec: +((b.rx.videoNackCount - a.rx.videoNackCount) / dt / viewers).toFixed(2),
      plisPerViewer: +((b.rx.videoPliCount - a.rx.videoPliCount) / viewers).toFixed(1),
      canarySinkFps: b.counters.canaries
        ? +((b.counters.canaryFramesDecoded - a.counters.canaryFramesDecoded) / dt / b.counters.canaries).toFixed(1)
        : null,
    };
    results.push(row);
    await Promise.all(procs.map((p) => call(p, { cmd: 'stop' }, 'stopped')));
  }
  console.table(results);
  const hEnd = await call(hostProc, { cmd: 'stats' }, 'stats');
  console.log('host layers at end:');
  console.table(hEnd.hosts[0]?.layers ?? []);
  for (const r of results) {
    const per1000 = r.vcpuPerViewer * 1000;
    console.log(
      `${r.variant}: ${r.vcpuPerViewer} vCPU/viewer → 1,000 Viewers ≈ ${per1000.toFixed(1)} vCPU busy → ` +
        `≥ ${Math.ceil(per1000 / 0.7)} vCPU at 70 % headroom`
    );
  }
  console.log(JSON.stringify({ probe: 'bot-cpu', mode, hostVcpu: hostCpu, results }));
  await call(hostProc, { cmd: 'stop' }, 'stopped');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
