/**
 * The progress reporter is the only thing `build` and `download` write to
 * stderr while they run, so these tests pin the contract of each mode: `plain`
 * is append-only milestone lines, `auto` is a single live line on a TTY and
 * silent elsewhere, `off` writes nothing, and `fail()` never leaves a live line
 * glued to the diagnostic that follows it.
 *
 * The memory stream stands in for `process.stderr`: the reporter only needs
 * `write` and `isTTY`, so no real terminal is involved.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgress, PROGRESS_MODES } from '../src/progress.js';

interface MemoryStream {
  text: string;
  isTTY?: boolean;
  write(chunk: string): boolean;
}

/** A `process.stderr` stand-in that records everything written to it. */
function memoryStream(isTTY = false): MemoryStream {
  return {
    text: '',
    isTTY,
    write(chunk: string): boolean {
      this.text += chunk;
      return true;
    },
  };
}

/** The reporter accepts the shared `NodeJS.WriteStream` type. */
function asStream(stream: MemoryStream): NodeJS.WriteStream {
  return stream as unknown as NodeJS.WriteStream;
}

afterEach(() => {
  vi.useRealTimers();
  delete process.env.NO_COLOR;
});

describe('progress modes', () => {
  it('lists every accepted mode', () => {
    expect(PROGRESS_MODES).toEqual(['auto', 'plain', 'off']);
  });

  it('plain mode writes milestone lines to stderr', () => {
    const stream = memoryStream();
    const p = createProgress('plain', asStream(stream));
    p.stage('downloading linux');
    p.update({ received: 50, total: 100 });
    p.done('installed');

    expect(stream.text).toMatch(/downloading linux/);
    // 50% of 100 B crosses 25 and 50: two lines, each with one percent.
    expect(stream.text).toBe(
      'downloading linux\n' +
        'downloading linux: 25% 50 B of 100 B\n' +
        'downloading linux: 50% 50 B of 100 B\n' +
        'installed\n',
    );
  });

  it('plain mode writes only the milestones an update crosses', () => {
    const stream = memoryStream();
    const p = createProgress('plain', asStream(stream));
    p.stage('downloading win');
    const afterStage = stream.text.length;

    p.update({ received: 10, total: 100 });
    expect(stream.text.slice(afterStage)).not.toMatch(/%/);

    p.update({ received: 30, total: 100 });
    // One line per crossing, each stating its percent exactly once: the
    // milestone label, not `25% 30 B of 100 B (30%)`.
    expect(stream.text.slice(afterStage)).toBe('downloading win: 25% 30 B of 100 B\n');

    p.update({ received: 60, total: 100 });
    expect(stream.text.slice(afterStage)).toBe(
      'downloading win: 25% 30 B of 100 B\n' +
        'downloading win: 50% 60 B of 100 B\n',
    );
    expect(stream.text).not.toContain('(60%)');
  });

  it('plain mode writes text updates verbatim', () => {
    const stream = memoryStream();
    createProgress('plain', asStream(stream)).update('unpacking linux');

    expect(stream.text).toBe('unpacking linux\n');
  });

  it('plain mode writes a traced child line verbatim', () => {
    const stream = memoryStream();
    createProgress('plain', asStream(stream)).trace?.('npm notice packed');

    expect(stream.text).toBe('npm notice packed\n');
  });

  it('off mode writes nothing', () => {
    const stream = memoryStream();
    const p = createProgress('off', asStream(stream));
    p.stage('x');
    p.update({ received: 1, total: 2 });
    p.update('half');
    p.done('done');
    p.fail();

    expect(stream.text).toBe('');
  });

  it('auto mode is silent when stderr is not a terminal', () => {
    const stream = memoryStream(false);
    const p = createProgress('auto', asStream(stream));
    p.stage('downloading linux');
    p.update({ received: 50, total: 100 });
    p.done('installed');

    expect(stream.text).toBe('');
  });
});

describe('live (auto) mode', () => {
  it('redraws one line with a carriage return and ends it on done', () => {
    const stream = memoryStream(true);
    const p = createProgress('auto', asStream(stream));

    p.stage('downloading linux');
    expect(stream.text.startsWith('\r')).toBe(true);
    expect(stream.text).toContain('downloading linux');
    expect(stream.text).not.toContain('\n');

    p.update({ received: 50, total: 100 });
    expect(stream.text).toContain('\r');
    expect(stream.text).toMatch(/50%/);
    expect(stream.text).not.toContain('\n');

    p.done('installed linux');
    expect(stream.text).toContain('installed linux');
    expect(stream.text.endsWith('\n')).toBe(true);
  });

  it('throttles byte updates to one frame per 100 ms', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const stream = memoryStream(true);
    const p = createProgress('auto', asStream(stream));
    p.stage('downloading linux');

    p.update({ received: 10, total: 100 });
    expect(stream.text).toMatch(/10%/);

    p.update({ received: 20, total: 100 });
    expect(stream.text).not.toMatch(/20%/);

    vi.advanceTimersByTime(100);
    p.update({ received: 30, total: 100 });
    expect(stream.text).toMatch(/30%/);
  });

  it('fail() terminates the live line before a diagnostic follows', () => {
    const stream = memoryStream(true);
    const p = createProgress('auto', asStream(stream));
    p.stage('downloading linux');
    p.update({ received: 1, total: 2 });

    p.fail();
    stream.write('cybermp: server.download: boom\n');

    expect(stream.text).toContain('\ncybermp: server.download: boom');
    expect(stream.text.endsWith('\n')).toBe(true);
  });

  it('fail() on an untouched reporter writes nothing', () => {
    const stream = memoryStream(true);
    createProgress('auto', asStream(stream)).fail();

    expect(stream.text).toBe('');
  });

  it('trace() ends and redraws the live line around a child diagnostic', () => {
    const stream = memoryStream(true);
    const p = createProgress('auto', asStream(stream));
    p.stage('packing hud');
    const afterStage = stream.text.length;

    p.trace?.('npm notice packed');

    expect(stream.text.slice(afterStage)).toBe('\nnpm notice packed\n\rpacking hud');
  });

  it('emits no ANSI escapes with NO_COLOR set', () => {
    process.env.NO_COLOR = '1';
    const stream = memoryStream(true);
    const p = createProgress('auto', asStream(stream));
    p.stage('downloading linux');
    p.update({ received: 50, total: 100 });
    p.done('installed');

    // eslint-disable-next-line no-control-regex
    expect(stream.text).not.toMatch(/\u001b\[/);
  });
});
