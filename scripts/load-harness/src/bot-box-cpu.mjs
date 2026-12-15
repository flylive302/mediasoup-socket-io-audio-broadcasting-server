// CPU of the box the bots run on, from os.cpus() tick counters. The stop rule
// (docs/issues/video-rooms/03-server-measurements.md) marks a step VOID when
// this exceeds 70 %: the generator, not MSAB, was the limit.
//
// Locally MSAB shares the box with the bots, so a local figure is MSAB + bots.

import { cpus } from 'node:os';

export const BOT_BOX_CPU_VOID_PCT = 70;

export function sampleBotBoxCpu() {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total, cores: cpus().length };
}

/** Busy % across all cores between two samples. */
export function botBoxCpuPct(before, after) {
  const total = after.total - before.total;
  if (total <= 0) return null;
  return (100 * (total - (after.idle - before.idle))) / total;
}
