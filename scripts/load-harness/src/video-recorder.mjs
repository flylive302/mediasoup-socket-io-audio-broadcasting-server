/**
 * Run recorder for video ramps — the video twin of recorder.mjs (which stays
 * the audio one). Same layout: run-meta.json, steps.jsonl (one line per step),
 * SUMMARY.md. Verdicts come from video-queries.mjs; this file only derives
 * per-Viewer figures and renders them.
 */
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EGRESS_USD_PER_GB, PRD_USD_PER_VIEWER_HOUR, VIDEO_STOP_RULE } from './video-queries.mjs';

const SUSTAINED_MS = 10 * 60 * 1000;
const MIB = 2 ** 20;

function fmt(n, digits = 1) {
  if (n === undefined || n === null || Number.isNaN(n)) return '—';
  return Number(n).toFixed(digits);
}

/** Per-Viewer figures from one step's host readouts against the idle baseline. */
export function derivePerViewer(step, baseline) {
  const host = step.evaluation?.host;
  // With an HLS tier, only WebRTC Viewers load MSAB's media path.
  const viewers = step.fleet.webrtcViewers ?? step.fleet.viewersConnected;
  const out = {
    usdPerViewerHourBots: step.fleet.gbPerViewerHour === null ? null : step.fleet.gbPerViewerHour * EGRESS_USD_PER_GB,
    prdUsdPerViewerHour: PRD_USD_PER_VIEWER_HOUR[step.mode] ?? null,
    vcpuPer100Viewers: null,
    memMiBPer100Viewers: null,
    gbPerViewerHourHostTx: null,
  };
  if (!host || viewers <= 0) return out;
  const vcpus = host.hostVcpus;
  if (host.hostCpuPct !== null && vcpus) {
    const idle = baseline?.hostCpuPct ?? 0;
    out.vcpuPer100Viewers = ((((host.hostCpuPct - idle) / 100) * vcpus) / viewers) * 100;
  }
  if (host.memUsedBytes !== null && baseline?.memUsedBytes != null) {
    out.memMiBPer100Viewers = ((host.memUsedBytes - baseline.memUsedBytes) / viewers / MIB) * 100;
  }
  if (host.netTxBytesPerSec !== null) out.gbPerViewerHourHostTx = (host.netTxBytesPerSec * 3600) / 1e9 / viewers;
  return out;
}

export class VideoRunRecorder {
  constructor(outDir, runMeta) {
    this.outDir = outDir;
    this.stepsPath = path.join(outDir, 'steps.jsonl');
    this.summaryPath = path.join(outDir, 'SUMMARY.md');
    this.runMeta = { ...runMeta, startedAt: new Date().toISOString(), stopRule: VIDEO_STOP_RULE };
    this._ready = mkdir(outDir, { recursive: true }).then(() =>
      writeFile(path.join(outDir, 'run-meta.json'), JSON.stringify(this.runMeta, null, 2))
    );
  }

  async recordBaseline(baseline) {
    await this._ready;
    await appendFile(this.stepsPath, JSON.stringify({ baseline }) + '\n');
  }

  async recordStep(step, baseline) {
    await this._ready;
    await appendFile(this.stepsPath, JSON.stringify({ ...step, perViewer: derivePerViewer(step, baseline) }) + '\n');
  }

  async writeSummary(steps, baseline) {
    await this._ready;
    const cfg = this.runMeta.config;
    const header =
      '| Step | Rooms × Viewers | Viewers on video | Verdict | Failing gate / void reason | Host CPU % | Max worker core % | vCPU / 100 Viewers | Mem MiB / 100 Viewers | Lag p99 max ms | Video loss % | Join p50 / p95 / p99 ms | kbps / Viewer | GB / Viewer-h (bots) | GB / Viewer-h (host tx) | $ / Viewer-h vs PRD | Canary fps (decoded sizes) | Bot box CPU % | Bot vCPU / Viewer | Q11 / Q12 |\n' +
      '|' + '---|'.repeat(20);
    const rows = steps.map((s) => {
      const f = s.fleet;
      const e = s.evaluation;
      const h = e.host;
      const pv = derivePerViewer(s, baseline);
      const why = stepWhy(e) || '—';
      const sc = s.selfChecks ? `${s.selfChecks.mediaRoomGateRejections} / ${s.selfChecks.eventBudgetExceeded}` : 'not read';
      return `| ${[
        s.stepIndex,
        `${s.rooms} × ${s.viewersPerRoom}`,
        `${f.videoConsumersActive} / ${s.hls?.expected.webrtc ?? f.viewersExpected}`,
        e.verdict,
        why,
        fmt(h?.hostCpuPct),
        fmt(h?.maxWorkerCorePct),
        fmt(pv.vcpuPer100Viewers, 3),
        fmt(pv.memMiBPer100Viewers, 1),
        fmt(h?.eventLoopLagP99MaxMs, 1),
        fmt(f.videoLossPct, 3),
        `${fmt(f.joinMs.p50, 0)} / ${fmt(f.joinMs.p95, 0)} / ${fmt(f.joinMs.p99, 0)}`,
        fmt(f.rxKbpsPerViewer, 0),
        fmt(f.gbPerViewerHour, 3),
        fmt(pv.gbPerViewerHourHostTx, 3),
        `${fmt(pv.usdPerViewerHourBots, 4)} vs ${fmt(pv.prdUsdPerViewerHour, 3)}`,
        `${fmt(f.canaryDecodedFps, 1)}${f.canaryFramesBySize ? ` (${Object.entries(f.canaryFramesBySize).map(([k, v]) => `${k} ${Math.round(v * 100)} %`).join(', ')})` : ''}`,
        fmt(f.botBoxCpuPct, 1),
        fmt(f.botVcpuPerViewer, 4),
        sc,
      ].join(' | ')} |`;
    });

    const passes = steps.filter(
      (s) => s.evaluation.verdict === 'PASS' && Date.parse(s.endedAt) - Date.parse(s.measureStartedAt) >= SUSTAINED_MS
    );
    const best = passes.reduce((acc, s) => (!acc || s.fleet.viewersConnected > acc.fleet.viewersConnected ? s : acc), null);
    const workers = cfg.target.expectedWorkers;
    const knee = best
      ? [
          `Highest step that PASSED a ≥10-min hold: **step ${best.stepIndex}, ${best.fleet.viewersConnected} Viewers** → ` +
            `**${fmt(best.fleet.viewersConnected / workers, 0)} Viewers per worker** (${workers} workers).`,
          (() => {
            const above = steps.find((s) => s.stepIndex === best.stepIndex + 1);
            if (!above) return 'No step above it was recorded in this run — a floor, not a knee.';
            const why = stepWhy(above.evaluation);
            return `Step above (${above.stepIndex}): **${above.evaluation.verdict}** — ${why || 'no reason recorded'}.`;
          })(),
        ]
      : ['No step PASSED a ≥10-min hold — no Viewers-per-worker figure from this run.'];

    const md = [
      `# Video load run — ${cfg.mode}`,
      '',
      `Run started: ${this.runMeta.startedAt} · runner: ${this.runMeta.runner} · target: ${cfg.target.url} · roomPrefix: ${cfg.ramp.roomPrefix}`,
      `Stop rule (ticket 03): host CPU ≥ ${VIDEO_STOP_RULE.hostCpuPct} % or a worker core ≥ ${VIDEO_STOP_RULE.workerCorePct} % · video loss > ${VIDEO_STOP_RULE.viewerVideoLossPct} % · join p95 > ${VIDEO_STOP_RULE.joinP95Ms} ms · lag p99 > ${VIDEO_STOP_RULE.eventLoopLagP99Ms} ms · bot box > ${VIDEO_STOP_RULE.botBoxCpuPct} % or a bot box clock step ≥ ${VIDEO_STOP_RULE.botBoxClockStepMs} ms / bot process freeze ≥ ${VIDEO_STOP_RULE.botBoxFreezeMs} ms (hold + ${VIDEO_STOP_RULE.botBoxTimeLeadSeconds} s before) = VOID`,
      `Egress price: $${EGRESS_USD_PER_GB}/GB (EC2 Mumbai, first 10 TB) — the PRD cost table's basis.`,
      '',
      header,
      ...rows,
      '',
      '## Figure',
      '',
      ...knee,
      '',
      ...(cfg.hls ? hlsSection(steps) : []),
    ].join('\n');
    await writeFile(this.summaryPath, md);
  }
}

function hlsSection(steps) {
  const header =
    '| Step | WebRTC / HLS expected | WebRTC / HLS acked | HLS with a segment | First segment p50 / max ms | Segments | kbps / HLS Viewer | Failed fetches | Stalls / stalled at end | Live delay mean / max ms | HLS checks |\n' +
    '|' + '---|'.repeat(11);
  const rows = steps.map((s) => {
    const h = s.hls;
    return `| ${[
      s.stepIndex,
      `${h.expected.webrtc} / ${h.expected.hls}`,
      `${h.acked.webrtc} / ${h.acked.hls}`,
      h.viewersWithSegment,
      `${fmt(h.firstSegmentMs.p50, 0)} / ${fmt(h.firstSegmentMs.max, 0)}`,
      h.segments,
      fmt(h.kbpsPerViewer, 0),
      h.failedFetches,
      `${h.stalls} / ${h.stalledNow}`,
      `${fmt(h.liveDelayMs.mean, 0)} / ${fmt(h.liveDelayMs.max, 0)}`,
      h.failures.join('; ') || 'OK',
    ].join(' | ')} |`;
  });
  return [
    '## HLS tier',
    '',
    'Per-Viewer figures above divide by WebRTC Viewers only; the Viewer counts include HLS Viewers.',
    '',
    header,
    ...rows,
    '',
  ];
}

// VOID never hides a gate that also tripped.
function stepWhy(e) {
  const parts = e.verdict === 'VOID' ? [...e.voidReasons] : [];
  if (e.firstFailingGate) parts.push(e.verdict === 'VOID' ? `also tripped ${e.firstFailingGate}` : e.firstFailingGate);
  return parts.join('; ');
}
