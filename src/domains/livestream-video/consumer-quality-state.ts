import type * as mediasoup from "mediasoup";

export type ConsumerQualityState = {
  // Set only by an audio_only choice: a picture choice resumes nothing else,
  // so it cannot start a consumer before the client's own consumer:resume.
  pausedForAudioOnly: boolean;
};

type Entry = { state: ConsumerQualityState; tail: Promise<unknown> };

const entries = new Map<string, Entry>();

// Runs `task` after every earlier task for this consumer has settled, so the
// worker sees one request's whole pause/layers/resume sequence before the next.
export function runInOrder<T>(
  consumer: mediasoup.types.Consumer,
  task: (state: ConsumerQualityState) => Promise<T>,
): Promise<T> {
  // Its close event has already fired: an entry made now would never be dropped.
  if (consumer.closed) return task({ pausedForAudioOnly: false });

  let entry = entries.get(consumer.id);
  if (!entry) {
    const created: Entry = { state: { pausedForAudioOnly: false }, tail: Promise.resolve() };
    entries.set(consumer.id, created);
    consumer.observer.once("close", () => entries.delete(consumer.id));
    entry = created;
  }
  const state = entry.state;
  const run = entry.tail.then(() => task(state));
  entry.tail = run.catch(() => undefined);
  return run;
}

export function trackedConsumerCount(): number {
  return entries.size;
}
