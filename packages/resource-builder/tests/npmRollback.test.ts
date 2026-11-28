/**
 * The npm rollback path: when an installed package is not a valid addon, the
 * dependency state recorded before the add must be restored with the package
 * manager's own flags.
 *
 * Bun rejects npm's `-D`, so the rollback is driven against fake `bun` and
 * `npm` binaries on `PATH` and the recorded argument list is the assertion.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { addNpmAddon, type PackageManager } from '../src/addons/sources/npm.js';
import type { BuilderError } from '../src/errors.js';

const INITIAL_PATH = process.env.PATH;

let TEMP: string;
let FAKE_PM_LOG: string;

beforeAll(async () => {
  TEMP = mkdtempSync(join(tmpdir(), 'cybermp-npm-rollback-'));
  FAKE_PM_LOG = join(TEMP, 'pm.log');
  writeFileSync(FAKE_PM_LOG, '');

  const bin = join(TEMP, 'bin');
  await mkdir(bin, { recursive: true });
  for (const pm of ['bun', 'npm'] as const) {
    await writeFile(join(bin, `${pm}.cjs`), fakePackageManager(pm));
    await writeFile(join(bin, pm), `#!/bin/sh\nexec node "$(dirname "$0")/${pm}.cjs" "$@"\n`);
    chmodSync(join(bin, pm), 0o755);
  }

  process.env.PATH = `${bin}:${INITIAL_PATH ?? ''}`;
  process.env.FAKE_PM_LOG = FAKE_PM_LOG;
});

afterAll(() => {
  process.env.PATH = INITIAL_PATH;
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
  expect(calls()).toContain(`bun\t${realpathSync(root)}\tadd --dev @acme/hud@^1.0.0`);
  expect(calls().some((call) => call.includes('\tadd -D '))).toBe(false);
});

it('keeps -D for npm', async () => {
  const { root, error } = await exercise('npm');

  expect(error).toMatchObject({ code: 'package.missing-marker' });
  expect(calls()).toContain(`npm\t${realpathSync(root)}\tadd -D @acme/hud@^1.0.0`);
});

/**
 * A package-manager stand-in: records every call, and on a plain `add` writes
 * an invalid addon into `node_modules` (a manifest with no `cybermp` marker).
 * A dev-flagged add is the rollback and is only recorded.
 */
function fakePackageManager(name: string): string {
  return `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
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
