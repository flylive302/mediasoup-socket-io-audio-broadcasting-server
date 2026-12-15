// The video stop rule (VIDEO_STOP_RULE below). The audio SLO catalog (queries.mjs) is a
// separate contract, only read from here (Q11/Q12/Q13), never changed.
import { GATES, withRegion } from './queries.mjs';
import { BOT_BOX_CPU_VOID_PCT } from './bot-box-cpu.mjs';
import { BOT_BOX_CLOCK_STEP_VOID_MS, BOT_BOX_FREEZE_VOID_MS, BOT_BOX_TIME_LEAD_SECONDS } from './bot-box-time.mjs';

export const VIDEO_STOP_RULE = Object.freeze({
  hostCpuPct: 70, // fail at ≥
  workerCorePct: 85, // fail at ≥, any core but the Node core
  viewerVideoLossPct: 1, // fail at >
  joinP95Ms: 1000, // fail at >
  eventLoopLagP99Ms: 50, // fail at >
  botBoxCpuPct: BOT_BOX_CPU_VOID_PCT, // VOID at >
  botBoxClockStepMs: BOT_BOX_CLOCK_STEP_VOID_MS, // VOID at any wall-clock step ≥, from botBoxTimeLeadSeconds before the hold to its end
  botBoxFreezeMs: BOT_BOX_FREEZE_VOID_MS, // VOID at any bot process freeze ≥, same window
  botBoxTimeLeadSeconds: BOT_BOX_TIME_LEAD_SECONDS,
});

// worker.manager.ts pins mediasoup workers to cores 1..N−1; core 0 is Node's.
const NODE_CORE = '0';

// EC2 Mumbai data transfer out, first 10 TB/month (research/06 § 6, [S13]) —
// the price the PRD's per-Viewer cost table was built from.
export const EGRESS_USD_PER_GB = 0.1093;
// PRD § Further Notes "Cost shape": WebRTC Viewer per hour. Simulcast Viewers
// get the top layer when the link allows, so they are checked against 480p.
export const PRD_USD_PER_VIEWER_HOUR = Object.freeze({ '360p': 0.031, '480p': 0.069, simulcast: 0.069 });

const SELF_CHECK_IDS = ['Q11', 'Q12', 'Q13'];

function hostQueries(region, w) {
  const r = `region="${region}"`;
  return {
    hostCpuPct: `100 * (1 - avg(rate(node_cpu_seconds_total{${r}, mode="idle"}[${w}s])))`,
    coreCpuPct: `100 * (1 - avg by (cpu) (rate(node_cpu_seconds_total{${r}, mode="idle"}[${w}s])))`,
    hostVcpus: `count(count by (cpu) (node_cpu_seconds_total{${r}}))`,
    memUsedBytes: `node_memory_MemTotal_bytes{${r}} - node_memory_MemAvailable_bytes{${r}}`,
    memTotalBytes: `node_memory_MemTotal_bytes{${r}}`,
    netTxBytesPerSec: `sum(rate(node_network_transmit_bytes_total{${r}, device!~"lo|docker.*|veth.*"}[${w}s]))`,
    netRxBytesPerSec: `sum(rate(node_network_receive_bytes_total{${r}, device!~"lo|docker.*|veth.*"}[${w}s]))`,
    eventLoopLagP99MaxS: `max(max_over_time(nodejs_eventloop_lag_p99_seconds{${r}}[${w}s]))`,
    joinP95ServerS: `histogram_quantile(0.95, sum by (le) (rate(flylive_socket_event_latency_seconds_bucket{${r}, event="room:join"}[${w}s])))`,
    nodeRssBytes: `sum(process_resident_memory_bytes{${r}})`,
    routersPerWorker: `flylive_mediasoup_routers_per_worker{${r}}`,
  };
}

const num = (results) => (results.length ? Number(results[0].value?.[1]) : null);

/**
 * Host figures over the last `windowSeconds`. Every field is null when its
 * series is absent (no node_exporter, idle box) — callers treat null as
 * "not read", never as 0.
 */
export async function readHostFigures(prom, { region, windowSeconds }) {
  if (!region) throw new Error('readHostFigures: region is required (config.target.region).');
  const w = Math.max(60, Math.round(windowSeconds));
  const q = hostQueries(region, w);
  const out = { windowSeconds: w };
  for (const [key, query] of Object.entries(q)) {
    const results = await prom.instant(query);
    if (key === 'coreCpuPct') {
      out.coreCpuPct = Object.fromEntries(results.map((s) => [s.metric.cpu, Number(s.value[1])]));
    } else if (key === 'routersPerWorker') {
      // Shows whether the Rooms spread over the workers — "per worker" assumes they did.
      out.routersPerWorker = Object.fromEntries(results.map((s) => [s.metric.worker_pid, Number(s.value[1])]));
    } else {
      out[key] = num(results);
    }
  }
  const workerCores = Object.entries(out.coreCpuPct).filter(([cpu]) => cpu !== NODE_CORE);
  out.maxWorkerCorePct = workerCores.length ? Math.max(...workerCores.map(([, v]) => v)) : null;
  out.eventLoopLagP99MaxMs = out.eventLoopLagP99MaxS === null ? null : out.eventLoopLagP99MaxS * 1000;
  out.joinP95ServerMs = out.joinP95ServerS === null || Number.isNaN(out.joinP95ServerS) ? null : out.joinP95ServerS * 1000;
  return out;
}

async function readAudioSelfChecks(prom, { region, expectedWorkers }) {
  const out = [];
  for (const def of GATES.filter((g) => SELF_CHECK_IDS.includes(g.id))) {
    const results = await prom.instant(withRegion(def.query, region));
    const values = results.map((r) => Number(r.value?.[1]));
    let status;
    if (!values.length) status = def.absent;
    else if (def.id === 'Q13') status = values.every((v) => v === expectedWorkers) ? 'pass' : 'fail';
    else status = values.every((v) => v <= def.threshold) ? 'pass' : 'fail';
    out.push({ id: def.id, kind: def.kind, status, values, note: def.note });
  }
  return out;
}

function gate(id, value, threshold, failsWhen, note) {
  if (value === null || value === undefined || Number.isNaN(value)) return { id, value: null, threshold, status: 'not-read', note };
  return { id, value, threshold, status: failsWhen(value, threshold) ? 'fail' : 'pass', note };
}

/**
 * One video step's verdict.
 *   fleet: { videoLossPct, joinP95Ms, botBoxCpuPct, botBoxTime } — from the bots themselves
 *   selfChecks: delta from msab-scrape.mjs (or null)
 *   prom: PromClient or null (no Prometheus ⇒ host gates not read ⇒ SMOKE)
 */
export async function evaluateVideoStep({ prom, region, windowSeconds, expectedWorkers, fleet, selfChecks }) {
  const rule = VIDEO_STOP_RULE;
  const host = prom ? await readHostFigures(prom, { region, windowSeconds }) : null;
  const ge = (v, t) => v >= t;
  const gt = (v, t) => v > t;

  const gates = [
    gate('VG1', host?.hostCpuPct, rule.hostCpuPct, ge, 'MSAB host CPU % over the hold (node_exporter)'),
    gate('VG2', host?.maxWorkerCorePct, rule.workerCorePct, ge, 'busiest mediasoup worker core % over the hold'),
    gate('VG3', fleet.videoLossPct, rule.viewerVideoLossPct, gt, 'video packet loss % seen by Viewers (receiver getStats)'),
    gate('VG4', fleet.joinP95Ms, rule.joinP95Ms, gt, 'room:join ack p95 ms, this step’s joins, measured by the bots'),
    gate('VG5', host?.eventLoopLagP99MaxMs, rule.eventLoopLagP99Ms, gt, 'event-loop lag p99, max over the hold'),
  ];
  if (selfChecks) {
    gates.push(gate('Q11-direct', selfChecks.mediaRoomGateRejections, 0, gt, 'media before room:join ack — harness bug'));
    gates.push(gate('Q12-direct', selfChecks.eventBudgetExceeded, 0, gt, 'event budget exceeded — harness flooding'));
  }
  const audioSelfChecks = prom ? await readAudioSelfChecks(prom, { region, expectedWorkers }) : [];
  gates.push(...audioSelfChecks);

  const t = fleet.botBoxTime;
  const window = `hold + ${rule.botBoxTimeLeadSeconds} s before`;
  const voidGates = [
    [
      gate('VOID-botbox', fleet.botBoxCpuPct, rule.botBoxCpuPct, gt, 'bot box CPU % — generator-bound, step is void'),
      () => `bot box CPU ${fleet.botBoxCpuPct.toFixed(1)} % > ${rule.botBoxCpuPct} %`,
    ],
    [
      gate('VOID-clockstep', t?.maxClockStepMs, rule.botBoxClockStepMs, ge, `largest bot-box wall-clock step ms, ${window}`),
      () => `bot box wall clock stepped ${t.clockSteps}× (max ${t.maxClockStepMs} ms, ${window}) — BWE upset, layers and fps invalid`,
    ],
    [
      gate('VOID-freeze', t?.maxFreezeMs, rule.botBoxFreezeMs, ge, `longest bot process freeze ms, ${window}`),
      () => `a bot process froze ${t.freezes}× (max ${t.maxFreezeMs} ms, ${window}) — BWE upset, layers and fps invalid`,
    ],
  ];
  const voidReasons = voidGates.filter(([g]) => g.status === 'fail').map(([, why]) => why());
  if (fleet.videoLossPct === null) voidReasons.push('no Viewer received video — nothing measured');
  if (prom && host.hostCpuPct === null) voidReasons.push('no node_exporter CPU series — host CPU unread');

  const failing = gates.find((g) => g.status === 'fail');
  let verdict;
  if (voidReasons.length) verdict = 'VOID';
  else if (failing) verdict = 'FAIL';
  else if (!prom) verdict = 'SMOKE (no prometheus — host gates VG1/VG2/VG5 not read)';
  else verdict = gates.some((g) => g.status === 'not-read' || g.status === 'void') ? 'VOID' : 'PASS';
  if (verdict === 'VOID' && !voidReasons.length) voidReasons.push('a gate could not be read');

  return {
    at: new Date().toISOString(),
    verdict,
    // Kept on VOID too: a gate that tripped is still recorded beside the void reason.
    firstFailingGate: failing?.id ?? null,
    voidReasons,
    gates: gates.map((g) => (g.kind === 'harness-self-check' || g.id.endsWith('-direct')) && g.status === 'fail' ? { ...g, harnessBug: true } : g),
    botBox: voidGates[0][0],
    voidGates: voidGates.map(([g]) => g),
    host,
  };
}
