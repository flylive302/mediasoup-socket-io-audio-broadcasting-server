// Reads MSAB's own /metrics/prometheus directly (X-Internal-Key = the target's
// LARAVEL_INTERNAL_KEY, passed in as LOAD_INTERNAL_KEY). This is how the two
// harness self-checks — SLO gates Q11 (media touched before the room:join ack)
// and Q12 (event budget exceeded) — are proven on a box with no Prometheus,
// e.g. the local smoke. With Prometheus present, queries.mjs's Q11/Q12 run too.
//
// Counters are born on their first increment (gotchas/aws-ops.md § Counter
// series do not exist on a freshly replaced box), so an absent series reads 0.
// The values are cumulative since MSAB boot: compare two scrapes, never one.

const WATCHED = {
  mediaRoomGateRejections: 'flylive_media_room_gate_rejections_total',
  eventBudgetExceeded: 'flylive_socket_event_budget_exceeded_total',
  workersActive: 'flylive_mediasoup_workers_active',
};

function sumSeries(text, name) {
  let total = 0;
  for (const line of text.split('\n')) {
    if (!line.startsWith(name)) continue;
    const rest = line.slice(name.length);
    if (rest[0] !== '{' && rest[0] !== ' ') continue;
    const value = Number(line.slice(line.lastIndexOf(' ') + 1));
    if (Number.isFinite(value)) total += value;
  }
  return total;
}

/** null when no key is configured — the caller records "not read", never 0. */
export async function scrapeSelfChecks(targetUrl, internalKey = process.env.LOAD_INTERNAL_KEY) {
  if (!internalKey) return null;
  const res = await fetch(new URL('/metrics/prometheus', targetUrl), {
    headers: { 'X-Internal-Key': internalKey },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`scrapeSelfChecks: HTTP ${res.status} from ${targetUrl}/metrics/prometheus`);
  const text = await res.text();
  const out = { at: new Date().toISOString() };
  for (const [key, name] of Object.entries(WATCHED)) out[key] = sumSeries(text, name);
  return out;
}

/** Counter increase between two scrapes; null if either is missing. */
export function selfCheckDelta(before, after) {
  if (!before || !after) return null;
  return {
    mediaRoomGateRejections: after.mediaRoomGateRejections - before.mediaRoomGateRejections,
    eventBudgetExceeded: after.eventBudgetExceeded - before.eventBudgetExceeded,
    workersActive: after.workersActive,
  };
}
