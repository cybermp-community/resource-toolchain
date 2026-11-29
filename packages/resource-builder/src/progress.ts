/**
 * Progress reporting for the long-running commands, on stderr.
 *
 * Three modes:
 *
 * - `auto` — a single live line on a terminal, redrawn with a carriage return
 *   and throttled so a fast download does not flood the stream. On a pipe it
 *   writes nothing, so CI logs stay clean.
 * - `plain` — append-only milestone lines: the stage start, the 25/50/75
 *   percent crossings of a download, and the completion line. No carriage
 *   returns, so a captured log reads in order.
 * - `off` — nothing at all.
 *
 * The reporter never touches stdout: the CLI's one-line summaries are the
 * stdout contract, and progress is diagnostics that belong on stderr.
 *
 * `fail()` terminates an open live line with a newline before the caller prints
 * the error, so a diagnostic can never be glued to a half-drawn frame.
 *
 * No ANSI escapes are emitted — the live line is cleared with padding spaces
 * rather than `\x1b[K` — so `NO_COLOR` is honoured by construction.
 */

/** How progress is rendered. `auto` picks live only on a terminal. */
export type ProgressMode = 'auto' | 'plain' | 'off';

/** Every accepted mode, for `--progress` validation and error messages. */
export const PROGRESS_MODES: readonly ProgressMode[] = ['auto', 'plain', 'off'];

/** True when `value` is one of {@link PROGRESS_MODES}. */
export function isProgressMode(value: string): value is ProgressMode {
  return (PROGRESS_MODES as readonly string[]).includes(value);
}

/** Bytes transferred so far, and the declared total when the host sent one. */
export interface ProgressBytes {
  received: number;
  /** `content-length`, when the response declared it. */
  total?: number;
}

/** What {@link ProgressReporter.update} accepts: free text or byte counts. */
export type ProgressUpdate = string | ProgressBytes;

/** The reporter a command can be given to describe its work. */
export interface ProgressReporter {
  /** Begin a named stage, replacing any live line. */
  stage(text: string): void;
  /** Update the current stage with text or the bytes received so far. */
  update(value: ProgressUpdate): void;
  /** Finish the current stage with a completion line. */
  done(text: string): void;
  /** Abandon the current stage: end the live line, write no completion. */
  fail(): void;
  /**
   * Write one diagnostic line without disturbing the live line: it ends the
   * current frame, writes the line at column zero, then redraws the frame.
   * The optional hook is absent when progress is off; callers can write
   * explicitly requested diagnostics directly to stderr in that case.
   */
  trace?(text: string): void;
}

/** Minimum gap between two live byte updates. */
const LIVE_INTERVAL_MS = 100;

/** Percent crossings `plain` mode reports; `done` is the 100% line. */
const MILESTONES: readonly number[] = [25, 50, 75];

/**
 * A reporter for `mode`, writing to `stream` (stderr by default).
 *
 * `auto` is live only when `stream.isTTY` is true; otherwise it is silent, not
 * `plain`, so redirecting stderr to a file produces no progress noise.
 */
export function createProgress(
  mode: ProgressMode,
  stream: NodeJS.WriteStream = process.stderr,
): ProgressReporter {
  if (mode === 'off') return SILENT;
  if (mode === 'plain') return plainReporter(stream);
  if (mode === 'auto' && stream.isTTY === true) return liveReporter(stream);
  return SILENT;
}

/** The writer surface the reporters use; `WriteStream.write` is enough. */
interface ProgressStream {
  write(chunk: string): unknown;
  readonly isTTY?: boolean;
}

/** The `off` / non-TTY `auto` reporter: every method is a no-op. */
const SILENT: ProgressReporter = {
  stage() {},
  update() {},
  done() {},
  fail() {},
};

/** Append-only milestone lines, for logs and CI. */
function plainReporter(stream: ProgressStream): ProgressReporter {
  let label = '';
  let milestone = 0;

  const line = (text: string): void => {
    stream.write(`${text}\n`);
  };

  return {
    stage(text) {
      label = text;
      milestone = 0;
      line(text);
    },
    update(value) {
      if (typeof value === 'string') {
        line(value);
        return;
      }
      const percent = percentOf(value);
      if (percent === undefined) return;

      // Report every crossing an update skips over: a jump from 10% to 60%
      // crossed both 25 and 50, and a captured log should show both. The
      // milestone percent is the line's only percent: repeating the current
      // one inside the byte text read as `25% 50 B of 100 B (50%)`.
      while (milestone < MILESTONES.length && percent >= (MILESTONES[milestone] ?? 100)) {
        const crossed = MILESTONES[milestone] ?? 100;
        milestone += 1;
        line(`${withLabel(label)}${crossed}% ${transferredText(value)}`);
      }
    },
    done(text) {
      label = '';
      milestone = 0;
      line(text);
    },
    fail() {
      label = '';
      milestone = 0;
    },
    trace(text) {
      line(text);
    },
  };
}

/** One live, throttled line that is redrawn in place on a terminal. */
function liveReporter(stream: ProgressStream): ProgressReporter {
  let label = '';
  let open = false;
  let width = 0;
  let current = '';
  let lastUpdateAt = Number.NEGATIVE_INFINITY;

  /** Redraw the line, padding over any longer frame it replaces. */
  const draw = (text: string): void => {
    const padded = text.length >= width ? text : text + ' '.repeat(width - text.length);
    width = text.length;
    current = text;
    open = true;
    stream.write(`\r${padded}`);
  };

  /** Redraw at most once per {@link LIVE_INTERVAL_MS}; the first frame always shows. */
  const drawThrottled = (text: string): void => {
    const now = Date.now();
    if (now - lastUpdateAt < LIVE_INTERVAL_MS) return;
    lastUpdateAt = now;
    draw(text);
  };

  return {
    stage(text) {
      label = text;
      open = true;
      // A new stage starts a new frame budget, so its first byte update lands.
      lastUpdateAt = Number.NEGATIVE_INFINITY;
      draw(text);
    },
    update(value) {
      if (typeof value === 'string') {
        drawThrottled(value);
        return;
      }
      const text = bytesText(value);
      if (text === '') return;
      drawThrottled(`${withLabel(label)}${text}`);
    },
    done(text) {
      draw(text);
      stream.write('\n');
      label = '';
      open = false;
      width = 0;
      current = '';
    },
    fail() {
      // Only a line that is actually open needs terminating; an untouched
      // reporter must not leave a blank line in front of the error.
      if (open) stream.write('\n');
      label = '';
      open = false;
      width = 0;
      current = '';
    },
    trace(text) {
      // A live frame shares the stream with the diagnostic: finish the frame,
      // write the line on its own, then restore the frame underneath it.
      const restore = open ? current : undefined;
      if (open) stream.write('\n');
      stream.write(`${text}\n`);
      open = false;
      width = 0;
      if (restore !== undefined) draw(restore);
    },
  };
}

/** Whole percent of `value`, or `undefined` when there is no usable total. */
function percentOf(value: ProgressBytes): number | undefined {
  const { received, total } = value;
  if (!Number.isFinite(received) || total === undefined || !Number.isFinite(total)) {
    return undefined;
  }
  if (total <= 0) return undefined;
  return Math.max(0, Math.min(100, Math.floor((received / total) * 100)));
}

/** `12.0 MiB of 40.0 MiB (30%)`, or just the received bytes without a total. */
function bytesText(value: ProgressBytes): string {
  const received = formatBytes(value.received);
  const percent = percentOf(value);
  if (percent === undefined || value.total === undefined) return received;
  return `${received} of ${formatBytes(value.total)} (${percent}%)`;
}

/**
 * `50 B of 100 B`: the byte text without its percent, for a milestone line
 * whose own label already states one.
 */
function transferredText(value: ProgressBytes): string {
  const received = formatBytes(value.received);
  if (value.total === undefined) return received;
  return `${received} of ${formatBytes(value.total)}`;
}

/** `label` as a stage prefix; empty when no stage has started. */
function withLabel(label: string): string {
  return label === '' ? '' : `${label}: `;
}

/** Human-readable byte count; whole bytes under 1 KiB. */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  return `${value.toFixed(1)} ${units[unit] ?? 'TiB'}`;
}
