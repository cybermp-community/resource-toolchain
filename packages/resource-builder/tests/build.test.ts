import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { buildProject } from '../src/build/index.js';
import { checkProject } from '../src/check.js';
import type { BuilderError } from '../src/errors.js';
import { readResourceList } from '../src/serverToml.js';
import { ensureProjectRealmPackages, ensureRealmPackages } from './fixtures/realmLayout.js';

/**
 * The committed `project-basic` fixture is the source of every variant here:
 * each test copies it into a temp directory (so the build writes into scratch,
 * never the working tree) and, where a variant is needed, patches the config
 * copy in place. `afterEach` removes the scratch trees.
 */
const PROJECT_BASIC = fileURLToPath(new URL('./fixtures/project-basic', import.meta.url));

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh writable copy of `project-basic`, removed at the end of the test. */
function copyProject(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-build-${label}-`)));
  // `verbatimSymlinks` keeps the committed `alias-hud -> hud` link relative, so
  // the copy stays self-contained instead of pointing back at the fixture tree.
  cpSync(PROJECT_BASIC, dir, { recursive: true, verbatimSymlinks: true });
  // `project-basic` predates the realm split; give every copied source addon
  // the `client`/`server` packages the layout requires.
  ensureProjectRealmPackages(dir);
  created.push(dir);
  return dir;
}

/** Merge `overrides` into the fixture copy's `addons` config table. */
function withAddons(root: string, overrides: Record<string, unknown>): void {
  const path = join(root, 'cybermp.config.json');
  const config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const addons = (config['addons'] ?? {}) as Record<string, unknown>;
  writeFileSync(path, `${JSON.stringify({ ...config, addons: { ...addons, ...overrides } }, null, 2)}\n`);
}

/** Replace the fixture copy's `redscripts` config table. */
function withRedscripts(root: string, redscripts: Record<string, unknown>): void {
  const path = join(root, 'cybermp.config.json');
  const config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, `${JSON.stringify({ ...config, redscripts }, null, 2)}\n`);
}

it('builds a project end to end', async () => {
  const FIXTURE = copyProject('end-to-end');
  await buildProject(FIXTURE, {});
  expect(readdirSync(join(FIXTURE, 'resources')).sort()).toEqual(['gamemode', 'hud']);
  expect(readResourceList(readFileSync(join(FIXTURE, 'server.toml'), 'utf8')).names).toEqual([
    'gamemode',
    'hud',
  ]);
});

it('keeps manual extra resources in the list', async () => {
  const EXTRA_FIXTURE = copyProject('extra');
  withAddons(EXTRA_FIXTURE, { extraResources: ['manual'] });
  await buildProject(EXTRA_FIXTURE, {});
  expect(readResourceList(readFileSync(join(EXTRA_FIXTURE, 'server.toml'), 'utf8')).names).toContain(
    'manual',
  );
});

it('drops disabled addons from the list and the output dir', async () => {
  const DISABLED_FIXTURE = copyProject('disabled');
  withAddons(DISABLED_FIXTURE, { disabled: ['hud'] });
  await buildProject(DISABLED_FIXTURE, {});
  expect(readdirSync(join(DISABLED_FIXTURE, 'resources'))).not.toContain('hud');
});

it('reports a stale server.toml in check', async () => {
  const STALE_FIXTURE = copyProject('stale');
  const r = await checkProject(STALE_FIXTURE);
  expect(r.issues).toContainEqual(expect.objectContaining({ code: 'serverToml.stale' }));
});

it('keeps the full resource list and untouched directories on a filtered build', async () => {
  const FIXTURE = copyProject('filter');
  await buildProject(FIXTURE, {});
  await buildProject(FIXTURE, { filter: 'hud' });

  expect(readResourceList(readFileSync(join(FIXTURE, 'server.toml'), 'utf8')).names).toEqual([
    'gamemode',
    'hud',
  ]);
  expect(readdirSync(join(FIXTURE, 'resources')).sort()).toEqual(['gamemode', 'hud']);
  // The unselected addon's output was not deleted by the filtered build.
  expect(existsSync(join(FIXTURE, 'resources/gamemode/client.js'))).toBe(true);
});

it('builds every addon named by a filter list and leaves the full resource list', async () => {
  const FIXTURE = copyProject('filter-list');
  await buildProject(FIXTURE, { filter: ['hud', 'gamemode'] });

  expect(readResourceList(readFileSync(join(FIXTURE, 'server.toml'), 'utf8')).names).toEqual([
    'gamemode',
    'hud',
  ]);
  expect(existsSync(join(FIXTURE, 'resources/hud/client.js'))).toBe(true);
  expect(existsSync(join(FIXTURE, 'resources/gamemode/client.js'))).toBe(true);
});

it('treats a one-name filter list as a filter, not as no filter', async () => {
  const FIXTURE = copyProject('filter-one-shot');
  await buildProject(FIXTURE, {});
  const bundle = join(FIXTURE, 'resources/gamemode/client.js');
  const gamemode = readFileSync(bundle);
  const { mtimeMs } = statSync(bundle);

  await buildProject(FIXTURE, { filter: ['hud'] });

  // A one-name list selects `hud`; it does not mean "no filter", so the
  // unselected addon's bundle is not rewritten. The bytes alone cannot tell a
  // rebuild from a copy (the fixture bundles deterministically), so the mtime
  // is the part that distinguishes filtered from unfiltered.
  expect(readFileSync(bundle)).toEqual(gamemode);
  expect(statSync(bundle).mtimeMs).toBe(mtimeMs);
  expect(existsSync(join(FIXTURE, 'resources/hud/client.js'))).toBe(true);
});

it('treats an empty filter list as no filter for cleanup', async () => {
  const FIXTURE = copyProject('empty-filter-cleanup');
  const ghost = join(FIXTURE, 'resources/ghost');
  mkdirSync(ghost, { recursive: true });
  mkdirSync(join(FIXTURE, '.cybermp'), { recursive: true });
  writeFileSync(
    join(FIXTURE, '.cybermp/built.json'),
    JSON.stringify([
      { name: 'ghost', owner: 'addon' },
      { name: 'gamemode', owner: 'addon' },
      { name: 'hud', owner: 'addon' },
    ]),
  );

  await buildProject(FIXTURE, { filter: [] });

  expect(existsSync(ghost)).toBe(false);
});

it('skips the redscripts stage under keepRedscripts instead of failing on a missing baseline', async () => {
  const FIXTURE = copyProject('keep-redscripts');
  withRedscripts(FIXTURE, { enabled: true });

  await buildProject(FIXTURE, { keepRedscripts: true, writeProjectFiles: false });

  expect(existsSync(join(FIXTURE, 'resources/final_redscripts'))).toBe(false);
  expect(existsSync(join(FIXTURE, 'resources/hud/client.js'))).toBe(true);

  const SECOND = copyProject('keep-redscripts-baseline');
  withRedscripts(SECOND, { enabled: true });
  const error = await failure(buildProject(SECOND));
  expect(error.code).toBe('redscripts.baseline-missing');
});

it('preserves a claimed generated directory through cleanup under keepRedscripts', async () => {
  const FIXTURE = copyProject('keep-redscripts-claim');
  const generated = join(FIXTURE, 'resources/final_redscripts');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'final.redscripts'), 'stale\n');
  mkdirSync(join(FIXTURE, '.cybermp'), { recursive: true });
  writeFileSync(
    join(FIXTURE, '.cybermp/built.json'),
    `${JSON.stringify([{ name: 'final_redscripts', owner: 'redscripts' }])}\n`,
  );

  await buildProject(FIXTURE, { keepRedscripts: true, writeProjectFiles: false });

  expect(readFileSync(join(generated, 'final.redscripts'), 'utf8')).toBe('stale\n');
  expect(JSON.parse(readFileSync(join(FIXTURE, '.cybermp/built.json'), 'utf8'))).toContainEqual({
    name: 'final_redscripts',
    owner: 'redscripts',
  });
});

it('leaves server.toml and .addons.json byte-identical when project writes are off', async () => {
  const FIXTURE = copyProject('watch-writes');
  await buildProject(FIXTURE, {});
  const serverBefore = readFileSync(join(FIXTURE, 'server.toml'));
  const addonsBefore = readFileSync(join(FIXTURE, '.cybermp/.addons.json'));

  await buildProject(FIXTURE, { keepRedscripts: true, writeProjectFiles: false });

  expect(readFileSync(join(FIXTURE, 'server.toml'))).toEqual(serverBefore);
  expect(readFileSync(join(FIXTURE, '.cybermp/.addons.json'))).toEqual(addonsBefore);
});

it('skips the redscripts output-name clash under keepRedscripts', async () => {
  const FIXTURE = copyProject('keep-redscripts-clash');
  withRedscripts(FIXTURE, { enabled: true, output: 'hud' });

  await buildProject(FIXTURE, { keepRedscripts: true, writeProjectFiles: false });

  const SECOND = copyProject('keep-redscripts-clash-full');
  withRedscripts(SECOND, { enabled: true, output: 'hud' });
  const error = await failure(buildProject(SECOND));
  expect(error.code).toBe('config.bad-value');
});

it('lets noRedscripts win over keepRedscripts for a claimed generated directory', async () => {
  const FIXTURE = copyProject('keep-redscripts-precedence');
  const generated = join(FIXTURE, 'resources/final_redscripts');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'final.redscripts'), 'stale\n');
  mkdirSync(join(FIXTURE, '.cybermp'), { recursive: true });
  writeFileSync(
    join(FIXTURE, '.cybermp/built.json'),
    `${JSON.stringify([{ name: 'final_redscripts', owner: 'redscripts' }])}\n`,
  );

  await buildProject(FIXTURE, {
    keepRedscripts: true,
    noRedscripts: true,
    writeProjectFiles: false,
  });

  expect(existsSync(generated)).toBe(false);
});

it('does not report path.missing for source addons with build entries', async () => {
  const FIXTURE = copyProject('source-check');
  const r = await checkProject(FIXTURE);
  expect(r.issues.filter((i) => i.code === 'path.missing')).toEqual([]);
  expect(r.issues.filter((i) => i.code === 'build.entry-missing')).toEqual([]);
  expect(r.issues).toContainEqual(expect.objectContaining({ code: 'serverToml.stale' }));
});

it('reports build.entry-missing when a source addon has no build entry', async () => {
  const FIXTURE = copyProject('missing-entry');
  rmSync(join(FIXTURE, 'addons/hud/client'), { recursive: true, force: true });
  rmSync(join(FIXTURE, 'addons/hud/server'), { recursive: true, force: true });
  const r = await checkProject(FIXTURE);
  expect(r.issues).toContainEqual(expect.objectContaining({ code: 'build.entry-missing' }));
});

/** The `BuilderError` a promise rejects with, or a failure when it resolves. */
async function failure(run: Promise<unknown>): Promise<BuilderError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Error && 'code' in error) return error as BuilderError;
    throw error;
  }
  throw new Error('expected the promise to reject');
}

it('refuses a filter that names no addon', async () => {
  const FIXTURE = copyProject('unknown-filter');

  const error = await failure(buildProject(FIXTURE, { filter: 'ghost' }));
  expect(error.code).toBe('build.unknown-filter');
  expect(error.message).toContain('--filter=ghost');
  expect(error.message).toContain('gamemode, hud');
  // Nothing was built: the refusal happens before the cleanup stage.
  expect(existsSync(join(FIXTURE, 'resources'))).toBe(false);
});

it('finalizes the progress line when the build throws', async () => {
  const FIXTURE = copyProject('progress-fail');
  const calls: string[] = [];
  const progress = {
    stage(text: string) {
      calls.push(`stage:${text}`);
    },
    update() {},
    done() {},
    fail() {
      calls.push('fail');
    },
  };

  const error = await failure(buildProject(FIXTURE, { filter: 'ghost', progress }));

  expect(error.code).toBe('build.unknown-filter');
  expect(calls.filter((call) => call === 'fail')).toHaveLength(1);
  expect(calls).toContain('stage:resolving project');
});

it('says a filtered addon is disabled instead of unknown', async () => {
  const FIXTURE = copyProject('disabled-filter');
  withAddons(FIXTURE, { disabled: ['hud'] });

  const error = await failure(buildProject(FIXTURE, { filter: 'hud' }));
  expect(error.code).toBe('build.unknown-filter');
  expect(error.message).toContain('--filter=hud');
  expect(error.message).toContain('addons.disabled');
  // The name is right and the reason is a config entry, not a typo.
  expect(error.message).not.toContain('matches no addon');
  expect(existsSync(join(FIXTURE, 'resources'))).toBe(false);
});

it('reports a missing server.toml with the code check reports', async () => {
  const FIXTURE = copyProject('missing-servertoml');
  rmSync(join(FIXTURE, 'server.toml'));

  const error = await failure(buildProject(FIXTURE));
  const check = await checkProject(FIXTURE);
  const issue = check.issues.find((candidate) => candidate.code === 'serverToml.missing');

  expect(error.code).toBe('serverToml.missing');
  expect(issue).toBeDefined();
  // The build's message is `<code>: <message>`; compare the human half.
  expect(error.message).toBe(`${error.code}: ${issue?.message}`);
});

it('replaces server.toml through a temp file and rename', async () => {
  const FIXTURE = copyProject('atomic-servertoml');
  const serverToml = join(FIXTURE, 'server.toml');
  // A hard link is a witness to the original inode: an atomic rename leaves it
  // reading the old file, an in-place write would change both names.
  const witness = join(FIXTURE, 'server.toml.before');
  linkSync(serverToml, witness);

  await buildProject(FIXTURE, {});

  expect(readResourceList(readFileSync(witness, 'utf8')).names).toEqual([]);
  expect(readdirSync(FIXTURE).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  expect(readResourceList(readFileSync(serverToml, 'utf8')).names).toEqual(['gamemode', 'hud']);
});

it('keeps the mode of an existing server.toml across the rewrite', async () => {
  const FIXTURE = copyProject('servertoml-mode');
  const serverToml = join(FIXTURE, 'server.toml');
  chmodSync(serverToml, 0o600);

  await buildProject(FIXTURE, {});

  expect(readResourceList(readFileSync(serverToml, 'utf8')).names).toEqual(['gamemode', 'hud']);
  // The temp file the rewrite renames into place must inherit the file's mode,
  // not the umask: a private server.toml must not become world-readable.
  if (process.platform !== 'win32') {
    expect(statSync(serverToml).mode & 0o777).toBe(0o600);
  }
});

it('keeps a built browser directory when the next build skips it', async () => {
  const FIXTURE = copyProject('no-browser');
  const page = join(FIXTURE, 'addons/hud/browser/index.html');
  mkdirSync(join(FIXTURE, 'addons/hud/browser'), { recursive: true });
  writeFileSync(page, '<!doctype html><title>hud</title>\n');
  ensureRealmPackages(join(FIXTURE, 'addons/hud'));

  await buildProject(FIXTURE, {});
  const built = join(FIXTURE, 'resources/hud/browser/index.html');
  expect(readFileSync(built, 'utf8')).toContain('hud');

  await buildProject(FIXTURE, { noBrowser: true });

  // `--no-browser` rebuilt the manifest but must not delete the UI the previous
  // build produced: resource.toml still points at it.
  expect(readFileSync(built, 'utf8')).toContain('hud');
  expect(existsSync(join(FIXTURE, 'resources/hud/resource.toml'))).toBe(true);
  expect(
    readdirSync(join(FIXTURE, '.cybermp')).filter((name) => name.startsWith('.browser-preserve')),
  ).toEqual([]);
});

it('ignores an installed node_modules in a source addon browser glob', async () => {
  // The template manifest ships `file = ["./browser/**/*"]`; after `pnpm
  // install` the browser package holds a `node_modules` whose entries link to
  // a store outside the addon. Neither `check` nor `build` may trip over it.
  const FIXTURE = copyProject('browser-node-modules');
  const addonDir = join(FIXTURE, 'addons/hud');
  mkdirSync(join(addonDir, 'browser/node_modules'), { recursive: true });
  writeFileSync(join(addonDir, 'browser/index.html'), '<!doctype html><title>hud</title>\n');
  ensureRealmPackages(addonDir);
  writeFileSync(
    join(addonDir, 'resource.toml'),
    `${readFileSync(join(addonDir, 'resource.toml'), 'utf8')}file = ["./browser/**/*"]\n`,
  );
  const store = join(FIXTURE, 'store/typescript');
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, 'index.js'), 'export {};\n');
  symlinkSync(store, join(addonDir, 'browser/node_modules/typescript'), 'dir');

  await buildProject(FIXTURE, {});

  const check = await checkProject(FIXTURE);
  expect(check.issues.filter((issue) => issue.level === 'error')).toEqual([]);
  expect(readFileSync(join(FIXTURE, 'resources/hud/browser/index.html'), 'utf8')).toContain('hud');
  expect(existsSync(join(FIXTURE, 'resources/hud/browser/node_modules'))).toBe(false);
});

it('restores the browsers it moved when a later preserve move fails', async () => {
  const FIXTURE = copyProject('no-browser-failure');
  // Both addons ship a UI, so `--no-browser` has two directories to move aside.
  for (const name of ['gamemode', 'hud']) {
    const dir = join(FIXTURE, 'addons', name, 'browser');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), `<!doctype html><title>${name}</title>\n`);
    ensureRealmPackages(join(FIXTURE, 'addons', name));
  }
  await buildProject(FIXTURE, {});

  const gamemodePage = join(FIXTURE, 'resources/gamemode/browser/index.html');
  const hudPage = join(FIXTURE, 'resources/hud/browser/index.html');
  expect(readFileSync(gamemodePage, 'utf8')).toContain('gamemode');

  // The scratch root is keyed by pid; a non-empty directory sitting at `hud`'s
  // backup path makes the second move fail after the first one succeeded.
  const scratch = join(FIXTURE, '.cybermp', `.browser-preserve-${process.pid}`);
  mkdirSync(join(scratch, 'hud'), { recursive: true });
  writeFileSync(join(scratch, 'hud/blocker'), 'blocked\n');

  await expect(buildProject(FIXTURE, { noBrowser: true })).rejects.toThrow();

  // The failure did not strand the directory it had already moved: both UIs are
  // back in the resources dir and nothing is left in scratch.
  expect(readFileSync(gamemodePage, 'utf8')).toContain('gamemode');
  expect(readFileSync(hudPage, 'utf8')).toContain('hud');
  expect(
    readdirSync(join(FIXTURE, '.cybermp')).filter((name) => name.startsWith('.browser-preserve')),
  ).toEqual([]);
});

it('refuses a source addon that declares shared_script', async () => {
  const FIXTURE = copyProject('shared-script');
  writeFileSync(
    join(FIXTURE, 'addons/hud/resource.toml'),
    `${readFileSync(join(FIXTURE, 'addons/hud/resource.toml'), 'utf8')}shared_script = "shared.js"\n`,
  );

  const error = await failure(buildProject(FIXTURE));
  expect(error.code).toBe('build.shared-unsupported');
  // Refused before materialization: no resource dir holds the dangling line.
  expect(existsSync(join(FIXTURE, 'resources/hud'))).toBe(false);
});

it('refuses an addons.overrides entry that names no addon', async () => {
  const FIXTURE = copyProject('unknown-override');
  withAddons(FIXTURE, { overrides: { ghost: { hotreload: true } } });

  const error = await failure(buildProject(FIXTURE));
  expect(error.code).toBe('order.unknown-name');
  expect(error.message).toContain('addons.overrides');
  expect(error.message).toContain('ghost');
});
