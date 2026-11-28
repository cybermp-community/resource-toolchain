/**
 * The npm rollback path: when an installed package is not a valid addon, the
 * dependency state recorded before the add must be restored with the package
 * manager's own flags.
 *
 * Bun rejects npm's `-D`, so the rollback is driven against fake `bun` and
 * `npm` binaries on `PATH` and the recorded argument list is the assertion.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { addNpmAddon, type PackageManager } from '../src/addons/sources/npm.js';
import type { BuilderError } from '../src/errors.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';

let TEMP: string;
let FAKE_PM_LOG: string;
/** Puts `PATH` back the way it was; from `prependToPath`. */
let restorePath: () => void;

beforeAll(() => {
  TEMP = mkdtempSync(join(tmpdir(), 'cybermp-npm-rollback-'));
  FAKE_PM_LOG = join(TEMP, 'pm.log');
  writeFileSync(FAKE_PM_LOG, '');

  const bin = join(TEMP, 'bin');
  for (const pm of ['bun', 'npm'] as const) {
    writeFakeBinary(bin, pm, fakePackageManager(pm));
  }

  restorePath = prependToPath(bin);
  process.env.FAKE_PM_LOG = FAKE_PM_LOG;
});

afterAll(() => {
  restorePath();
  delete process.env.FAKE_PM_LOG;
  rmSync(TEMP, { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(FAKE_PM_LOG, '');
});

/** Every fake-package-manager invocation so far: `<pm>\t<cwd>\t<args>`. */
function calls(): string[] {
  return readFileSync(FAKE_PM_LOG, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
}

/**
 * Invocations as `{ pm, cwd, args }` with the working directory resolved.
 *
 * The fake records its own `process.cwd()`, which on Windows can be the short
 * (`RUNNER~1`) form of the same directory while the test holds the long one, and
 * drive-letter case differs too. Resolving both sides and folding case on
 * Windows compares directories instead of spellings.
 */
function invocations(): { pm: string; cwd: string; args: string }[] {
  const parsed: { pm: string; cwd: string; args: string }[] = [];
  for (const line of calls()) {
    const [pm = '', cwd = '', ...rest] = line.split('\t');
    if (pm === '' || cwd === '') continue;
    let resolved = cwd;
    try {
      resolved = realpathSync(cwd);
    } catch {
      // A caller that recorded a directory it has already deleted still names
      // the call; keep the raw spelling instead of failing the whole test.
    }
    parsed.push({ pm, cwd: resolved, args: rest.join('\t') });
  }
  return parsed;
}

/** True when `actual` and `expected` name the same directory on this platform. */
function sameDirectory(actual: string, expected: string): boolean {
  const left = realpathSync(actual);
  const right = realpathSync(expected);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Add `@acme/hud@^2.0.0` with `pm` on a project already declaring the package
 * in `devDependencies`. The fake installs a package with no `cybermp` marker,
 * so validation fails and the rollback runs.
 */
async function exercise(pm: PackageManager): Promise<{ root: string; error: BuilderError }> {
  const root = join(TEMP, `${pm}-project`);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: `${pm}-project`,
        private: true,
        devDependencies: { '@acme/hud': '^1.0.0' },
      },
      null,
      2,
    )}\n`,
  );

  const error = (await addNpmAddon(
    root,
    { kind: 'npm', name: '@acme/hud', range: '^2.0.0' },
    { pm },
  ).catch((caught: unknown) => caught)) as BuilderError;
  return { root, error };
}

it('restores a bun dev dependency with --dev, not npm -D', async () => {
  const { root, error } = await exercise('bun');

  expect(error).toMatchObject({ code: 'package.missing-marker' });
  const restore = restoreCall('bun');
  if (restore === undefined) console.log('BUN CALLS', JSON.stringify(calls()));
  expect(restore).toBeDefined();
  expect(restore?.args).toContain('--dev');
  expect(calls().some((call) => call.includes('\tadd -D '))).toBe(false);
  expect(sameDirectory(restore?.cwd ?? '', root)).toBe(true);
});

it('keeps -D for npm', async () => {
  const { root, error } = await exercise('npm');

  expect(error).toMatchObject({ code: 'package.missing-marker' });
  const restore = restoreCall('npm');
  if (restore === undefined) console.log('NPM CALLS', JSON.stringify(calls()));
  expect(restore).toBeDefined();
  expect(restore?.args).toContain('-D');
  expect(sameDirectory(restore?.cwd ?? '', root)).toBe(true);
});

/**
 * The rollback invocation for `pm`: the last call that mentions the package.
 *
 * Matched on the package spec rather than on the whole argument string, so the
 * assertion does not depend on how a shell joins quoting on Windows.
 */
function restoreCall(pm: string): { pm: string; cwd: string; args: string } | undefined {
  return invocations()
    .filter((call) => call.pm === pm && call.args.includes('@acme/hud@^1.0.0'))
    .at(-1);
}

/**
 * A package-manager stand-in: records every call, and on a plain `add` writes
 * an invalid addon into `node_modules` (a manifest with no `cybermp` marker).
 * A dev-flagged add is the rollback and is only recorded.
 */
function fakePackageManager(name: string): string {
  return `const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PM_LOG, '${name}\\t' + process.cwd() + '\\t' + args.join(' ') + '\\n');

if (args[0] !== 'add' || args.includes('-D') || args.includes('--dev') || args.includes('-d')) {
  process.exit(0);
}

const spec = args[1] || '';
const at = spec.lastIndexOf('@');
const pkg = at > 0 ? spec.slice(0, at) : spec;
const dir = join(process.cwd(), 'node_modules', ...pkg.split('/'));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkg, version: '2.0.0' }));
writeFileSync(join(dir, 'resource.toml'), 'author = "fixtures"\\n');
process.exit(0);
`;
}
