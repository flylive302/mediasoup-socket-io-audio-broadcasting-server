#!/usr/bin/env node
// Join cost. Signaling only: bots connect a Socket.IO
// client and send room:join to ONE Room, which grows step by step (100 / 500 /
// 1,000 members). No mediasoup, no wrtc. Per step it records join ack latency,
// ack size, participants in the ack, and the room:userJoined fan-out, next to
// host CPU / event-loop lag (Prometheus) and the bot box CPU.
//
// Usage:
//   LOAD_HARNESS_ALLOW_TARGET=<host> LOAD_JWT_SECRET=<secret> [LOAD_INTERNAL_KEY=<key>] \
//     node run-join-cost.mjs --config config.join-cost-c7i-xlarge.json [--dry-run]
//
// Output: runs/join-cost-<timestamp>/ with run-meta.json, steps.jsonl, SUMMARY.md.

import { fork } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { assertSafeTarget } from './src/guard.mjs';
import { mintProfileToken } from './src/profile-token.mjs';
import { PromClient } from './src/prom.mjs';
import { botBoxCpuPct, sampleBotBoxCpu } from './src/bot-box-cpu.mjs';
import { scrapeSelfChecks, selfCheckDelta } from './src/msab-scrape.mjs';
import { readHostFigures } from './src/video-queries.mjs';
import { JOIN_P95_GATE_MS, JoinCostRecorder, entryCapVerdict, maxInSlidingWindow } from './src/join-recorder.mjs';
import { registerOwner } from './src/stub-owner.mjs';

const BOT_USER_ID_BASE = 9_000_000;
const LIVESTREAM_OWNER_ID = 8_000_000; // outside the joiners' id range
const OBSERVER_BOT_ID = 1; // the first joiner counts livestream:entry

const { values: argv } = parseArgs({
  options: {
    config: { type: 'string', default: 'config.json' },
    'dry-run': { type: 'boolean', default: false },
  },
});

const config = JSON.parse(readFileSync(argv.config, 'utf8'));
assertSafeTarget(config);
if (config.mode !== 'join-cost') throw new Error(`config.mode must be "join-cost", got "${config.mode}".`);
if (config.fleet?.userIdBase !== undefined) {
  throw new Error('fleet.userIdBase must be absent — setting it pins every bot to one JWT id (README).');
}
const jwtSecret = process.env.LOAD_JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('LOAD_JWT_SECRET (the load-test environment JWT secret, ≥32 chars) is required.');
}

const steps = config.ramp?.steps ?? [];
if (!steps.length) throw new Error('config.ramp.steps must list at least one step.');
steps.forEach((s, i) => {
  if (!Number.isInteger(s.members) || s.members < 1) throw new Error(`ramp.steps[${i}].members must be a positive integer.`);
  if (i > 0 && s.members <= steps[i - 1].members) throw new Error('ramp.steps[].members must be strictly increasing.');
});
const processes = config.fleet?.processes ?? 4;
const joinsPerSecond = config.fleet?.joinsPerSecond;
if (!(joinsPerSecond > 0)) throw new Error('config.fleet.joinsPerSecond must be a positive number.');
const settleSeconds = config.ramp.settleSeconds ?? 60;
const region = config.target.region;
const prom = config.prometheus?.url ? new PromClient(config.prometheus.url) : null;
if (prom && !region) throw new Error('config.target.region is required when prometheus.url is set (README § region).');

// The whole fleet joins at joinsPerSecond; each worker takes every `processes`-th join.
const staggerMs = (processes * 1000) / joinsPerSecond;
const livestream = config.livestream === true;
const entryCap = config.livestreamEntryMaxPerSec ?? 2; // must match the MSAB env LIVESTREAM_ENTRY_MAX_PER_SEC
// MSAB dedupes entries per (room, user) for 300 s: a reused Room id would get no entries and fake a pass.
const roomId = livestream ? `${config.ramp.roomPrefix}-${Date.now()}-0` : `${config.ramp.roomPrefix}-0`;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

function dryRun() {
  const top = steps[steps.length - 1].members;
  console.log(`Dry run: guard passed, config valid. mode=${config.mode} Room=${roomId}`);
  console.table(steps.map((s, i) => ({ step: i, members: s.members, joins: s.members - (steps[i - 1]?.members ?? 0) })));
  console.log(`Per-worker stagger: ${staggerMs} ms (${processes} workers, fleet ${joinsPerSecond} joins/s).`);
  console.log(`Top step: ${top} joins take ≈ ${(top / joinsPerSecond).toFixed(0)} s in total (plus ${settleSeconds} s settle per step).`);
}

const runDir = `runs/join-cost-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const workers = [];
let nextBotId = 1;
const joinsSeen = []; // per worker: joins already attributed to earlier steps
const entriesSeen = [];

function spawnWorkers() {
  for (let i = 0; i < processes; i++) {
    const w = fork(new URL('./src/join-fleet-worker.mjs', import.meta.url), { stdio: 'inherit' });
    w.on('message', (m) => {
      if (m.type === 'log') console.log(`[worker ${i}] ${m.line}`);
    });
    workers.push(w);
    joinsSeen.push(0);
    entriesSeen.push(0);
  }
}

function workerCall(w, msg, replyType) {
  return new Promise((resolve) => {
    const onMsg = (m) => {
      if (m.type === replyType) {
        w.off('message', onMsg);
        resolve(m);
      }
    };
    w.on('message', onMsg);
    w.send(msg);
  });
}

// The observer never receives its own entry (emitToRoom excludes the sender), so it is not counted.
let addedEligible = 0;

function isEntryEligible(token) {
  const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  return p.entry_animation_id !== null || p.slides_id !== null;
}

async function addBots(count) {
  addedEligible = 0;
  const perWorker = workers.map(() => []);
  for (let n = 0; n < count; n++) {
    const id = nextBotId++;
    const token = mintProfileToken(jwtSecret, BOT_USER_ID_BASE + id);
    if (id !== OBSERVER_BOT_ID && isEntryEligible(token)) addedEligible += 1;
    perWorker[(id - 1) % workers.length].push({
      id,
      roomId,
      url: config.target.url,
      origin: config.target.origin,
      token,
      observeEntries: livestream && id === OBSERVER_BOT_ID,
    });
  }
  await Promise.all(
    workers.map((w, i) => (perWorker[i].length ? workerCall(w, { cmd: 'add', bots: perWorker[i], staggerMs }, 'added') : null))
  );
}

async function snapshot() {
  const replies = await Promise.all(workers.map((w) => workerCall(w, { cmd: 'stats' }, 'stats')));
  return { at: performance.now(), replies, botBox: sampleBotBoxCpu(), selfChecks: await scrapeSelfChecks(config.target.url).catch(() => null) };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const sum = (replies, pick) => replies.reduce((acc, r) => acc + pick(r), 0);
const asc = (x, y) => x - y;

function stepFigures(a, b, { stepIndex, membersTarget, previousMembers }) {
  const joins = [];
  b.replies.forEach((r, i) => {
    joins.push(...r.counters.joins.slice(joinsSeen[i]));
    joinsSeen[i] = r.counters.joins.length;
  });
  const ms = joins.map((j) => j.ms).sort(asc);
  const bytes = joins.map((j) => j.ackBytes).sort(asc);
  const lastJoin = joins.reduce((acc, j) => (!acc || j.at > acc.at ? j : acc), null);
  const c = (k, snap) => sum(snap.replies, (r) => r.counters[k]);

  const received = c('userJoinedReceived', b) - c('userJoinedReceived', a);
  const receivedBytes = c('userJoinedBytes', b) - c('userJoinedBytes', a);
  const membersConnected = c('botsConnected', b);
  // Join k (1-based, whole run) is seen by the k-1 members already present.
  const expected = joins.length && !livestream ? ((previousMembers + previousMembers + joins.length - 1) * joins.length) / 2 : 0;

  const reasons = {};
  for (const r of b.replies) for (const [k, n] of Object.entries(r.counters.errorReasons)) reasons[k] = (reasons[k] ?? 0) + n;
  const entries = [];
  b.replies.forEach((r, i) => {
    entries.push(...r.counters.entries.slice(entriesSeen[i]));
    entriesSeen[i] = r.counters.entries.length;
  });
  let livestreamEntries = null;
  if (livestream) {
    const joinTimes = joins.map((j) => j.at);
    const burstSeconds = joinTimes.length ? (Math.max(...joinTimes) - Math.min(...joinTimes)) / 1000 : 0;
    const maxIn1s = maxInSlidingWindow(entries.map((e) => e.at), 1000);
    livestreamEntries = {
      cap: entryCap,
      eligible: addedEligible,
      received: entries.length,
      dropped: addedEligible - entries.length,
      maxInSliding1s: maxIn1s,
      burstSeconds,
    };
    livestreamEntries.verdict = entryCapVerdict(livestreamEntries);
  }
  const joinMs = { p50: percentile(ms, 50), p95: percentile(ms, 95), p99: percentile(ms, 99), max: ms.length ? ms[ms.length - 1] : null };
  const dt = (b.at - a.at) / 1000;
  const botVcpu = (sum(b.replies, (r) => r.cpuMicros) - sum(a.replies, (r) => r.cpuMicros)) / 1e6 / dt;

  return {
    stepIndex,
    membersTarget,
    membersConnected,
    joinsThisStep: joins.length,
    joinMs,
    lastJoin: lastJoin ? { ackBytes: lastJoin.ackBytes, participants: lastJoin.participants } : null,
    ackBytes: { p50: percentile(bytes, 50), max: bytes.length ? bytes[bytes.length - 1] : null },
    userJoined: {
      received,
      perMemberMean: membersConnected > 0 ? received / membersConnected : null,
      expected,
      meanBytes: received > 0 ? receivedBytes / received : null,
    },
    livestreamEntries,
    joinP95OverGate: joinMs.p95 !== null && joinMs.p95 > JOIN_P95_GATE_MS,
    errors: c('errors', b),
    errorReasons: reasons,
    windowSeconds: dt,
    botVcpu,
    botBoxCpuPct: botBoxCpuPct(a.botBox, b.botBox),
    selfChecks: selfCheckDelta(a.selfChecks, b.selfChecks),
  };
}

const fmt = (n, d) => (n === null || n === undefined || Number.isNaN(n) ? '—' : Number(n).toFixed(d));

async function main() {
  if (argv['dry-run']) return dryRun();

  mkdirSync(runDir, { recursive: true });
  const recorder = new JoinCostRecorder(runDir, { config, argv, runner: 'run-join-cost.mjs', roomId });
  if (livestream) await registerOwner(config.target.url, roomId, LIVESTREAM_OWNER_ID);
  spawnWorkers();
  const recorded = [];
  let previousMembers = 0;

  for (const [i, step] of steps.entries()) {
    const toAdd = step.members - previousMembers;
    console.log(`\n▶ step ${i}: ${previousMembers} → ${step.members} members in ${roomId} (+${toAdd} joins)`);
    const startedAt = new Date().toISOString();
    const a = await snapshot();
    await addBots(toAdd);
    console.log(`  joins done, settling ${settleSeconds}s…`);
    await sleep(settleSeconds);
    const b = await snapshot();

    const figures = stepFigures(a, b, { stepIndex: i, membersTarget: step.members, previousMembers });
    const host = prom
      ? await readHostFigures(prom, { region, windowSeconds: Math.ceil(figures.windowSeconds) }).catch((e) => ({ error: e.message }))
      : null;
    const record = { ...figures, host, startedAt, endedAt: new Date().toISOString() };
    await recorder.recordStep(record);
    recorded.push(record);
    previousMembers = step.members;
    console.log(
      `  members ${figures.membersConnected}/${step.members} · join p50/p95/p99 ${fmt(figures.joinMs.p50, 0)}/${fmt(figures.joinMs.p95, 0)}/${fmt(figures.joinMs.p99, 0)} ms · ` +
        `ack ${fmt(figures.lastJoin?.ackBytes, 0)} B (${fmt(figures.lastJoin?.participants, 0)} participants) · ` +
        `userJoined ${figures.userJoined.received}/${figures.userJoined.expected} · bot box ${fmt(figures.botBoxCpuPct, 1)} % · errors ${figures.errors}` +
        `${figures.livestreamEntries ? ` · entries ${figures.livestreamEntries.received}/${figures.livestreamEntries.eligible} eligible, max ${figures.livestreamEntries.maxInSliding1s}/s, cap ${figures.livestreamEntries.verdict}` : ''}` +
        `${figures.joinP95OverGate ? ' · JOIN P95 > 1 s' : ''}`
    );
  }

  await recorder.writeSummary(recorded);
  console.log(`\nRun recorded in ${runDir}`);
  await Promise.all(workers.map((w) => workerCall(w, { cmd: 'stop' }, 'stopped')));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
