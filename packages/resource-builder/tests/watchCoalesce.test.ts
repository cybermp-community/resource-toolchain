import { afterEach, expect, it, vi } from 'vitest';
import { createCoalescer } from '../src/build/watch/coalesce.js';

afterEach(() => {
  vi.useRealTimers();
});

it('coalesces changes in one debounce window into one sorted build', async () => {
  vi.useFakeTimers();
  const builds: string[][] = [];
  const coalescer = createCoalescer({
    debounceMs: 150,
    build: async (names) => {
      builds.push([...names]);
    },
    onError: () => {},
  });

  coalescer.add('hud');
  coalescer.add('gamemode');
  await vi.advanceTimersByTimeAsync(149);
  expect(builds).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await coalescer.idle();

  expect(builds).toEqual([['gamemode', 'hud']]);
  await coalescer.stop();
});

it('queues exactly one follow-up when a change lands during a build', async () => {
  vi.useFakeTimers();
  const builds: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const coalescer = createCoalescer({
    debounceMs: 10,
    build: async (names) => {
      builds.push([...names]);
      if (builds.length === 1) await gate;
    },
    onError: () => {},
  });

  coalescer.add('hud');
  await vi.advanceTimersByTimeAsync(10);
  expect(builds).toEqual([['hud']]);

  coalescer.add('gamemode');
  coalescer.add('gamemode');
  await vi.advanceTimersByTimeAsync(10);
  release();
  await coalescer.idle();

  expect(builds).toEqual([['hud'], ['gamemode']]);
  await coalescer.stop();
});

it('reports a failed build and keeps accepting changes', async () => {
  vi.useFakeTimers();
  const errors: unknown[] = [];
  const builds: string[][] = [];
  let failing = true;
  const coalescer = createCoalescer({
    debounceMs: 10,
    build: async (names) => {
      builds.push([...names]);
      if (failing) throw new Error('boom');
    },
    onError: (error) => {
      errors.push(error);
    },
  });

  coalescer.add('hud');
  await vi.advanceTimersByTimeAsync(10);
  await coalescer.idle();
  expect(errors).toHaveLength(1);

  failing = false;
  coalescer.add('hud');
  await vi.advanceTimersByTimeAsync(10);
  await coalescer.idle();
  expect(builds).toHaveLength(2);
  await coalescer.stop();
});

it('keeps the queue alive when a failed build handler throws', async () => {
  vi.useFakeTimers();
  const builds: string[][] = [];
  let failing = true;
  const coalescer = createCoalescer({
    debounceMs: 10,
    build: async (names) => {
      builds.push([...names]);
      if (failing) throw new Error('boom');
    },
    onError: () => {
      throw new Error('handler exploded');
    },
  });

  coalescer.add('hud');
  await vi.advanceTimersByTimeAsync(10);
  await coalescer.idle();
  expect(builds).toHaveLength(1);

  failing = false;
  coalescer.add('hud');
  await vi.advanceTimersByTimeAsync(10);
  await coalescer.idle();

  expect(builds).toHaveLength(2);
  await coalescer.stop();
});

it('stops accepting changes', async () => {
  vi.useFakeTimers();
  const builds: string[][] = [];
  const coalescer = createCoalescer({
    debounceMs: 10,
    build: async (names) => {
      builds.push([...names]);
    },
    onError: () => {},
  });

  coalescer.add('hud');
  await coalescer.stop();
  await vi.advanceTimersByTimeAsync(100);

  expect(builds).toEqual([]);
});
