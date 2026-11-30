/**
 * `cybermp pack` — one source addon assembled into a publishable prebuilt
 * package directory.
 *
 * The tests build a throwaway project on disk (a local `hud` source addon with
 * client/server entries, a `.reds` source and a data asset, plus a prebuilt
 * addon) and assert on what the pack actually left behind: the distribution
 * `package.json`, the file list, the validator's verdict, and that the project
 * tree itself — `resources/`, `server.toml`, the lock file, the build record —
 * was never touched.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateAddon } from '@cybermp-community/addon';
import { list } from 'tar';
import { packAddon, type PackReport } from '../src/commands/pack.js';
import { createProgress } from '../src/progress.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';

vi.mock('node:fs/promises', { spy: true });

/** The scratch project every test packs from. */
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-pack-')));
  writeProject(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('packs a source addon into a valid prebuilt package', async () => {
  const report = await packAddon(root, 'hud');
  const pkg = readPackage(report.dir);

  expect(report.publication).toBe('staged');
  expect(report.dir).toBe(join(root, '.cybermp', 'pack', 'hud'));
  expect(pkg['private']).toBeUndefined();
  expect(pkg['cybermp']).toEqual({ resource: 'hud', build: false });
  expect(pkg['files']).toEqual(expect.arrayContaining(['resource.toml', 'client.js']));
  expect(pkg['type']).toBe('module');
  expect(pkg['scripts']).toBeUndefined();
  expect(pkg['dependencies']).toBeUndefined();
  expect(pkg['name']).toBe('@acme/cybermp-hud');
  expect(pkg['version']).toBe('1.1.0');
  expect(pkg['description']).toBe('Heads-up display for the pack tests.');

  // Only the published output remains beside the staging directory's old path.
  expect(readdirSync(dirname(report.dir))).toEqual(['hud']);

  const validation = await validateAddon(report.dir, { kind: 'prebuilt' });
  expect(validation.issues).toEqual([]);
  expect(validation.ok).toBe(true);
});

it('packs the addon README, LICENSE, types and license field for the registry page', async () => {
  const report = await packAddon(root, 'docs');
  const pkg = readPackage(report.dir);

  expect(report.files).toEqual(
    expect.arrayContaining([
      'README.md',
      'README.ru.md',
      'README.de.md',
      'LICENSE',
      'types/index.d.ts',
      'types/generated/protocol.d.ts',
    ]),
  );
  expect(report.files).not.toContain('README.txt');
  expect(pkg['license']).toBe('MIT');
  expect(pkg['types']).toBe('./types/index.d.ts');
  expect(pkg['exports']).toEqual({
    '.': { types: './types/index.d.ts' },
    './package.json': './package.json',
  });
  expect(readFileSync(join(report.dir, 'README.md'), 'utf8')).toContain('Docs addon');
  expect(readFileSync(join(report.dir, 'LICENSE'), 'utf8')).toContain('MIT');
});

it('copies the repository so npm can match the provenance bundle', async () => {
  const pkg = readPackage((await packAddon(root, 'docs')).dir);
  expect(pkg['repository']).toEqual({
    type: 'git',
    url: 'git+https://github.com/acme/docs.git',
  });
});

it('omits the repository when the addon package has none', async () => {
  const pkg = readPackage((await packAddon(root, 'hud')).dir);
  expect('repository' in pkg).toBe(false);
});

it('omits the types fields when the addon ships no types', async () => {
  const pkg = readPackage((await packAddon(root, 'hud')).dir);
  expect(pkg['types']).toBeUndefined();
  expect(pkg['exports']).toBeUndefined();
});

it('refuses a types directory without the index entry', async () => {
  await expect(packAddon(root, 'types-no-entry')).rejects.toMatchObject({
    code: 'pack.types-entry',
  });
});

it('ships redscript sources and data assets', async () => {
  const report = await packAddon(root, 'hud');
  const pkg = readPackage(report.dir);

  expect(report.files).toEqual(
    expect.arrayContaining(['scripts/hud.reds', 'data/table.json', 'server.js']),
  );
  expect(pkg['files']).toEqual(expect.arrayContaining(['scripts/hud.reds', 'data/table.json']));
  expect(existsSync(join(report.dir, 'scripts/hud.reds'))).toBe(true);
  expect(existsSync(join(report.dir, 'data/table.json'))).toBe(true);
  // The file list is the produced tree, not the source tree: no realm sources,
  // no package marker of the source addon, no build leftovers.
  expect(report.files).not.toContain('client/src/index.ts');
  expect(report.files).not.toContain('package.json');
  expect(report.files).toEqual(readPackage(report.dir)['files']);
});

it('omits the description when the addon package has none', async () => {
  const pkgFile = join(root, 'addons', 'hud', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as Record<string, unknown>;
  delete pkg['description'];
  writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);

  const report = await packAddon(root, 'hud');
  expect('description' in readPackage(report.dir)).toBe(false);
});

it('refuses a prebuilt addon', async () => {
  await expect(packAddon(root, 'installed')).rejects.toMatchObject({ code: 'pack.not-source' });
});

it('refuses an addon name that matches nothing', async () => {
  await expect(packAddon(root, 'ghost')).rejects.toMatchObject({ code: 'pack.unknown-addon' });
});

it('writes nothing outside the pack directory and leaves the project alone', async () => {
  const serverToml = readFileSync(join(root, 'server.toml'), 'utf8');

  await packAddon(root, 'hud');

  expect(readFileSync(join(root, 'server.toml'), 'utf8')).toBe(serverToml);
  expect(existsSync(join(root, 'resources'))).toBe(false);
  expect(existsSync(join(root, 'cybermp.lock.json'))).toBe(false);
  expect(existsSync(join(root, '.cybermp', 'built.json'))).toBe(false);
  expect(existsSync(join(root, '.cybermp', '.addons.json'))).toBe(false);
});

it('prints the package without writing with --dry-run', async () => {
  const report = await packAddon(root, 'hud', { dryRun: true });

  expect(report.publication).toBe('staged');
  expect(report.dir).toBe(join(root, '.cybermp', 'pack', 'hud'));
  expect(existsSync(report.dir)).toBe(false);
  expect(readdirSync(dirname(report.dir))).toEqual([]);
  expect(existsSync(join(root, 'resources'))).toBe(false);
  expect(report.files).toEqual(expect.arrayContaining(['resource.toml', 'client.js']));
  expect(report.packageJson['files']).toEqual(report.files);
  expect(report.packageJson['cybermp']).toEqual({ resource: 'hud', build: false });
});

it('moves the package to --out instead of the work directory', async () => {
  const out = join(root, 'dist', 'hud-package');
  const report = await packAddon(root, 'hud', { out });

  expect(report.dir).toBe(out);
  expect(existsSync(join(out, 'resource.toml'))).toBe(true);
  expect(existsSync(join(root, '.cybermp', 'pack', 'hud'))).toBe(false);
  expect(report.files).toContain('client.js');
});

it('refuses to replace a marked package that gained an unknown file, keeping it', async () => {
  const first = await packAddon(root, 'hud');
  const client = readFileSync(join(first.dir, 'client.js'), 'utf8');
  writeFileSync(join(first.dir, 'stale.txt'), 'from an older pack\n');

  await expect(packAddon(root, 'hud')).rejects.toMatchObject({
    code: 'pack.ownership',
    message: expect.stringContaining('stale.txt'),
  });

  expect(readFileSync(join(first.dir, 'stale.txt'), 'utf8')).toBe('from an older pack\n');
  expect(readFileSync(join(first.dir, 'client.js'), 'utf8')).toBe(client);
});

it.each(['__proto__', 'toString'])('preserves added files named %s', async (name) => {
  const first = await packAddon(root, 'hud');
  const extra = join(first.dir, name);
  writeFileSync(extra, 'hand written\n');

  await expect(packAddon(root, 'hud')).rejects.toMatchObject({ code: 'pack.ownership' });
  expect(readFileSync(extra, 'utf8')).toBe('hand written\n');
});

it('refuses to replace a marked package with a modified file, keeping the edit', async () => {
  const first = await packAddon(root, 'hud');
  const table = join(first.dir, 'data', 'table.json');
  writeFileSync(table, '{"rows":[1]}\n');

  await expect(packAddon(root, 'hud')).rejects.toMatchObject({
    code: 'pack.ownership',
    message: expect.stringContaining('modified data/table.json'),
  });

  expect(readFileSync(table, 'utf8')).toBe('{"rows":[1]}\n');
});

it('refuses to replace a marked package with a missing file', async () => {
  const first = await packAddon(root, 'hud');
  const table = join(first.dir, 'data', 'table.json');
  const packageJson = readFileSync(join(first.dir, 'package.json'), 'utf8');
  rmSync(table);

  await expect(packAddon(root, 'hud')).rejects.toMatchObject({
    code: 'pack.ownership',
    message: expect.stringContaining('missing data/table.json'),
  });

  expect(existsSync(table)).toBe(false);
  expect(readFileSync(join(first.dir, 'package.json'), 'utf8')).toBe(packageJson);
});

it('refuses a copied marker whose directory does not match its inventory', async () => {
  const other = join(root, 'dist', 'other-package');
  await packAddon(root, 'other', { out: other });

  const out = join(root, 'dist', 'looks-owned');
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, '.cybermp-pack.json'),
    readFileSync(join(other, '.cybermp-pack.json'), 'utf8'),
  );
  writeFileSync(join(out, 'package.json'), '{"name":"@acme/cybermp-other"}\n');
  writeFileSync(join(out, 'keep.txt'), 'hand written\n');

  await expect(packAddon(root, 'other', { out })).rejects.toMatchObject({
    code: 'pack.ownership',
    message: expect.stringContaining('copied from'),
  });

  expect(readFileSync(join(out, 'keep.txt'), 'utf8')).toBe('hand written\n');
});

it('refuses an exact copy of pack output at another destination', async () => {
  const first = await packAddon(root, 'hud');
  const copy = join(root, 'dist', 'copied-output');
  cpSync(first.dir, copy, { recursive: true });

  await expect(packAddon(root, 'hud', { out: copy })).rejects.toMatchObject({
    code: 'pack.ownership',
    message: expect.stringContaining('copied from'),
  });

  expect(readFileSync(join(copy, 'client.js'), 'utf8')).toBe(
    readFileSync(join(first.dir, 'client.js'), 'utf8'),
  );
});

it('refuses a legacy marker without an inventory and says how to proceed', async () => {
  const first = await packAddon(root, 'hud');
  const client = readFileSync(join(first.dir, 'client.js'), 'utf8');
  writeFileSync(
    join(first.dir, '.cybermp-pack.json'),
    `${JSON.stringify({ format: 1, addon: 'hud', version: '1.1.0' })}\n`,
  );

  await expect(packAddon(root, 'hud')).rejects.toMatchObject({
    code: 'pack.legacy-output',
    message: expect.stringMatching(/format 1[\s\S]*remove[\s\S]*--out/),
  });

  expect(readFileSync(join(first.dir, 'client.js'), 'utf8')).toBe(client);
});

it('leaves an ownership marker with a sha256 inventory of every generated file', async () => {
  const report = await packAddon(root, 'hud');
  const marker = readMarker(report.dir);

  expect(marker['format']).toBe(3);
  expect(marker['addon']).toBe('hud');
  expect(marker['version']).toBe('1.1.0');
  expect(marker['out']).toBe(realpathSync(report.dir));
  // `package.json` ships but is not in `report.files`; the marker is pack state.
  expect(Object.keys(marker['files'] as Record<string, string>).sort()).toEqual(
    [...report.files, 'package.json'].sort(),
  );
  for (const [path, hash] of Object.entries(marker['files'] as Record<string, string>)) {
    expect(hash).toBe(sha256(join(report.dir, ...path.split('/'))));
  }
  expect(marker['files']).not.toHaveProperty('.cybermp-pack.json');
  expect(report.files).not.toContain('.cybermp-pack.json');
  expect(readPackage(report.dir)['files']).not.toContain('.cybermp-pack.json');
});

it('fails before keeping output when a referenced file is missing', async () => {
  await expect(packAddon(root, 'broken')).rejects.toMatchObject({ code: 'pack.missing' });

  expect(existsSync(join(root, '.cybermp', 'pack', 'broken'))).toBe(false);
  expect(readdirSync(join(root, '.cybermp', 'pack'))).toEqual([]);
});

it('rejects a missing literal file instead of silently shipping it', async () => {
  await expect(packAddon(root, 'missing-literal')).rejects.toMatchObject({
    code: 'pack.missing',
  });
  expect(existsSync(join(root, '.cybermp', 'pack', 'missing-literal'))).toBe(false);
});

it('rejects a glob with no file matches instead of silently shipping it', async () => {
  await expect(packAddon(root, 'missing-glob')).rejects.toMatchObject({
    code: 'pack.empty-pattern',
  });
  expect(existsSync(join(root, '.cybermp', 'pack', 'missing-glob'))).toBe(false);
});

it('packs the built browser output for a browser glob', async () => {
  const report = await packAddon(root, 'web');

  expect(report.files).toContain('browser/index.html');
  expect(report.packageJson['files']).toContain('browser/index.html');
  expect(existsSync(join(report.dir, 'browser', 'index.html'))).toBe(true);
  const validation = await validateAddon(report.dir, { kind: 'prebuilt' });
  expect(validation.issues).toEqual([]);
});

it('rejects a browser glob when the build produced no browser output', async () => {
  await expect(packAddon(root, 'web-missing')).rejects.toMatchObject({
    code: 'pack.empty-pattern',
  });
});

it('refuses a manifest that names package metadata as content', async () => {
  await expect(packAddon(root, 'reserved-package')).rejects.toMatchObject({
    code: 'pack.reserved-path',
  });
  await expect(packAddon(root, 'reserved-marker')).rejects.toMatchObject({
    code: 'pack.reserved-path',
  });
});

it('refuses to replace an unrelated directory that is not pack output', async () => {
  const out = join(root, 'dist', 'unrelated');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'package.json'), '{"name":"unrelated"}\n');
  writeFileSync(join(out, 'keep.txt'), 'keep me\n');

  await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({
    code: 'pack.out-exists',
  });

  expect(readFileSync(join(out, 'keep.txt'), 'utf8')).toBe('keep me\n');
  expect(existsSync(join(out, 'client.js'))).toBe(false);
});

it('refuses an unrelated addon directory and leaves it untouched', async () => {
  const out = join(root, 'addons', 'other');

  await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({
    code: 'pack.out-exists',
  });

  expect(readFileSync(join(out, 'keep.txt'), 'utf8')).toBe('keep me\n');
  expect(existsSync(join(out, 'client.js'))).toBe(false);
});

it('refuses the project root, the source addon, its realms and its parents', async () => {
  const targets = [
    root,
    join(root, 'addons'),
    join(root, 'addons', 'hud'),
    join(root, 'addons', 'hud', 'client'),
    join(root, 'addons', 'hud', 'server'),
    join(root, 'addons', 'hud', 'browser'),
  ];

  for (const out of targets) {
    await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({
      code: 'pack.bad-out',
    });
  }

  expect(existsSync(join(root, 'addons', 'hud', 'resource.toml'))).toBe(true);
  expect(existsSync(join(root, 'addons', 'hud', 'client', 'src', 'index.ts'))).toBe(true);
});

it('refuses a destination symlink without following it', async () => {
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, 'keep.txt'), 'keep me\n');
  const link = join(root, 'out-link');
  symlinkSync(elsewhere, link, 'dir');

  await expect(packAddon(root, 'hud', { out: link })).rejects.toMatchObject({
    code: 'pack.bad-out',
  });

  expect(readFileSync(join(elsewhere, 'keep.txt'), 'utf8')).toBe('keep me\n');
  expect(existsSync(join(elsewhere, 'client.js'))).toBe(false);
});

it('refuses symlink aliases of the source addon and its parent', async () => {
  const alias = join(root, 'hud-alias');
  symlinkSync(join(root, 'addons', 'hud'), alias, 'dir');
  const parentAlias = join(root, 'addons-alias');
  symlinkSync(join(root, 'addons'), parentAlias, 'dir');

  for (const out of [alias, join(parentAlias, 'hud')]) {
    await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({
      code: 'pack.bad-out',
    });
  }

  expect(existsSync(join(root, 'addons', 'hud', 'resource.toml'))).toBe(true);
});

it('packs into a new non-realm directory inside an addon', async () => {
  const out = join(root, 'addons', 'hud', 'dist');
  await packAddon(root, 'hud', { out });
  expect(existsSync(join(out, 'client.js'))).toBe(true);
});

it('packs into an untouched marked destination more than once and rewrites its marker', async () => {
  const out = join(root, 'dist', 'hud-package');
  await packAddon(root, 'hud', { out });
  const marker = readMarker(out);

  const report = await packAddon(root, 'hud', { out });

  expect(report.dir).toBe(out);
  expect(readMarker(out)).toEqual(marker);
  expect(readPackage(out)['files']).toContain('client.js');
});

it('refuses pack output belonging to another addon', async () => {
  const out = join(root, 'dist', 'other-package');
  await packAddon(root, 'other', { out });
  const packageJson = readFileSync(join(out, 'package.json'), 'utf8');

  await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({
    code: 'pack.out-exists',
  });

  expect(readFileSync(join(out, 'package.json'), 'utf8')).toBe(packageJson);
  expect(readMarker(out)).toMatchObject({ format: 3, addon: 'other', version: '1.1.0' });
});

it('refuses a marker with an unsupported format', async () => {
  const out = join(root, 'dist', 'hud-package');
  await packAddon(root, 'hud', { out });
  const packageJson = readFileSync(join(out, 'package.json'), 'utf8');
  writeFileSync(
    join(out, '.cybermp-pack.json'),
    `${JSON.stringify({ format: 99, addon: 'hud', version: '1.1.0' })}\n`,
  );

  await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({
    code: 'pack.out-exists',
  });

  expect(readFileSync(join(out, 'package.json'), 'utf8')).toBe(packageJson);
});

it('restores the previous output when installing the validated stage fails', async () => {
  const out = join(root, 'dist', 'hud-package');
  await packAddon(root, 'hud', { out });
  const oldPackage = readFileSync(join(out, 'package.json'), 'utf8');
  const { rename: realRename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (to === out && String(from).includes('.cybermp-pack-staging-')) {
      throw new Error('simulated swap failure');
    }
    await realRename(from, to);
  });
  try {
    await expect(packAddon(root, 'hud', { out, name: 'new-hud' })).rejects.toMatchObject({
      code: 'pack.move',
      message: expect.stringContaining('simulated swap failure'),
    });
  } finally {
    vi.mocked(rename).mockReset();
  }
  expect(readFileSync(join(out, 'package.json'), 'utf8')).toBe(oldPackage);
  expect(readdirSync(dirname(out))).toEqual(['hud-package']);
});

it('does not replace an empty unowned directory created during the swap', async () => {
  const out = join(root, 'dist', 'hud-package');
  await packAddon(root, 'hud', { out });
  const oldPackage = readFileSync(join(out, 'package.json'), 'utf8');
  const { rename: realRename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let backup = '';
  vi.mocked(rename).mockImplementation(async (from, to) => {
    await realRename(from, to);
    if (from === out) {
      backup = String(to);
      mkdirSync(out);
    }
  });
  try {
    await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({ code: 'pack.move' });
  } finally {
    vi.mocked(rename).mockReset();
  }
  expect(readdirSync(out)).toEqual([]);
  expect(readFileSync(join(backup, 'package.json'), 'utf8')).toBe(oldPackage);
});

it('rechecks the renamed backup inventory and restores it when it changed', async () => {
  const out = join(root, 'dist', 'hud-package');
  await packAddon(root, 'hud', { out });
  const tampered = '{"name":"@acme/cybermp-hud","tampered":true}\n';
  const { rename: realRename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(rename).mockImplementation(async (from, to) => {
    await realRename(from, to);
    // Change the directory after the guard but before the backup is checked.
    if (from === out) writeFileSync(join(String(to), 'package.json'), tampered);
  });
  try {
    await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({
      code: 'pack.ownership',
      message: expect.stringContaining('modified package.json'),
    });
  } finally {
    vi.mocked(rename).mockReset();
  }
  // The changed directory was restored, not deleted with its edit.
  expect(readFileSync(join(out, 'package.json'), 'utf8')).toBe(tampered);
  expect(readdirSync(dirname(out))).toEqual(['hud-package']);
});

it('keeps the previous output when a later validation fails', async () => {
  const out = join(root, 'dist', 'hud-package');
  const first = await packAddon(root, 'hud', { out });
  const client = readFileSync(join(out, 'client.js'), 'utf8');
  const packageJson = readFileSync(join(out, 'package.json'), 'utf8');

  const manifest = join(root, 'addons', 'hud', 'resource.toml');
  const text = readFileSync(manifest, 'utf8');
  writeFileSync(
    manifest,
    text.replace(
      'file = ["scripts/*.reds", "data/*.json"]',
      'file = ["scripts/*.reds", "data/*.json", "assets/missing.json"]',
    ),
  );

  await expect(packAddon(root, 'hud', { out })).rejects.toMatchObject({
    code: 'pack.missing',
  });

  expect(readFileSync(join(out, 'client.js'), 'utf8')).toBe(client);
  expect(readFileSync(join(out, 'package.json'), 'utf8')).toBe(packageJson);
  expect(readMarker(out)).toMatchObject({ format: 3, addon: 'hud', version: '1.1.0' });
  expect(first.files).toContain('client.js');
});

it('keeps the previous output when tarball verification fails', async () => {
  const out = join(root, 'dist', 'npmrc-package');
  await packAddon(root, 'npmrc', { out });
  const client = readFileSync(join(out, 'client.js'), 'utf8');
  const packageJson = readFileSync(join(out, 'package.json'), 'utf8');

  await expect(packAddon(root, 'npmrc', { out, tarball: true })).rejects.toMatchObject({
    code: 'pack.tarball',
  });

  expect(readFileSync(join(out, 'client.js'), 'utf8')).toBe(client);
  expect(readFileSync(join(out, 'package.json'), 'utf8')).toBe(packageJson);
  expect(readMarker(out)).toMatchObject({ format: 3, addon: 'npmrc', version: '1.1.0' });
  expect(readdirSync(out).filter((entry) => entry.endsWith('.tgz'))).toEqual([]);
});

it('packs a real npm tarball and verifies its members', async () => {
  writeAddon(root, 'hud', {
    manifest: 'file = ["./package/data.txt"]\n',
    files: { 'package/data.txt': 'nested package path\n' },
  });
  const report = await packAddon(root, 'hud', { tarball: true });
  const expected = ['client.js', 'package.json', 'package/data.txt', 'resource.toml', 'server.js'];
  const expectedName = 'acme-cybermp-hud-1.1.0.tgz';

  expect(report.tarball).toBe(join(report.dir, expectedName));
  expect(report.publication).toBe('verified');
  expect(existsSync(report.tarball ?? '')).toBe(true);
  expect(report.files).not.toContain(expectedName);
  expect(readPackage(report.dir)['files']).not.toContain(expectedName);
  expect(await archiveMembers(report.tarball as string)).toEqual(expected);
  // The verified archive is owned package content: the next pack must prove it
  // was generated here too.
  const marker = readMarker(report.dir);
  expect(marker['files']).toHaveProperty(expectedName);
  expect((marker['files'] as Record<string, string>)[expectedName]).toBe(
    sha256(report.tarball as string),
  );
}, 60_000);

it('uses --name for the distribution and the tarball', async () => {
  const report = await packAddon(root, 'hud', { name: 'hud', tarball: true });

  expect(readPackage(report.dir)['name']).toBe('hud');
  expect(report.tarball).toBe(join(report.dir, 'hud-1.1.0.tgz'));
  expect(existsSync(report.tarball ?? '')).toBe(true);
}, 60_000);

it('streams only the real tarball subprocess output when verbose', async () => {
  const out = join(root, 'dist', 'verbose-package');
  const bin = join(root, 'bin');
  const tarPath = createRequire(import.meta.url).resolve('tar');
  writeFakeBinary(
    bin,
    'npm',
    `const fs = require('node:fs');
const path = require('node:path');
const { c } = require(${JSON.stringify(tarPath)});
const args = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const files = [...pkg.files, 'package.json'];
const name = String(pkg.name).replace(/^@/, '').replace('/', '-') + '-' + pkg.version + '.tgz';

if (args.includes('--dry-run')) {
  process.stderr.write('shim-dry-out\\n');
  process.stdout.write(JSON.stringify({ [pkg.name]: { files: files.map((file) => ({ path: file, size: 1, mode: 420 })), filename: name } }));
  process.exit(0);
}

const destination = args.find((arg) => arg.startsWith('--pack-destination='));
const dir = destination === undefined ? '.' : destination.slice('--pack-destination='.length);
process.stdout.write('shim-pack-out\\n');
process.stderr.write('shim-pack-err');
c({ gzip: true, file: path.join(dir, name), cwd: process.cwd() }, files);
`,
  );

  const stream = memoryStream();
  const progress = createProgress('auto', stream as unknown as NodeJS.WriteStream);
  const restore = prependToPath(bin);
  let report: PackReport;
  try {
    report = await packAddon(root, 'hud', { out, tarball: true, verbose: true, progress });
  } finally {
    restore();
  }

  expect(report.tarball).toBe(join(out, 'acme-cybermp-hud-1.1.0.tgz'));
  expect(stream.text).toContain('shim-pack-out\n');
  expect(stream.text).toContain('shim-pack-err\n');
  // The dry-run check is internal verification: its output is not forwarded.
  expect(stream.text).not.toContain('shim-dry-out');
}, 30_000);

it('does not stream tarball output without --verbose', async () => {
  const out = join(root, 'dist', 'quiet-package');
  const bin = join(root, 'bin');
  const tarPath = createRequire(import.meta.url).resolve('tar');
  writeFakeBinary(
    bin,
    'npm',
    `const fs = require('node:fs');
const path = require('node:path');
const { c } = require(${JSON.stringify(tarPath)});
const args = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const files = [...pkg.files, 'package.json'];
const name = String(pkg.name).replace(/^@/, '').replace('/', '-') + '-' + pkg.version + '.tgz';
if (args.includes('--dry-run')) {
  process.stdout.write(JSON.stringify([{ files: files.map((file) => ({ path: file, size: 1, mode: 420 })), filename: name }]));
  process.exit(0);
}
process.stdout.write('shim-pack-out\\n');
process.stderr.write('shim-pack-err');
const destination = args.find((arg) => arg.startsWith('--pack-destination='));
const dir = destination === undefined ? '.' : destination.slice('--pack-destination='.length);
c({ gzip: true, file: path.join(dir, name), cwd: process.cwd() }, files);
`,
  );

  const stream = memoryStream();
  const progress = createProgress('auto', stream as unknown as NodeJS.WriteStream);
  const restore = prependToPath(bin);
  try {
    await packAddon(root, 'hud', { out, tarball: true, progress });
  } finally {
    restore();
  }

  expect(stream.text).not.toContain('shim-pack-out');
  expect(stream.text).not.toContain('shim-pack-err');
}, 30_000);

it('keeps the tarball path in the CLI summary when --tarball runs', () => {
  const bin = join(root, 'bin');
  const tarPath = createRequire(import.meta.url).resolve('tar');
  writeFakeBinary(
    bin,
    'npm',
    `const fs = require('node:fs');
const path = require('node:path');
const { c } = require(${JSON.stringify(tarPath)});
const args = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const files = [...pkg.files, 'package.json'];
const name = String(pkg.name).replace(/^@/, '').replace('/', '-') + '-' + pkg.version + '.tgz';
if (args.includes('--dry-run')) {
  process.stdout.write(JSON.stringify([{ files: files.map((file) => ({ path: file, size: 1, mode: 420 })), filename: name }]));
  process.exit(0);
}
const destination = args.find((arg) => arg.startsWith('--pack-destination='));
const dir = destination === undefined ? '.' : destination.slice('--pack-destination='.length);
c({ gzip: true, file: path.join(dir, name), cwd: process.cwd() }, files);
`,
  );

  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync('node', [cli, 'pack', 'hud', '--tarball'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: [bin, process.env.PATH ?? ''].join(delimiter) },
  });

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toMatch(
    /^packed hud into .* \(tarball .*acme-cybermp-hud-1\.1\.0\.tgz, verified for publication\)\n$/,
  );
}, 30_000);

/** The distribution `package.json` of a packed directory. */
function readPackage(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
}

/** The dedicated ownership marker of a packed directory. */
function readMarker(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, '.cybermp-pack.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

/** sha256 of a file: the marker's unit of ownership. */
function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** Regular-file members of `file`, with npm's `package/` prefix removed. */
async function archiveMembers(file: string): Promise<string[]> {
  const members: string[] = [];
  await list({
    file,
    onReadEntry: (entry) => {
      if (entry.type !== 'File') return;
      members.push(entry.path.startsWith('package/') ? entry.path.slice('package/'.length) : entry.path);
    },
  });
  return members.sort();
}

interface MemoryStream {
  text: string;
  isTTY?: boolean;
  write(chunk: string): boolean;
}

function memoryStream(): MemoryStream {
  return {
    text: '',
    isTTY: true,
    write(chunk: string): boolean {
      this.text += chunk;
      return true;
    },
  };
}

/** A project with the `hud`, `installed` and `broken` addons. */
function writeProject(dir: string): void {
  writeJson(join(dir, 'cybermp.config.json'), {
    addons: { local: ['addons/*'] },
    redscripts: { enabled: false },
  });
  writeText(join(dir, 'server.toml'), 'tcp_host = "0.0.0.0:7777"\n\nresources = []\n');

  writeAddon(dir, 'hud', {
    packageName: '@acme/cybermp-hud',
    description: 'Heads-up display for the pack tests.',
    manifest: [
      'client_script = ["./client.js"]',
      'server_script = ["./server.js"]',
      'file = ["scripts/*.reds", "data/*.json"]',
      '',
      'author = "pack tests"',
      'version = "1.1.0"',
      '',
    ].join('\n'),
    files: {
      'client/src/index.ts': "// client entry\nconsole.log('hud client');\nexport {};\n",
      'server/src/index.ts': "// server entry\nconsole.log('hud server');\nexport {};\n",
      'scripts/hud.reds': 'module HUD\n',
      'data/table.json': '{"rows":[]}\n',
    },
  });

  writeAddon(dir, 'installed', {
    version: '2.0.0',
    prebuilt: true,
    manifest: 'file = ["./data.json"]\n',
    files: { 'data.json': '{}\n' },
  });

  writeAddon(dir, 'broken', {
    manifest: 'client_script = ["./client.js"]\n',
  });

  writeAddon(dir, 'docs', {
    description: 'Addon that documents itself.',
    license: 'MIT',
    repository: { type: 'git', url: 'git+https://github.com/acme/docs.git' },
    manifest: 'server_script = ["./server.js"]\n',
    files: {
      'server/src/index.ts': "console.log('docs');\nexport {};\n",
      'README.md': '# Docs addon\n',
      'README.ru.md': '# Аддон docs\n',
      'README.de.md': '# Docs addon (de)\n',
      'README.txt': 'not a markdown readme\n',
      'LICENSE': 'MIT\n',
      'types/index.d.ts': 'export interface DocsGame {\n  Hello?: () => string;\n}\n',
      'types/generated/protocol.d.ts': 'export interface DocsPayload {\n  reason: string;\n}\n',
    },
  });

  writeAddon(dir, 'types-no-entry', {
    manifest: 'server_script = ["./server.js"]\n',
    files: {
      'server/src/index.ts': "console.log('no entry');\nexport {};\n",
      'types/other.d.ts': 'export interface Other {}\n',
    },
  });

  writeAddon(dir, 'other', {
    packageName: '@acme/cybermp-other',
    manifest: 'client_script = ["./client.js"]\n',
    files: { 'client/src/index.ts': "console.log('other');\nexport {};\n" },
  });
  writeText(join(dir, 'addons', 'other', 'keep.txt'), 'keep me\n');

  writeAddon(dir, 'missing-literal', {
    manifest: [
      'client_script = ["./client.js"]',
      'file = ["./assets/missing.json"]',
      '',
    ].join('\n'),
    files: { 'client/src/index.ts': "console.log('missing literal');\nexport {};\n" },
  });

  writeAddon(dir, 'missing-glob', {
    manifest: ['client_script = ["./client.js"]', 'file = ["./assets/*.json"]', ''].join('\n'),
    files: { 'client/src/index.ts': "console.log('missing glob');\nexport {};\n" },
  });

  writeAddon(dir, 'web', {
    manifest: ['cef_url = "./browser/index.html"', 'file = ["./browser/**/*"]', ''].join('\n'),
    files: { 'browser/index.html': '<!doctype html><title>web</title>\n' },
  });

  writeAddon(dir, 'web-missing', {
    manifest: ['file = ["./browser/**/*"]', ''].join('\n'),
  });

  writeAddon(dir, 'reserved-package', {
    manifest: ['client_script = ["./client.js"]', 'file = ["./package.json"]', ''].join('\n'),
    files: { 'client/src/index.ts': "console.log('reserved package');\nexport {};\n" },
  });

  writeAddon(dir, 'reserved-marker', {
    manifest: [
      'client_script = ["./client.js"]',
      'file = ["./.cybermp-pack.json"]',
      '',
    ].join('\n'),
    files: {
      'client/src/index.ts': "console.log('reserved marker');\nexport {};\n",
      '.cybermp-pack.json': '{"format":1,"addon":"reserved-marker","version":"0.0.0"}\n',
    },
  });

  writeAddon(dir, 'npmrc', {
    manifest: [
      'client_script = ["./client.js"]',
      'file = ["./.npmrc", "data/*.json"]',
      '',
    ].join('\n'),
    files: {
      'client/src/index.ts': "console.log('npmrc');\nexport {};\n",
      'data/table.json': '{"rows":[]}\n',
      '.npmrc': 'fund=false\n',
    },
  });
}

interface AddonFixture {
  packageName?: string;
  version?: string;
  description?: string;
  license?: string;
  repository?: unknown;
  manifest: string;
  files?: Record<string, string>;
  prebuilt?: boolean;
}

/** One local addon on disk: `package.json`, `resource.toml` and its sources. */
function writeAddon(project: string, name: string, fixture: AddonFixture): void {
  const addonDir = join(project, 'addons', name);
  const marker: Record<string, unknown> = { resource: name };
  if (fixture.prebuilt === true) marker['build'] = false;

  writeJson(join(addonDir, 'package.json'), {
    name: fixture.packageName ?? `@acme/cybermp-${name}`,
    version: fixture.version ?? '1.1.0',
    private: true,
    ...(fixture.description === undefined ? {} : { description: fixture.description }),
    ...(fixture.license === undefined ? {} : { license: fixture.license }),
    ...(fixture.repository === undefined ? {} : { repository: fixture.repository }),
    cybermp: marker,
  });
  writeText(join(addonDir, 'resource.toml'), fixture.manifest);

  for (const [relative, text] of Object.entries(fixture.files ?? {})) {
    writeText(join(addonDir, relative), text);
  }
}

function writeJson(file: string, value: unknown): void {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeText(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
