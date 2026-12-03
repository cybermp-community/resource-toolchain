/**
 * Rebuild coalescing: turn a burst of file changes into serial builds.
 *
 * Watch mode receives changes faster than a build can finish, and a build
 * started per event would overlap work and race on the same output. The
 * coalescer debounces a burst into one build, names every changed target in
 * that build, and never runs two builds at once: changes that arrive mid-build
 * are folded into exactly one follow-up rather than queued per event.
 *
 * A failed build is reported through `onError` instead of rejecting a promise
 * nobody awaits; the coalescer then keeps accepting changes so a transient
 * compile error does not silently end watch mode. The debounce timer is
 * unref'd, so a pending change alone never holds the process open — the
 * watcher owns the lifetime and `stop()` drains the final build.
 */

/** Settings for {@link createCoalescer}. */
export interface CoalescerOptions {
  /** Quiet period in milliseconds before a burst becomes a build. */
  debounceMs: number;
  /** Build the named targets; renames and deduplicates before calling. */
  build(names: readonly string[]): Promise<void>;
  /** Receives a rejected build so watch mode can report it and continue. */
  onError(error: unknown): void;
}

/** A debounced, single-flight build queue. */
export interface Coalescer {
  /** Record a changed target and restart the debounce. */
  add(name: string): void;
  /** Drain the pending debounce and in-flight build; for teardown and tests. */
  idle(): Promise<void>;
  /** Stop accepting changes, cancel pending work, and await the in-flight build. */
  stop(): Promise<void>;
}

/**
 * Create a coalescer that builds on a quiet period and runs one build at a
 * time.
 *
 * `add` only records the name and restarts the timer; the flush takes a sorted,
 * unique snapshot so a build's input is deterministic regardless of watcher
 * event order.
 */
export function createCoalescer(options: CoalescerOptions): Coalescer {
  const { debounceMs, build, onError } = options;
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  const clearTimer = (): void => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const flush = (): void => {
    if (stopped || running !== undefined || pending.size === 0) return;

    clearTimer();
    const names = [...pending].sort();
    pending.clear();

    running = (async () => {
      try {
        await build(names);
      } catch (error) {
        try {
          onError(error);
        } catch {
          // A throwing handler must not wedge the queue.
        }
      } finally {
        running = undefined;
        // Changes that landed during the build become one follow-up build.
        if (pending.size > 0 && !stopped) flush();
      }
    })();
  };

  return {
    add(name: string): void {
      if (stopped) return;

      pending.add(name);
      clearTimer();
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, debounceMs);
      // A pending debounce must not keep the process alive on its own.
      timer.unref?.();
    },

    async idle(): Promise<void> {
      for (;;) {
        if (timer !== undefined) {
          clearTimer();
          flush();
          continue;
        }
        if (running !== undefined) {
          await running;
          continue;
        }
        if (!stopped && pending.size > 0) {
          flush();
          continue;
        }
        return;
      }
    },

    async stop(): Promise<void> {
      stopped = true;
      clearTimer();
      pending.clear();
      if (running !== undefined) await running;
    },
  };
}
