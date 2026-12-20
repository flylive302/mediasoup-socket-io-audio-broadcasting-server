/**
 * Run recorder for join-cost ramps. Same layout as video-recorder.mjs:
 * run-meta.json, steps.jsonl (one line per step), SUMMARY.md.
 */
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const JOIN_P95_GATE_MS = 1000;

/** Largest number of timestamps (ms) inside any sliding window of windowMs. */
export function maxInSlidingWindow(timesMs, windowMs) {
  const t = [...timesMs].sort((a, b) => a - b);
  let best = 0;
  for (let lo = 0, hi = 0; hi < t.length; hi++) {
    while (t[hi] - t[lo] >= windowMs) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

/**
 * MSAB's cap window is fixed and starts at its first entry, so two windows can
 * straddle one sliding second: up to 2 x cap there.
 */
export function entryCapVerdict({ cap, eligible, received, maxInSliding1s, burstSeconds }) {
  const withinSliding = maxInSliding1s <= 2 * cap;
  const withinTotal = received <= cap * (Math.ceil(burstSeconds) + 1);
  const droppedWhenExpected = !(eligible > cap * burstSeconds) || eligible - received > 0;
  return withinSliding && withinTotal && droppedWhenExpected ? 'PASS' : 'FAIL';
}

function fmt(n, digits = 1) {
  if (n === undefined || n === null || Number.isNaN(n)) return '—';
  return Number(n).toFixed(digits);
}

export class JoinCostRecorder {
  constructor(outDir, runMeta) {
    this.outDir = outDir;
    this.stepsPath = path.join(outDir, 'steps.jsonl');
    this.summaryPath = path.join(outDir, 'SUMMARY.md');
    this.runMeta = { ...runMeta, startedAt: new Date().toISOString(), joinP95GateMs: JOIN_P95_GATE_MS };
    this._ready = mkdir(outDir, { recursive: true }).then(() =>
      writeFile(path.join(outDir, 'run-meta.json'), JSON.stringify(this.runMeta, null, 2))
    );
  }

  async recordStep(step) {
    await this._ready;
    await appendFile(this.stepsPath, JSON.stringify(step) + '\n');
  }

  async writeSummary(steps) {
    await this._ready;
    const cfg = this.runMeta.config;
    const header =
      '| Step | Members target | Members connected | Joins this step | Join p50 ms | Join p95 ms | Join p99 ms | Join max ms | Ack bytes (last join) | Participants in it | Ack bytes p50 | Ack bytes max | userJoined received | userJoined / member | userJoined expected | userJoined mean bytes | Join p95 > 1 s | Host CPU % | Lag p99 max ms | Bot box CPU % | Q11 / Q12 |\n' +
      '|' + '---|'.repeat(21);
    const rows = steps.map((s) => {
      const u = s.userJoined;
      const sc = s.selfChecks ? `${s.selfChecks.mediaRoomGateRejections} / ${s.selfChecks.eventBudgetExceeded}` : 'not read';
      return `| ${[
        s.stepIndex,
        s.membersTarget,
        s.membersConnected,
        s.joinsThisStep,
        fmt(s.joinMs.p50, 0),
        fmt(s.joinMs.p95, 0),
        fmt(s.joinMs.p99, 0),
        fmt(s.joinMs.max, 0),
        s.lastJoin ? s.lastJoin.ackBytes : '—',
        s.lastJoin ? s.lastJoin.participants : '—',
        fmt(s.ackBytes.p50, 0),
        fmt(s.ackBytes.max, 0),
        u.received,
        fmt(u.perMemberMean, 2),
        u.expected,
        fmt(u.meanBytes, 0),
        s.joinP95OverGate ? 'YES' : 'no',
        fmt(s.host?.hostCpuPct),
        fmt(s.host?.eventLoopLagP99MaxMs, 1),
        fmt(s.botBoxCpuPct),
        sc,
      ].join(' | ')} |`;
    });

    const ls = steps.some((s) => s.livestreamEntries);
    const lsTable = ls
      ? [
          '',
          `## Livestream entry cap (cap ${steps[0].livestreamEntries.cap}/s per Room, observer = first joiner)`,
          '',
          'Verdict: PASS = max in any sliding 1 s <= 2 x cap AND received <= cap x (ceil(burst s) + 1) AND dropped > 0 when eligible > cap x burst s. Burst = first to last join ack of the step. The observer never receives its own entry, so it is not in eligible.',
          '',
          '| Step | Members target | Eligible | Received by observer | Dropped | Max in sliding 1 s | Burst s | Cap verdict |',
          '|---|---|---|---|---|---|---|---|',
          ...steps.map((s) => {
            const e = s.livestreamEntries;
            return `| ${[s.stepIndex, s.membersTarget, e.eligible, e.received, e.dropped, e.maxInSliding1s, fmt(e.burstSeconds, 1), e.verdict].join(' | ')} |`;
          }),
        ]
      : [];
    const errors = steps.reduce((n, s) => n + s.errors, 0);
    const md = [
      '# Join-cost run (signaling only)',
      '',
      `Run started: ${this.runMeta.startedAt} · target: ${cfg.target.url} · Room: ${this.runMeta.roomId}`,
      `Join gate: p95 > ${JOIN_P95_GATE_MS} ms is flagged, never stops the ramp. userJoined / member = received ÷ members connected at step end. Expected = Σ members already present at each of this step's joins.`,
      '',
      header,
      ...rows,
      ...lsTable,
      '',
      errors ? `Errors across the run: ${errors} (see steps.jsonl errorReasons).` : 'No join errors recorded.',
      '',
    ].join('\n');
    await writeFile(this.summaryPath, md);
  }
}
