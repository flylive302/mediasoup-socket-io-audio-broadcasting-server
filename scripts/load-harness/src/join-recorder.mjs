/**
 * Run recorder for join-cost ramps. Same layout as video-recorder.mjs:
 * run-meta.json, steps.jsonl (one line per step), SUMMARY.md.
 */
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const JOIN_P95_GATE_MS = 1000;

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

    const errors = steps.reduce((n, s) => n + s.errors, 0);
    const md = [
      '# Join-cost run (signaling only)',
      '',
      `Run started: ${this.runMeta.startedAt} · target: ${cfg.target.url} · Room: ${this.runMeta.roomId}`,
      `Join gate: p95 > ${JOIN_P95_GATE_MS} ms is flagged, never stops the ramp. userJoined / member = received ÷ members connected at step end. Expected = Σ members already present at each of this step's joins.`,
      '',
      header,
      ...rows,
      '',
      errors ? `Errors across the run: ${errors} (see steps.jsonl errorReasons).` : 'No join errors recorded.',
      '',
    ].join('\n');
    await writeFile(this.summaryPath, md);
  }
}
