import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { ResolvedAddon } from '../src/addons/types.js';
import { buildProject } from '../src/build/index.js';
import { selectWatchTargets, watchProject } from '../src/build/watch/index.js';
import { ensureRealmPackages, ensureProjectRealmPackages } from './fixtures/realmLayout.js';

const PROJECT_BASIC = fileURLToPath(new URL('./fixtures/project-basic', import.meta.url));
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function copyProject(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-watch-${label}-`)));
  cpSync(PROJECT_BASIC, dir, { recursive: true, verbatimSymlinks: true });
  ensureProjectRealmPackages(dir);
  created.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for the watcher');
}

function addon(name: string, overrides: Partial<ResolvedAddon> = {}): ResolvedAddon {
  return {
    name,
    dir: `/tmp/${name}`,
    version: '1.0.0',
    source: 'local',
    requires: [],
    kind: 'source',
    ...overrides,
  };
}

it('refuses a selection with no local addon', () => {
  expect(() => selectWatchTargets([], false)).toThrowError(/build\.watch-target/);
  expect(() => selectWatchTargets([addon('hud', { source: 'npm' })], true)).toThrowError(
    /build\.watch-target/,
  );
  expect(
    selectWatchTargets([addon('hud', { source: 'npm' }), addon('local')], false).map(
      (a) => a.name,
    ),
  ).toEqual(['local']);
  expect(selectWatchTargets([addon('hud')], true).map((a) => a.name)).toEqual(['hud']);
});

it('refuses a project with no server.toml', async () => {
  const dir = copyProject('missing-servertoml');
  rmSync(join(dir, 'server.toml'));

  await expect(watchProject(dir)).rejects.toMatchObject({ code: 'serverToml.missing' });
});

it('builds once, rebuilds a renamed-in source, and leaves server.toml alone', async () => {
  const dir = copyProject('rebuild');
  const rebuilt: string[][] = [];
  const handle = await watchProject(dir, {
    debounceMs: 20,
    onRebuilt: (names) => rebuilt.push([...names]),
  });

  try {
    expect(rebuilt).toEqual([['gamemode', 'hud']]);
    const serverBefore = readFileSync(join(dir, 'server.toml'));
    const source = join(dir, 'addons/hud/client/src/index.ts');
    const temp = `${source}.tmp`;
    writeFileSync(temp, "console.log('hud client watched');\n");
    rmSync(source, { force: true });
    renameSync(temp, source);

    await waitFor(() => rebuilt.length === 2);

    expect(rebuilt[1]).toEqual(['hud']);
    expect(readFileSync(join(dir, 'resources/hud/client.js'), 'utf8')).toContain(
      'hud client watched',
    );
    expect(readFileSync(join(dir, 'server.toml'))).toEqual(serverBefore);
  } finally {
    await handle.close();
  }
});

it('ignores browser and generated directories but rebuilds a source change', async () => {
  const dir = copyProject('ignored');
  const rebuilt: string[][] = [];
  const handle = await watchProject(dir, {
    debounceMs: 20,
    onRebuilt: (names) => rebuilt.push([...names]),
  });

  try {
    mkdirSync(join(dir, 'addons/hud/browser'), { recursive: true });
    mkdirSync(join(dir, 'addons/hud/dist'), { recursive: true });
    ensureRealmPackages(join(dir, 'addons/hud'), { realms: ['browser'] });
    writeFileSync(join(dir, 'addons/hud/browser/note.txt'), 'x\n');
    writeFileSync(join(dir, 'addons/hud/dist/note.txt'), 'x\n');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(rebuilt).toHaveLength(1);

    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('hud v2');\n");
    await waitFor(() => rebuilt.length === 2);
    expect(rebuilt[1]).toEqual(['hud']);

    // `.reds` is not ignored: a script change triggers the materialize/bundle pass.
    mkdirSync(join(dir, 'addons/hud/assets/reds'), { recursive: true });
    writeFileSync(join(dir, 'addons/hud/assets/reds/test.reds'), 'module Test {}\n');
    await waitFor(() => rebuilt.length === 3);
    expect(rebuilt[2]).toEqual(['hud']);
  } finally {
    await handle.close();
  }
});

it('keeps a browser directory and a claimed generated directory through rebuilds', async () => {
  const dir = copyProject('preserved');
  const addonDir = join(dir, 'addons/hud');
  mkdirSync(join(addonDir, 'browser'), { recursive: true });
  writeFileSync(join(addonDir, 'browser/index.html'), '<!doctype html><title>hud</title>\n');
  ensureRealmPackages(addonDir);

  await buildProject(dir, {});
  const page = join(dir, 'resources/hud/browser/index.html');
  expect(readFileSync(page, 'utf8')).toContain('hud');

  const generated = join(dir, 'resources/final_redscripts');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'final.redscripts'), 'stale\n');
  writeFileSync(
    join(dir, '.cybermp/built.json'),
    `${JSON.stringify([
      { name: 'gamemode', owner: 'addon' },
      { name: 'hud', owner: 'addon' },
      { name: 'final_redscripts', owner: 'redscripts' },
    ])}\n`,
  );

  const handle = await watchProject(dir, { debounceMs: 20 });
  try {
    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('hud v3');\n");
    await waitFor(
      () =>
        existsSync(page) &&
        readFileSync(join(dir, 'resources/hud/client.js'), 'utf8').includes('hud v3'),
    );

    expect(readFileSync(page, 'utf8')).toContain('hud');
    expect(readFileSync(join(generated, 'final.redscripts'), 'utf8')).toBe('stale\n');
  } finally {
    await handle.close();
  }
});

it('reports a rebuild failure and keeps watching', async () => {
  const dir = copyProject('failure');
  const rebuilt: string[][] = [];
  const errors: unknown[] = [];
  const handle = await watchProject(dir, {
    debounceMs: 20,
    onRebuilt: (names) => rebuilt.push([...names]),
    onBuildError: (error) => errors.push(error),
  });

  try {
    const manifest = join(dir, 'addons/hud/package.json');
    const original = readFileSync(manifest);
    writeFileSync(manifest, '{ broken');
    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('hud broken');\n");

    await waitFor(() => errors.length === 1);
    expect(String((errors[0] as Error).message)).toContain('package');

    writeFileSync(manifest, original);
    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('hud fixed');\n");
    await waitFor(() => rebuilt.length === 2);
    expect(rebuilt[1]).toEqual(['hud']);
  } finally {
    await handle.close();
  }
});

it('keeps watching when the initial rebuild fails, then rebuilds on recovery', async () => {
  const dir = copyProject('startup-failure');
  const manifest = join(dir, 'addons/hud/package.json');
  const original = readFileSync(manifest, 'utf8');
  const broken = JSON.parse(original) as { cybermp: Record<string, unknown> };
  broken.cybermp['build'] = { client: 'nope' };
  writeFileSync(manifest, `${JSON.stringify(broken, null, 2)}\n`);

  const watching: string[][] = [];
  const rebuilt: string[][] = [];
  const errors: unknown[] = [];
  const handle = await watchProject(dir, {
    debounceMs: 20,
    onWatching: (names) => watching.push([...names]),
    onRebuilt: (names) => rebuilt.push([...names]),
    onBuildError: (error) => errors.push(error),
  });

  try {
    expect(watching).toEqual([['gamemode', 'hud']]);
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain('build.bad-config');
    expect(rebuilt).toEqual([]);

    writeFileSync(manifest, original);
    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('recovered');\n");
    await waitFor(() => rebuilt.length === 1);
    expect(rebuilt[0]).toEqual(['hud']);
  } finally {
    await handle.close();
  }
});

it('closes idempotently and resolves closed', async () => {
  const dir = copyProject('close');
  const handle = await watchProject(dir, { debounceMs: 20 });

  try {
    await handle.close();
    await expect(handle.closed).resolves.toBeUndefined();
    await handle.close();
  } finally {
    await handle.close();
  }
});
