// A wall-clock step on the bot box, or a stalled bot process, shifts the arrival
// times the Viewers report to the SFU: its bandwidth estimate collapses for ~3–30 s
// and simulcast Viewers fall to the low layer. The generator was the limit, so VOID.

export const BOT_BOX_CLOCK_STEP_VOID_MS = 50;
export const BOT_BOX_FREEZE_VOID_MS = 250;
// An upset this long before the hold still depresses the estimate inside it.
export const BOT_BOX_TIME_LEAD_SECONDS = 30;
const TICK_MS = 10;
// One box-wide clock step is seen by every process; reports this close are one step.
const SAME_STEP_MS = 1000;

/** Runs in every bot process; report() gives each upset's age, so another process can place it on its own clock. */
export function startTimeWatch() {
  const upsets = [];
  let wall = Date.now();
  let mono = performance.now();
  const timer = setInterval(() => {
    const wallNow = Date.now();
    const monoNow = performance.now();
    const stepMs = wallNow - wall - (monoNow - mono);
    const lateMs = monoNow - mono - TICK_MS;
    if (Math.abs(stepMs) >= BOT_BOX_CLOCK_STEP_VOID_MS) upsets.push({ kind: 'clock-step', mono: monoNow, ms: Math.round(stepMs) });
    else if (lateMs >= BOT_BOX_FREEZE_VOID_MS) upsets.push({ kind: 'freeze', mono: monoNow, ms: Math.round(lateMs) });
    wall = wallNow;
    mono = monoNow;
  }, TICK_MS);
  timer.unref();
  return {
    report: () => {
      const now = performance.now();
      return upsets.map(({ kind, mono: t, ms }) => ({ kind, ms, ageMs: now - t }));
    },
  };
}

/**
 * Upsets from every process inside [fromMono, toMono] of the caller's clock.
 * reports: [{ receivedAt: caller's performance.now() when the report arrived, upsets: report() }]
 */
export function timeUpsetFigures(reports, fromMono, toMono) {
  const steps = [];
  const freezes = [];
  for (const { receivedAt, upsets } of reports) {
    for (const u of upsets ?? []) {
      const t = receivedAt - u.ageMs;
      if (t < fromMono || t > toMono) continue;
      if (u.kind === 'freeze') freezes.push({ t, ms: u.ms });
      else if (!steps.some((s) => Math.abs(s.t - t) < SAME_STEP_MS)) steps.push({ t, ms: u.ms });
    }
  }
  const max = (list) => list.reduce((m, u) => Math.max(m, Math.abs(u.ms)), 0);
  const offsetS = (u) => +((u.t - fromMono) / 1000).toFixed(1);
  return {
    clockSteps: steps.length,
    maxClockStepMs: max(steps),
    freezes: freezes.length,
    maxFreezeMs: max(freezes),
    secondsIntoWindow: [...steps.map((u) => `step ${u.ms} ms @${offsetS(u)}s`), ...freezes.map((u) => `freeze ${u.ms} ms @${offsetS(u)}s`)],
  };
}
