import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildProject } from '../src/build/index.js';
import { checkProject } from '../src/check.js';
import { readResourceList } from '../src/serverToml.js';

/**
 * The build pipeline's redscripts stage, end to end.
 *
 * Every project is written into a fresh scratch directory: the build writes
 * `resources/`, `.cybermp/` and `server.toml`, so a committed fixture would be
 * mutated by the suite. The compiler is the committed fake script
 * (`fixtures/fake-redscript-cli.mjs`, copied under a neutral name and made
 * executable) selected through `CYBERMP_REDSCRIPT_COMPILER`, so nothing here
 * touches the network.
 */
const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-redscript-cli.mjs', import.meta.url));

/** The pinned platform, named explicitly so the tests never depend on the host. */
const PLATFORM = 'linux';

const created: string[] = [];

let previousCompiler: string | undefined;

beforeEach(() => {
  previousCompiler = process.env.CYBERMP_REDSCRIPT_COMPILER;
});

afterEach(() => {
  if (previousCompiler === undefined) delete process.env.CYBERMP_REDSCRIPT_COMPILER;
  else process.env.CYBERMP_REDSCRIPT_COMPILER = previousCompiler;
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh project directory with the given config merged over the defaults. */
function project(label: string, config: Record<string, unknown> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-reds-${label}-`)));
  created.push(root);
  writeFileSync(
    join(root, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*'] }, ...config }, null, 2)}\n`,
  );
  writeFileSync(join(root, 'server.toml'), 'resources = []\n');
  return root;
}

/** Add a prebuilt local addon that ships one `.reds` source. */
function addRedscriptAddon(root: string, name = 'withreds'): void {
  const dir = join(root, 'addons', name);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  const pkg = { name, version: '1.0.0', private: true, cybermp: { resource: name, build: false } };
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  writeFileSync(join(dir, 'resource.toml'), 'file = ["./scripts/main.reds"]\n');
  writeFileSync(join(dir, 'scripts/main.reds'), `// ${name}\nmodule ${name}\n`);
}

/** Write the core baseline the `baseline: 'core'` contract resolves to. */
function writeCoreBaseline(root: string): string {
  const path = join(
    root,
    '.cybermp',
    'mp',
    PLATFORM,
    'data',
    'cybermp_core',
    'files',
    'final.redscripts',
  );
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.concat([Buffer.from('REDS'), Buffer.from([0, 0, 0, 1])]));
  return path;
}

/**
 * Point `CYBERMP_REDSCRIPT_COMPILER` at an executable copy of the fake. The
 * copy's name selects the fake's behaviour (`ok`, `fail`, …), the same way the
 * lower-level redscripts tests do it.
 */
function useFakeCompiler(root: string, mode: 'ok' | 'fail' = 'ok'): void {
  const path = join(root, `redscript-cli-${mode}.mjs`);
  copyFileSync(FAKE_CLI, path);
  chmodSync(path, 0o755);
  process.env.CYBERMP_REDSCRIPT_COMPILER = path;
}

/** A project with one `.reds` addon and the core baseline in place. */
function redsProject(label: string, mode: 'ok' | 'fail' = 'ok'): string {
  const root = project(label, {
    redscripts: { platform: PLATFORM, baseline: 'core' },
  });
  addRedscriptAddon(root);
  writeCoreBaseline(root);
  useFakeCompiler(root, mode);
  return root;
}

/** The ownership registry of a project's work directory, as `name@owner`. */
function registryOf(root: string): string[] {
  const entries = JSON.parse(readFileSync(join(root, '.cybermp', 'built.json'), 'utf8')) as Array<{
    name: string;
    owner: string;
  }>;
  return entries.map((entry) => `${entry.name}@${entry.owner}`);
}

it('adds final_redscripts as the first resource', async () => {
  const REDS_FIXTURE = redsProject('first');
  await buildProject(REDS_FIXTURE, {});
  expect(
    readResourceList(readFileSync(join(REDS_FIXTURE, 'server.toml'), 'utf8')).names[0],
  ).toBe('final_redscripts');
});

it('skips redscripts with --no-redscripts', async () => {
  const REDS_FIXTURE = redsProject('skip');
  await buildProject(REDS_FIXTURE, { noRedscripts: true });
  expect(existsSync(join(REDS_FIXTURE, 'resources/final_redscripts'))).toBe(false);
});

it('fails with a download hint when the core baseline is missing', async () => {
  const NO_CORE_FIXTURE = project('no-core', {
    redscripts: { platform: PLATFORM, baseline: 'core' },
  });
  addRedscriptAddon(NO_CORE_FIXTURE);
  useFakeCompiler(NO_CORE_FIXTURE);
  await expect(buildProject(NO_CORE_FIXTURE, {})).rejects.toThrowError(
    /redscripts\.baseline-missing.*cybermp download/,
  );
});

it('fails when reds exist but redscripts are disabled', async () => {
  const DISABLED_REDS_FIXTURE = project('disabled', {
    redscripts: { enabled: false, platform: PLATFORM, baseline: 'core' },
  });
  addRedscriptAddon(DISABLED_REDS_FIXTURE);
  await expect(buildProject(DISABLED_REDS_FIXTURE, {})).rejects.toThrowError(
    /redscripts\.disabled-with-sources/,
  );
});

it('registers the generated output in the ownership registry', async () => {
  const REDS_FIXTURE = redsProject('registry');
  await buildProject(REDS_FIXTURE, {});
  expect(registryOf(REDS_FIXTURE)).toContain('final_redscripts@redscripts');
});

it('registers the output when only the baseline is copied', async () => {
  // No addon ships `.reds`, so the stage only republishes the core baseline —
  // the directory is still the builder's, and must still be recorded.
  const BASELINE_ONLY_FIXTURE = project('baseline-only', {
    addons: { local: [] },
    redscripts: { platform: PLATFORM, baseline: 'core' },
  });
  writeCoreBaseline(BASELINE_ONLY_FIXTURE);

  await buildProject(BASELINE_ONLY_FIXTURE, {});
  expect(registryOf(BASELINE_ONLY_FIXTURE)).toContain('final_redscripts@redscripts');
  expect(existsSync(join(BASELINE_ONLY_FIXTURE, 'resources/final_redscripts'))).toBe(true);
});

it('removes a generated output when a later build turns redscripts off', async () => {
  const REDS_FIXTURE = redsProject('off');
  await buildProject(REDS_FIXTURE, {});
  expect(existsSync(join(REDS_FIXTURE, 'resources/final_redscripts/final.redscripts'))).toBe(true);

  // A filtered build sweeps only the addons it rebuilds, so removing the stale
  // copy here is the stage's own job, not the generic cleanup's.
  await buildProject(REDS_FIXTURE, { noRedscripts: true, filter: 'withreds' });

  expect(existsSync(join(REDS_FIXTURE, 'resources/final_redscripts'))).toBe(false);
  expect(registryOf(REDS_FIXTURE)).not.toContain('final_redscripts@redscripts');
  expect(
    readResourceList(readFileSync(join(REDS_FIXTURE, 'server.toml'), 'utf8')).names,
  ).not.toContain('final_redscripts');
});

it('removes a generated output when redscripts are disabled in the config', async () => {
  // A project with no `.reds` at all, so turning the stage off needs no source
  // changes: the output from the earlier build is the only thing to remove.
  const DISABLED_OFF = project('disabled-off', {
    addons: { local: [] },
    redscripts: { platform: PLATFORM, baseline: 'core' },
  });
  writeCoreBaseline(DISABLED_OFF);
  useFakeCompiler(DISABLED_OFF);
  await buildProject(DISABLED_OFF, {});
  expect(existsSync(join(DISABLED_OFF, 'resources/final_redscripts'))).toBe(true);

  writeFileSync(
    join(DISABLED_OFF, 'cybermp.config.json'),
    JSON.stringify({
      addons: { local: [] },
      redscripts: { enabled: false, platform: PLATFORM, baseline: 'core' },
    }),
  );
  await buildProject(DISABLED_OFF, {});

  expect(existsSync(join(DISABLED_OFF, 'resources/final_redscripts'))).toBe(false);
  expect(registryOf(DISABLED_OFF)).not.toContain('final_redscripts@redscripts');
});

it('refuses to overwrite a hand-written output directory', async () => {
  const REDS_FIXTURE = redsProject('not-owned');
  const dir = join(REDS_FIXTURE, 'resources/final_redscripts');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'resource.toml'), 'file = []\n');

  let message = '';
  try {
    await buildProject(REDS_FIXTURE, {});
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }

  expect(message).toMatch(/redscripts\.not-owned/);
  expect(message).toContain('final_redscripts');
  expect(message).toContain('redscripts.output');
  // The foreign directory is left exactly as it was.
  expect(readFileSync(join(dir, 'resource.toml'), 'utf8')).toBe('file = []\n');
});

it('leaves no empty output directory when the compile fails', async () => {
  const REDS_FIXTURE = redsProject('failed', 'fail');
  await expect(buildProject(REDS_FIXTURE, {})).rejects.toThrowError(
    /redscripts\.compile-failed/,
  );
  expect(existsSync(join(REDS_FIXTURE, 'resources/final_redscripts'))).toBe(false);
});

it('refuses an output name the project also uses as an addon', async () => {
  // `redscripts.output` renamed onto an addon: materialization owns that
  // directory, so publishing the compile there would destroy the addon copy.
  const CLASH_FIXTURE = project('clash', {
    redscripts: { platform: PLATFORM, baseline: 'core', output: 'withreds' },
  });
  addRedscriptAddon(CLASH_FIXTURE);

  await expect(buildProject(CLASH_FIXTURE, {})).rejects.toThrowError(
    /config\.bad-value.*redscripts\.output/,
  );
  // Refused before stage 2, so nothing was deleted and nothing materialized.
  expect(existsSync(join(CLASH_FIXTURE, 'resources'))).toBe(false);
});

it('keeps the addon when a skipped stage shares its name', async () => {
  // `--no-redscripts` is the escape hatch: nothing is written under the name,
  // so the clash is not an error, and the addon that owns the directory keeps
  // both its copy and its place in the list.
  const CLASH_OFF = project('clash-off', {
    redscripts: { platform: PLATFORM, baseline: 'core', output: 'withreds' },
  });
  addRedscriptAddon(CLASH_OFF);
  writeCoreBaseline(CLASH_OFF);
  useFakeCompiler(CLASH_OFF);

  await buildProject(CLASH_OFF, { noRedscripts: true });

  expect(
    readFileSync(join(CLASH_OFF, 'resources/withreds/resource.toml'), 'utf8'),
  ).toContain('./scripts/main.reds');
  const names = readResourceList(readFileSync(join(CLASH_OFF, 'server.toml'), 'utf8')).names;
  expect(names).toEqual(['withreds']);
  expect(names).not.toContain('final_redscripts');
  expect(existsSync(join(CLASH_OFF, 'resources/final_redscripts'))).toBe(false);
});

it('builds a source-free project without resolving a compiler', async () => {
  // Nothing to compile, so nothing may be downloaded: an offline baseline-only
  // build must not fail on a compiler it never runs. An unpinned version stands
  // in for "a compiler that cannot be resolved here", without any network.
  const NO_COMPILER = project('no-compiler', {
    addons: { local: [] },
    redscripts: { platform: PLATFORM, baseline: 'core', compilerVersion: '9.9.9' },
  });
  writeCoreBaseline(NO_COMPILER);
  delete process.env.CYBERMP_REDSCRIPT_COMPILER;

  await buildProject(NO_COMPILER, {});

  expect(readFileSync(join(NO_COMPILER, 'resources/final_redscripts/final.redscripts'))).toEqual(
    readFileSync(join(NO_COMPILER, '.cybermp/mp/linux/data/cybermp_core/files/final.redscripts')),
  );
  expect(existsSync(join(NO_COMPILER, '.cybermp/redscript-cli'))).toBe(false);
});

it('passes check right after a redscripts build', async () => {
  const REDS_FIXTURE = redsProject('check-ok');
  await buildProject(REDS_FIXTURE, {});

  const result = await checkProject(REDS_FIXTURE);

  expect(result.issues).toEqual([]);
  expect(result.ok).toBe(true);
});

it('reports the generated resource missing from server.toml', async () => {
  const REDS_FIXTURE = redsProject('check-stale');
  await buildProject(REDS_FIXTURE, {});
  // The list a build without the stage would have left.
  writeFileSync(join(REDS_FIXTURE, 'server.toml'), 'resources = ["withreds"]\n');

  const result = await checkProject(REDS_FIXTURE);

  expect(result.issues).toContainEqual(expect.objectContaining({ code: 'serverToml.stale' }));
});

it('accepts a list without the generated resource when redscripts are skipped', async () => {
  const REDS_FIXTURE = redsProject('check-skip');
  writeFileSync(join(REDS_FIXTURE, 'server.toml'), 'resources = ["withreds"]\n');

  const result = await checkProject(REDS_FIXTURE, { noRedscripts: true });

  expect(result.issues.filter((issue) => issue.code === 'serverToml.stale')).toEqual([]);
});

it('does not expect the generated resource when redscripts are disabled', async () => {
  const DISABLED_PROJECT = project('check-disabled', {
    addons: { local: [] },
    redscripts: { enabled: false, platform: PLATFORM, baseline: 'core' },
  });
  writeFileSync(join(DISABLED_PROJECT, 'server.toml'), 'resources = []\n');

  const result = await checkProject(DISABLED_PROJECT);

  expect(result.issues.filter((issue) => issue.code === 'serverToml.stale')).toEqual([]);
});

it('reports a clashing output name as a config error', async () => {
  // One code for one problem: `build` refuses the same project with
  // `config.bad-value`, so `check` must not dress it up as a stale list.
  const CLASH_PROJECT = project('check-clash', {
    redscripts: { platform: PLATFORM, baseline: 'core', output: 'withreds' },
  });
  addRedscriptAddon(CLASH_PROJECT);

  await expect(checkProject(CLASH_PROJECT)).rejects.toThrowError(
    /config\.bad-value.*redscripts\.output/,
  );

  // With the stage skipped the name is never written, so it is not a clash:
  // the same escape hatch the build offers.
  writeFileSync(join(CLASH_PROJECT, 'server.toml'), 'resources = ["withreds"]\n');
  const skipped = await checkProject(CLASH_PROJECT, { noRedscripts: true });
  expect(skipped.ok).toBe(true);
});
