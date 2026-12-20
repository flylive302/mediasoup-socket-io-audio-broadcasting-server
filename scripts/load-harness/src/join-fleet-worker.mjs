// Child process hosting a shard of signaling-only join bots. The parent
// (run-join-cost.mjs) assigns bots and polls counters over IPC.

import { JoinBot } from './join-bot.mjs';

const bots = new Map();
const counters = {
  botsConnected: 0,
  errors: 0,
  errorReasons: {},
  joins: [],
  userJoinedReceived: 0,
  userJoinedBytes: 0,
  entries: [],
};

const log = (line) => process.send({ type: 'log', line });

process.on('message', async (msg) => {
  if (msg.cmd === 'add') {
    const starts = [];
    for (const spec of msg.bots) {
      const bot = new JoinBot({ ...spec, counters, log });
      bots.set(spec.id, bot);
      starts.push(
        bot.start().catch((e) => {
          counters.errors += 1;
          log(`bot ${spec.id} start failed: ${e.message}`);
        })
      );
      await new Promise((r) => setTimeout(r, msg.staggerMs ?? 0));
    }
    await Promise.all(starts);
    process.send({ type: 'added' });
  } else if (msg.cmd === 'stats') {
    const { user, system } = process.cpuUsage();
    process.send({
      type: 'stats',
      counters: {
        ...counters,
        errorReasons: { ...counters.errorReasons },
        joins: counters.joins.map((j) => ({ ...j })),
        entries: counters.entries.map((e) => ({ ...e })),
      },
      cpuMicros: user + system,
    });
  } else if (msg.cmd === 'stop') {
    await Promise.allSettled([...bots.values()].map((b) => b.stop()));
    process.send({ type: 'stopped' });
    process.exit(0);
  }
});

process.send({ type: 'ready' });
