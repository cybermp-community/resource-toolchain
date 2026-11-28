import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ResolvedAddon } from '../src/addons/types.js';
import { buildRedscripts, collectRedscripts } from '../src/redscripts/build.js';

/**
 * The compiler is never the real binary here: the committed fixture script
 * (`fixtures/fake-redscript-cli.mjs`) selects its behaviour from its own file
 * name, and each test gets fresh copies in a scratch directory, made
 * executable, so no real compile ever runs and nothing is shared between
 * tests.
 */
const FIXTURE_CLI = fileURLToPath(
  new URL('./fixtures/fake-redscript-cli.mjs', import.meta.url),
);

let ROOT: string;
let WORK: string;
let BASE: string;
let FAKE_CLI: string;
let FAIL_CLI: string;
let GARBAGE_CLI: string;
let HANG_CLI: string;
let NOISY_CLI: string;

/** A fresh directory under the scratch root, removed after the suite. */
function scratch(label: string): string {
  const dir = mkdtempSync(join(ROOT, `${label}-`));
  return dir;
}

/**
 * Copy the fixture under a mode-specific name — the fixture picks its
 * behaviour (`ok`, `fail`, `hang`, `garbage`, `noisy`) from that name — and
 * make it executable.
 */
function fakeCompiler(mode: 'ok' | 'fail' | 'garbage' | 'hang' | 'noisy'): string {
  const file = join(ROOT, `fake-redscript-cli-${mode}.mjs`);
  copyFileSync(FIXTURE_CLI, file);
  chmodSync(file, 0o755);
  return file;
}

/**
 * A resolved addon whose `resource.toml` lists `patterns` (the `files` by
 * default), with every listed file written into the addon directory so
 * collection finds a real source.
 */
function addonWith(files: string[], patterns: string[] = files): ResolvedAddon {
  const dir = scratch('addon');
  const lines = patterns.map((file) => JSON.stringify(file));
  writeFileSync(join(dir, 'resource.toml'), `file = [${lines.join(', ')}]\n`);
  for (const file of files) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `// ${basename(path)}\n`);
  }
  return {
    name: basename(dir),
    dir,
    version: '0.0.0',
    source: 'local',
    requires: [],
    kind: 'source',
  };
}

beforeAll(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'cybermp-redscripts-'));
  WORK = scratch('work');
  BASE = join(ROOT, 'baseline.redscripts');
  writeFileSync(BASE, Buffer.concat([Buffer.from('REDS'), Buffer.from([0, 0, 0, 1])]));
  FAKE_CLI = fakeCompiler('ok');
  FAIL_CLI = fakeCompiler('fail');
  GARBAGE_CLI = fakeCompiler('garbage');
  HANG_CLI = fakeCompiler('hang');
  NOISY_CLI = fakeCompiler('noisy');
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

it('collects reds referenced by manifests', () => {
  const sources = collectRedscripts([addonWith(['./core.reds']), addonWith(['./ui.reds'])]);
  expect(sources.map((s) => basename(s.file)).sort()).toEqual(['core.reds', 'ui.reds']);
});

it('detects a basename collision across addons', () => {
  const first = addonWith(['./shared.reds']);
  const second = addonWith(['./shared.reds']);
  expect(() => collectRedscripts([first, second])).toThrowError(
    /redscripts\.collision.*shared\.reds/,
  );
  // The message names both addons: "the other one" is not actionable.
  let message = '';
  try {
    collectRedscripts([first, second]);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain(first.name);
  expect(message).toContain(second.name);
});

it('stages numbered files and writes a valid cache', async () => {
  const OUT = join(ROOT, 'out-valid');
  const sources = collectRedscripts([addonWith(['./core.reds']), addonWith(['./ui.reds'])]);
  await buildRedscripts({
    sources,
    baseline: BASE,
    outputDir: OUT,
    compiler: FAKE_CLI,
    workDir: WORK,
  });
  expect(readFileSync(join(OUT, 'final.redscripts')).subarray(0, 4).toString()).toBe('REDS');
  expect(readFileSync(join(OUT, 'resource.toml'), 'utf8')).toContain('"./final.redscripts"');
});

it('copies the baseline when there are no sources', async () => {
  const OUT2 = join(ROOT, 'out-empty');
  // Its own work dir: an earlier test's log must not make "writes no log" pass
  // or fail for the wrong reason.
  const EMPTY_WORK = scratch('work-empty');
  await buildRedscripts({
    sources: [],
    baseline: BASE,
    outputDir: OUT2,
    compiler: FAKE_CLI,
    workDir: EMPTY_WORK,
  });
  expect(readFileSync(join(OUT2, 'final.redscripts'))).toEqual(readFileSync(BASE));
  expect(existsSync(join(EMPTY_WORK, 'redscripts', 'compile.log'))).toBe(false);
});

it('surfaces a compiler failure with the log path', async () => {
  const OUT3 = join(ROOT, 'out-failed');
  const BAD = collectRedscripts([addonWith(['./bad.reds'])]);
  await expect(
    buildRedscripts({
      sources: BAD,
      baseline: BASE,
      outputDir: OUT3,
      compiler: FAIL_CLI,
      workDir: WORK,
    }),
  ).rejects.toThrowError(/redscripts\.compile-failed.*compile\.log/);
  const log = join(WORK, 'redscripts', 'compile.log');
  expect(existsSync(log)).toBe(true);
  expect(readFileSync(log, 'utf8')).toContain('error');
  expect(existsSync(join(OUT3, 'final.redscripts'))).toBe(false);
});

it('refuses output that is not a REDS cache', async () => {
  const OUT4 = join(ROOT, 'out-garbage');
  const sources = collectRedscripts([addonWith(['./garbage.reds'])]);
  await expect(
    buildRedscripts({
      sources,
      baseline: BASE,
      outputDir: OUT4,
      compiler: GARBAGE_CLI,
      workDir: WORK,
    }),
  ).rejects.toThrowError(/redscripts\.output/);
  expect(existsSync(join(OUT4, 'final.redscripts'))).toBe(false);
});

it('expands a glob pattern like materialization does', () => {
  const sources = collectRedscripts([
    addonWith(['scripts/a.reds', 'scripts/b.reds'], ['scripts/*.reds']),
  ]);
  expect(sources.map((s) => basename(s.file)).sort()).toEqual(['a.reds', 'b.reds']);
});

it('refuses a pattern that escapes the addon', () => {
  const addon = addonWith(['./inside.reds'], ['../outside.reds']);
  expect(() => collectRedscripts([addon])).toThrowError(/redscripts\.path-outside/);
});

it('treats names that differ only by case as a collision', () => {
  const first = addonWith(['./Shared.reds']);
  const second = addonWith(['./shared.reds']);
  let message = '';
  try {
    collectRedscripts([first, second]);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toMatch(/redscripts\.collision/);
  expect(message).toContain('Shared.reds');
  expect(message).toContain('shared.reds');
});

it('accepts a zero exit that prints "0 errors"', async () => {
  const OUT5 = join(ROOT, 'out-noisy');
  const sources = collectRedscripts([addonWith(['./noisy.reds'])]);
  await buildRedscripts({
    sources,
    baseline: BASE,
    outputDir: OUT5,
    compiler: NOISY_CLI,
    workDir: WORK,
  });
  expect(readFileSync(join(OUT5, 'final.redscripts')).subarray(0, 4).toString()).toBe('REDS');
});

it('kills a hung compiler and logs before rejecting', async () => {
  const OUT6 = join(ROOT, 'out-hung');
  const HANG_WORK = scratch('work-hang');
  const sources = collectRedscripts([addonWith(['./slow.reds'])]);
  await expect(
    buildRedscripts({
      sources,
      baseline: BASE,
      outputDir: OUT6,
      compiler: HANG_CLI,
      workDir: HANG_WORK,
      timeoutMs: 500,
    }),
  ).rejects.toThrowError(/redscripts\.compile-failed.*compile\.log/);

  const log = join(HANG_WORK, 'redscripts', 'compile.log');
  expect(existsSync(log)).toBe(true);
  expect(readFileSync(log, 'utf8')).toContain('compiling the staged sources');
  expect(existsSync(join(OUT6, 'final.redscripts'))).toBe(false);
});
