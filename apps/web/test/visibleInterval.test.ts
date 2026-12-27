import { expect, test } from "bun:test";
import {
  startVisibleInterval,
  type VisibleIntervalDocument,
  type VisibleIntervalScheduler,
} from "../src/lib/visibleInterval.ts";

function createFakeVisibilityEnv(initialHidden = false) {
  let hidden = initialHidden;
  const listeners = new Set<() => void>();
  const intervals = new Map<number, { readonly handler: () => void; readonly ms: number }>();
  let nextId = 1;

  const doc: VisibleIntervalDocument = {
    get hidden() {
      return hidden;
    },
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };

  const scheduler: VisibleIntervalScheduler = {
    setInterval(handler, ms) {
      const id = nextId++;
      intervals.set(id, { handler, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };

  return {
    doc,
    scheduler,
    listenerCount: () => listeners.size,
    intervalCount: () => intervals.size,
    intervalMs: () => [...intervals.values()].map((entry) => entry.ms),
    tick(times = 1) {
      for (let i = 0; i < times; i++) {
        for (const entry of intervals.values()) {
          entry.handler();
        }
      }
    },
    setHidden(nextHidden: boolean) {
      hidden = nextHidden;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

test("startVisibleInterval skips ticks while hidden, refreshes on visibility return, and cleans up", () => {
  const env = createFakeVisibilityEnv(false);
  let polls = 0;

  const stop = startVisibleInterval(
    () => {
      polls += 1;
    },
    2500,
    { document: env.doc, scheduler: env.scheduler },
  );

  expect(env.intervalCount()).toBe(1);
  expect(env.intervalMs()).toEqual([2500]);
  expect(env.listenerCount()).toBe(1);

  env.tick(2);
  expect(polls).toBe(2);

  env.setHidden(true);
  expect(polls).toBe(2);
  env.tick(24);
  expect(polls).toBe(2);

  env.setHidden(false);
  expect(polls).toBe(3);

  stop();
  expect(env.intervalCount()).toBe(0);
  expect(env.listenerCount()).toBe(0);

  env.tick(4);
  env.setHidden(true);
  env.setHidden(false);
  expect(polls).toBe(3);
});
