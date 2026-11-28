/**
 * The `cybermp-addon` CLI is a process contract, so these tests spawn it: what
 * matters is the exit code, which stream each line lands on, and the shape of
 * every line — not the internal functions. `dist/cli.js` is the published bin,
 * so the suite runs against what `npm i -g` would actually execute; build the
 * package before running it (`pnpm --dir packages/addon build`).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureResourceSchema, resourceManifestSchema } from '../src/schema.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const SCHEMA_FILE = fileURLToPath(new URL('../schema/resource-manifest.json', import.meta.url));

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));
const OK_DIR = join(FIXTURES, 'addon-ok');
const BROKEN_DIR = join(FIXTURES, 'addon-broken');
const EMPTY_DIR = join(FIXTURES, 'addon-empty');
const UNPACKED_DIR = join(FIXTURES, 'addon-unpacked');

/** Run the CLI with `args`; `cwd` lets a test rely on the directory default. */
function run(args: string[], cwd?: string) {
  return spawnSync('node', [CLI, ...args], { encoding: 'utf8', cwd });
}

describe('cybermp-addon check', () => {
  it('exits 1 and prints codes when the addon is broken', () => {
    const r = spawnSync('node', [CLI, 'check', BROKEN_DIR], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('path.missing');
  });
  it('exits 0 for a clean addon', () => {
    expect(spawnSync('node', [CLI, 'check', OK_DIR]).status).toBe(0);
  });
  it('prints the schema path', () => {
    const r = spawnSync('node', [CLI, 'schema'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('schema');
  });
});

describe('cybermp-addon check contract', () => {
  it('prints every issue as `<level> <code> <path>: <message>` on stderr', () => {
    const r = run(['check', BROKEN_DIR]);
    const lines = r.stderr.trimEnd().split('\n');
    expect(lines).toContainEqual(expect.stringMatching(/^error path\.missing \.\/nope\.js: \S/));
  });

  it('keeps stderr to issue lines and puts the summary on stdout', () => {
    const r = run(['check', BROKEN_DIR]);
    expect(r.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(r.stdout).toContain('1 error');
    expect(r.stdout).toContain('0 warnings');
  });

  it('prints a warning and exits 0 when the addon is only empty', () => {
    const r = run(['check', EMPTY_DIR]);
    expect(r.status).toBe(0);
    expect(r.stderr.trimEnd().split('\n')).toContainEqual(
      expect.stringMatching(/^warning addon\.empty \.: \S/),
    );
    expect(r.stdout).toContain('0 errors');
    expect(r.stdout).toContain('1 warning');
  });

  it('defaults the directory to the current working directory', () => {
    const r = run(['check'], OK_DIR);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('0 errors');
  });

  it('compares against the npm tarball only with --pack', () => {
    expect(run(['check', UNPACKED_DIR]).status).toBe(0);
    const r = run(['check', UNPACKED_DIR, '--pack']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('pack.missing-file');
  });

  it('is an executable bin: the built file starts with a node shebang', () => {
    expect(readFileSync(CLI, 'utf8').split('\n')[0]).toBe('#!/usr/bin/env node');
  });
});

describe('cybermp-addon usage errors', () => {
  it('exits 2 and prints usage when no command is given', () => {
    const r = run([]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Usage:');
    expect(r.stdout).toBe('');
  });

  it('exits 2 on an unknown command', () => {
    const r = run(['publish']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('publish');
  });

  it('exits 2 on an unknown option', () => {
    const r = run(['check', OK_DIR, '--wat']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--wat');
  });

  it('exits 2 on a surplus positional', () => {
    expect(run(['check', OK_DIR, OK_DIR]).status).toBe(2);
    expect(run(['schema', OK_DIR]).status).toBe(2);
  });

  it('prints help and exits 0 for --help', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage:');
    expect(r.stdout).toContain('check [dir]');
  });
});

describe('cybermp-addon schema', () => {
  it('prints the absolute path of the resource manifest schema that exists', () => {
    const r = run(['schema']);
    const printed = r.stdout.trim();
    expect(printed).toBe(SCHEMA_FILE);
    expect(() => readFileSync(printed, 'utf8')).not.toThrow();
  });

  it('models the official resource.toml shape', () => {
    const schema = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8')) as Record<string, unknown>;
    expect(schema['type']).toBe('object');
    expect(schema['additionalProperties']).toBe(true);
    // Unknown keys are allowed on purpose; only the legacy `files` alias is
    // refused, and the schema says so where a reader will look.
    expect(schema['$comment']).toContain('manifest.legacy-files');
    expect(schema['$id']).toBe('https://schemas.cybermp-community.dev/addon/resource-manifest.json');
    const properties = schema['properties'] as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual([
      'client_script',
      'server_script',
      'shared_script',
      'cef_url',
      'file',
      'use_game_natives',
      'hotreload',
      'author',
      'version',
    ]);
    expect(properties['files']).toBeUndefined();

    // `*_script` and `file` accept a string or an array of strings.
    const defs = schema['$defs'] as Record<string, Record<string, unknown>>;
    for (const key of ['client_script', 'server_script', 'shared_script', 'file']) {
      const ref = (properties[key] as Record<string, string>)['$ref'];
      expect(ref).toBe('#/$defs/stringOrStringArray');
    }
    const alternatives = defs['stringOrStringArray']?.['oneOf'] as Record<string, unknown>[];
    expect(alternatives.map((entry) => entry['type'])).toEqual(['string', 'array']);
  });

  it('keeps the committed schema identical to the schema the CLI can write', () => {
    expect(JSON.parse(readFileSync(SCHEMA_FILE, 'utf8'))).toEqual(resourceManifestSchema);
  });
});

describe('ensureResourceSchema', () => {
  const scratch = join(tmpdir(), `cybermp-addon-schema-${process.pid}`);

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('creates the schema, and its parent directory, when the file is missing', async () => {
    const target = join(scratch, 'nested', 'resource-manifest.json');
    await expect(ensureResourceSchema(target)).resolves.toBe(target);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(resourceManifestSchema);
  });

  it('reuses an existing schema instead of overwriting it', async () => {
    mkdirSync(scratch, { recursive: true });
    const target = join(scratch, 'resource-manifest.json');
    writeFileSync(target, '{"reused":true}\n');
    await expect(ensureResourceSchema(target)).resolves.toBe(target);
    expect(readFileSync(target, 'utf8')).toBe('{"reused":true}\n');
  });
});
