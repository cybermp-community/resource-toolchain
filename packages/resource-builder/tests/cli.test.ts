/**
 * The `cybermp` CLI is a process contract, so these tests spawn it: what
 * matters is the exit code, which stream each line lands on, and the shape of
 * the output — not the internal functions. `dist/cli.js` is the published bin,
 * so the suite runs against what `npm i -g` would actually execute; build the
 * package before running it (`pnpm --dir packages/resource-builder build`).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureProjectRealmPackages } from './fixtures/realmLayout.js';
import { writeFakeBinary } from './fixtures/fakeBinary.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const PROJECT_BASIC = fileURLToPath(new URL('./fixtures/project-basic', import.meta.url));
const NPM_FIXTURE = fileURLToPath(new URL('./fixtures/project-npm', import.meta.url));
/** Preload that fakes a terminal and makes every inquirer prompt cancel. */
const CANCEL_LOADER = fileURLToPath(
  new URL('./fixtures/promptCancelLoader.mjs', import.meta.url),
);

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh writable copy of `project-basic`, removed at the end of the test. */
function copyProject(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-cli-${label}-`)));
  // `verbatimSymlinks` keeps the committed `alias-hud -> hud` link relative, so
  // the copy stays self-contained instead of pointing back at the fixture tree.
  cpSync(PROJECT_BASIC, dir, { recursive: true, verbatimSymlinks: true });
  // `project-basic` predates the realm split; the CLI checks the realm layout.
  ensureProjectRealmPackages(dir);
  created.push(dir);
  return dir;
}

/** Run the CLI with `args`; `cwd` lets a test rely on the directory default. */
function run(args: string[], cwd?: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync('node', [CLI, ...args], { encoding: 'utf8', cwd, env });
}

const active: ChildProcess[] = [];

afterEach(() => {
  for (const child of active.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

function spawnCli(args: string[], cwd: string) {
  const child = spawn('node', [CLI, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  active.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return {
    child,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    exit,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for the CLI');
}

/**
 * An empty project with the two files `create addon` needs — a manifest to take
 * the package name from and a config to append to.
 */
function tempProject(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-cli-${label}-`)));
  mkdirSync(join(dir, 'addons'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'night-city' })}\n`);
  writeFileSync(
    join(dir, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*'] } })}\n`,
  );
  created.push(dir);
  return dir;
}

describe('cybermp create addon', () => {
  it('scaffolds an addon already covered by addons.local', () => {
    const dir = tempProject('create');
    const r = run(['create', 'addon', 'hud', '--no-install', dir]);

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('created addon hud');
    expect(existsSync(join(dir, 'addons/hud/package.json'))).toBe(true);
    expect(existsSync(join(dir, 'addons/hud/client/package.json'))).toBe(true);
    const config = JSON.parse(readFileSync(join(dir, 'cybermp.config.json'), 'utf8')) as {
      addons: { local: string[] };
    };
    // `addons/*` already resolves the addon, so no literal entry is appended.
    expect(config.addons.local).toEqual(['addons/*']);
  });

  it('scaffolds the browser page named by --browser', () => {
    const dir = tempProject('create-browser');
    const r = run(['create', 'addon', 'hud', '--browser=vue', '--no-install', dir]);

    expect(r.status).toBe(0);
    expect(existsSync(join(dir, 'addons/hud/browser/package.json'))).toBe(true);
    expect(readFileSync(join(dir, 'addons/hud/browser/package.json'), 'utf8')).toContain('"vue"');
    expect(readFileSync(join(dir, 'addons/hud/resource.toml'), 'utf8')).toContain(
      'cef_url = "./browser/index.html"',
    );
  });

  it('exits 2 for an unknown browser flavor', () => {
    const dir = tempProject('create-browser-bad');
    const r = run(['create', 'addon', 'hud', '--browser=marko', '--no-install', dir]);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--browser=marko');
    expect(r.stderr).toContain('Usage:');
    expect(existsSync(join(dir, 'addons/hud'))).toBe(false);
  });

  it('exits 2 when --browser is passed to another command', () => {
    const dir = tempProject('create-browser-misplaced');
    const r = run(['build', '--browser=html', dir]);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--browser');
  });

  it('exits 2 for an invalid name and writes nothing', () => {
    const dir = tempProject('create-bad-name');
    const r = run(['create', 'addon', 'Hud!', '--no-install', dir]);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Usage:');
    expect(existsSync(join(dir, 'addons/Hud!'))).toBe(false);
  });

  it('exits 2 for a reserved name and writes nothing', () => {
    const dir = tempProject('create-reserved');
    const r = run(['create', 'addon', 'core', '--no-install', dir]);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('create.reserved-name');
    expect(r.stderr).toContain('Usage:');
    expect(existsSync(join(dir, 'addons/core'))).toBe(false);
  });

  it('exits 2 for a name another addon already uses', () => {
    const dir = tempProject('create-duplicate');
    mkdirSync(join(dir, 'addons', 'hud'), { recursive: true });
    writeFileSync(
      join(dir, 'addons/hud/package.json'),
      `${JSON.stringify({ name: 'taken-hud', cybermp: { resource: 'hud' } }, null, 2)}\n`,
    );
    writeFileSync(join(dir, 'addons/hud/resource.toml'), 'author = "taken"\n');

    const r = run(['create', 'addon', 'hud', '--no-install', dir]);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('create.duplicate-name');
    expect(r.stderr).toContain('Usage:');
  });
});

it('accepts the filter flag over the CLI', () => {
  const FILTER_FIXTURE = copyProject('filter');
  const r = run(['build', '--filter=hud'], FILTER_FIXTURE);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('hud');
});

it('fails a build whose filter names no addon', () => {
  const FILTER_FIXTURE = copyProject('unknown-filter');
  const r = run(['build', '--filter=ghost'], FILTER_FIXTURE);

  expect(r.status).toBe(1);
  expect(r.stderr).toContain('build.unknown-filter');
  expect(r.stderr).toContain('gamemode, hud');
  expect(existsSync(join(FILTER_FIXTURE, 'resources'))).toBe(false);
});

it('watch builds once and rebuilds an addon on save', async () => {
  const WATCH_FIXTURE = copyProject('watch');
  const watch = spawnCli(['build', '--watch'], WATCH_FIXTURE);

  try {
    await waitFor(() => watch.stderr.includes('watching 2 addons: gamemode, hud'));
    expect(watch.stdout).toContain('rebuilt 2 resources: gamemode, hud');

    const serverBefore = readFileSync(join(WATCH_FIXTURE, 'server.toml'));
    const source = join(WATCH_FIXTURE, 'addons/hud/client/src/index.ts');
    const temp = `${source}.tmp`;
    writeFileSync(temp, "console.log('hud client watched');\n");
    rmSync(source, { force: true });
    renameSync(temp, source);

    await waitFor(() => watch.stdout.includes('rebuilt 1 resource: hud'));
    expect(readFileSync(join(WATCH_FIXTURE, 'resources/hud/client.js'), 'utf8')).toContain(
      'hud client watched',
    );
    expect(readFileSync(join(WATCH_FIXTURE, 'server.toml'))).toEqual(serverBefore);

    if (process.platform === 'win32') {
      watch.child.kill();
      await watch.exit;
    } else {
      watch.child.kill('SIGINT');
      expect(await watch.exit).toBe(0);
    }
  } finally {
    if (watch.child.exitCode === null && watch.child.signalCode === null) watch.child.kill();
  }
}, 40000);

it('watch ignores --no-redscripts instead of deleting the generated resource', async () => {
  const WATCH_FIXTURE = copyProject('watch-no-redscripts');
  const generated = join(WATCH_FIXTURE, 'resources/final_redscripts');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'final.redscripts'), 'stale\n');
  mkdirSync(join(WATCH_FIXTURE, '.cybermp'), { recursive: true });
  writeFileSync(
    join(WATCH_FIXTURE, '.cybermp/built.json'),
    `${JSON.stringify([{ name: 'final_redscripts', owner: 'redscripts' }])}\n`,
  );

  const watch = spawnCli(['build', '--watch', '--no-redscripts'], WATCH_FIXTURE);
  try {
    await waitFor(() => watch.stderr.includes('watching 2 addons: gamemode, hud'));
    writeFileSync(
      join(WATCH_FIXTURE, 'addons/hud/client/src/index.ts'),
      "console.log('hud no-redscripts');\n",
    );
    await waitFor(() => watch.stdout.includes('rebuilt 1 resource: hud'));
    expect(existsSync(join(generated, 'final.redscripts'))).toBe(true);
  } finally {
    watch.child.kill();
    await watch.exit;
  }
}, 40000);

it('one-shot build accepts a filter list', () => {
  const FILTER_FIXTURE = copyProject('filter-list');
  const r = run(['build', '--filter=gamemode,hud'], FILTER_FIXTURE);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('gamemode');
  expect(r.stdout).toContain('hud');
});

it('rejects an empty --filter entry as a usage error', () => {
  const FILTER_FIXTURE = copyProject('filter-empty');
  const r = run(['build', '--filter=hud,'], FILTER_FIXTURE);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('--filter');
  expect(r.stderr).toContain('Usage:');
});

it('watch refuses a filter that names an npm addon', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-cli-watch-npm-')));
  created.push(dir);
  cpSync(NPM_FIXTURE, dir, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(dir, 'server.toml'), 'resources = []\n');

  const r = run(['build', '--watch', '--filter=hud'], dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('build.watch-target');
});

it('watch refuses a project with no local addons and no filter', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-cli-watch-empty-')));
  created.push(dir);
  cpSync(NPM_FIXTURE, dir, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(dir, 'server.toml'), 'resources = []\n');

  const r = run(['build', '--watch'], dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('build.watch-target');
});

it('exits 1 and prints the code when check finds a stale server.toml', () => {
  const STALE_FIXTURE = copyProject('stale');
  const r = run(['check'], STALE_FIXTURE);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('serverToml.stale');
});

it('expects the generated resource unless check is given --no-redscripts', () => {
  // Redscripts on (the fixture disables them), no `.reds` to compile: a build
  // would still write `final_redscripts` first, so the old list is stale —
  // until the flag says the build it mirrors skips the stage.
  const FIXTURE = copyProject('check-no-redscripts');
  writeFileSync(
    join(FIXTURE, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*'] } }, null, 2)}\n`,
  );
  writeFileSync(
    join(FIXTURE, 'server.toml'),
    'tcp_host = "0.0.0.0:7777"\n\nresources = ["gamemode", "hud"]\n',
  );

  const withoutFlag = run(['check'], FIXTURE);
  expect(withoutFlag.status).toBe(1);
  expect(withoutFlag.stderr).toContain('serverToml.stale');

  const withFlag = run(['check', '--no-redscripts'], FIXTURE);
  expect(withFlag.status).toBe(0);
  expect(withFlag.stderr).not.toContain('serverToml.stale');
});

it('reports a clashing redscripts output as a config error', () => {
  // The CI gate must fail the project for the real reason, not report a stale
  // list the user cannot fix by rebuilding.
  const FIXTURE = copyProject('check-clash');
  writeFileSync(
    join(FIXTURE, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*'] }, redscripts: { output: 'gamemode' } }, null, 2)}\n`,
  );

  const r = run(['check'], FIXTURE);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('config.bad-value');
});

it('wires --types through init and create addon', () => {
  // The library suite covers the pins; this is the flag's journey through
  // `parseArgs` — a flag declared everywhere but not parsed is a silent exit 2.
  const target = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-cli-init-')));
  created.push(target);

  const official = run(['init', 'official', '--types=official', '--no-install'], target);
  expect(official.status).toBe(0);
  const theOfficial = JSON.parse(
    readFileSync(join(target, 'official/addons/gamemode/client/package.json'), 'utf8'),
  ) as { devDependencies: Record<string, string> };
  expect(theOfficial.devDependencies['@cybermp/client-types']).toBeDefined();
  expect(theOfficial.devDependencies['@cybermp-community/client-types']).toBeUndefined();

  // The community set follows the gate: a blocked realm exits 1 with the way
  // out, an unblocked one scaffolds with the community packages.
  const blockedTable = JSON.parse(
    readFileSync(fileURLToPath(new URL('../templates/types.json', import.meta.url)), 'utf8'),
  ) as { blocked?: Record<string, string> };
  const community = run(['init', 'community', '--types=community', '--no-install'], target);
  if (blockedTable.blocked?.['client-types'] !== undefined) {
    expect(community.status).toBe(1);
    expect(community.stderr).toContain('types.blocked');
    expect(community.stderr).toContain('--types=official');
    expect(existsSync(join(target, 'community'))).toBe(false);
  } else {
    expect(community.status).toBe(0);
    const client = JSON.parse(
      readFileSync(join(target, 'community/addons/gamemode/client/package.json'), 'utf8'),
    ) as { devDependencies: Record<string, string> };
    expect(client.devDependencies['@cybermp-community/client-types']).toBeDefined();
  }

  const addon = run(
    ['create', 'addon', 'hud', 'official', '--types=official', '--no-install'],
    target,
  );
  expect(addon.status).toBe(0);
  const hudPackage = JSON.parse(
    readFileSync(join(target, 'official/addons/hud/server/package.json'), 'utf8'),
  ) as { devDependencies: Record<string, string> };
  expect(hudPackage.devDependencies['@cybermp/server-types']).toBeDefined();
});

it('wires --ship-types through init and create addon', () => {
  // Parsed, allowed per command, and carried into the answers: a flag declared
  // in one place and not the other is a silent exit 2 on a real run.
  const target = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-cli-ship-')));
  created.push(target);

  const app = run(['init', 'app', '--ship-types', '--no-install'], target);
  expect(app.status).toBe(0);
  expect(existsSync(join(target, 'app/addons/gamemode/types/index.d.ts'))).toBe(true);
  // Without the install the emit cannot run, so the next steps carry it.
  expect(app.stdout).toContain('types:emit');

  const addon = run(
    ['create', 'addon', 'hud', 'app', '--ship-types', '--no-install'],
    target,
  );
  expect(addon.status).toBe(0);
  expect(existsSync(join(target, 'app/addons/hud/types/index.d.ts'))).toBe(true);
  expect(existsSync(join(target, 'app/addons/hud/shared/tsconfig.build.json'))).toBe(true);
  expect(addon.stderr).toContain('types:emit');
});

it('wires --browser and --no-browser through init', () => {
  const target = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-cli-init-browser-')));
  created.push(target);

  const vue = run(['init', 'vue-project', '--browser=vue', '--no-install'], target);
  expect(vue.status).toBe(0);
  expect(
    readFileSync(join(target, 'vue-project/addons/gamemode/browser/package.json'), 'utf8'),
  ).toContain('"vue"');
  expect(
    readFileSync(join(target, 'vue-project/addons/gamemode/resource.toml'), 'utf8'),
  ).toContain('cef_url');

  const plain = run(['init', 'plain', '--no-browser', '--no-install'], target);
  expect(plain.status).toBe(0);
  expect(existsSync(join(target, 'plain/addons/gamemode/browser'))).toBe(false);
  expect(
    readFileSync(join(target, 'plain/addons/gamemode/resource.toml'), 'utf8'),
  ).not.toContain('cef_url');
});

describe('cybermp prompts', () => {
  it('accepts --yes and --no-input on a command that never prompts', () => {
    const dir = tempProject('global-flags');
    const r = run(['list', '--yes', '--no-input', dir]);

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('no addons installed');
  });

  it('exits 2 and writes nothing for a missing addon name without a terminal', () => {
    const dir = tempProject('create-no-name');
    const r = run(['create', 'addon', '--no-install'], dir);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('create.bad-name');
    expect(r.stderr).toContain('Usage:');
    expect(readdirSync(join(dir, 'addons'))).toEqual([]);
  });

  it('--no-input does not invent the missing addon name', () => {
    const dir = tempProject('create-no-input');
    const r = run(['create', 'addon', '--no-install', '--no-input'], dir);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('needs a name');
    expect(readdirSync(join(dir, 'addons'))).toEqual([]);
  });

  it('--yes accepts the defaults but still requires the addon name', () => {
    const dir = tempProject('create-yes');
    const r = run(['create', 'addon', '--no-install', '--yes'], dir);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('create.bad-name');
    expect(readdirSync(join(dir, 'addons'))).toEqual([]);
  });

  it('exits 130 and writes nothing when a prompt is cancelled', () => {
    const target = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-cli-cancel-')));
    created.push(target);

    const r = spawnSync(
      'node',
      // `--no-deprecation`: `module.register` is deprecated on newer Node, and
      // its warning would otherwise be the only thing on the empty stderr.
      ['--no-deprecation', '--import', pathToFileURL(CANCEL_LOADER).href, CLI, 'init', 'cancelled', '--no-install'],
      { cwd: target, encoding: 'utf8' },
    );

    expect(
      r.status,
      `status=${String(r.status)} stdout=${r.stdout} stderr=${r.stderr}`,
    ).toBe(130);
    expect(r.stderr).toBe('');
    expect(existsSync(join(target, 'cancelled'))).toBe(false);
  });
});

describe('cybermp progress flags', () => {
  it('writes plain milestones to stderr and keeps the stdout summary', () => {
    const dir = copyProject('progress-plain');
    const r = run(['build', '--progress=plain'], dir);

    expect(r.status).toBe(0);
    expect(r.stdout).toBe('built 2 resources: gamemode, hud\n');
    expect(r.stderr).toContain('resolved 2 addons');
    expect(r.stderr).toMatch(/\[1\/2\] gamemode: materialize/);
    expect(r.stderr).toMatch(/\[1\/2\] gamemode: client/);
    expect(r.stderr).toMatch(/\[1\/2\] gamemode: server/);
    expect(r.stderr).toContain('redscripts');
    expect(r.stderr).toContain('server.toml');
  });

  it('keeps auto mode silent when stderr is not a terminal', () => {
    const dir = copyProject('progress-auto');
    const r = run(['build', '--progress=auto'], dir);

    expect(r.status).toBe(0);
    expect(r.stdout).toBe('built 2 resources: gamemode, hud\n');
    expect(r.stderr).toBe('');
  });

  it('treats --quiet as --progress=off and lets it win', () => {
    const dir = copyProject('progress-quiet');
    const r = run(['build', '--progress=plain', '--quiet'], dir);

    expect(r.status).toBe(0);
    expect(r.stdout).toBe('built 2 resources: gamemode, hud\n');
    expect(r.stderr).toBe('');
  });

  it('check accepts the flags but never creates a reporter', () => {
    const dir = copyProject('progress-check');
    const r = run(['check', '--progress=plain', '--verbose'], dir);

    expect(r.stderr).not.toMatch(/\[1\/2\]|resolving|resolved \d+ addons/);
    expect(r.stderr).toContain('serverToml.stale');
  });

  it('exits 2 for an unknown --progress mode', () => {
    const r = run(['build', '--progress=noisy']);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--progress=noisy');
    expect(r.stderr).toContain('auto, plain, off');
  });
});

describe('cybermp pack', () => {
  it('packs a source addon and prints where it landed', () => {
    const dir = copyProject('pack');

    const r = run(['pack', 'hud'], dir);

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(
      /^staged hud into .* \(not verified for publication; rerun with --tarball for a verified archive\)\n$/,
    );
    const pkg = JSON.parse(
      readFileSync(join(dir, '.cybermp/pack/hud/package.json'), 'utf8'),
    ) as { cybermp: unknown; files: string[] };
    expect(pkg.cybermp).toEqual({ resource: 'hud', requires: ['gamemode'], build: false });
    expect(pkg.files).toContain('client.js');
  });

  it('prints the package and writes nothing with --dry-run', () => {
    const dir = copyProject('pack-dry');

    const r = run(['pack', 'hud', '--dry-run'], dir);

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('would pack hud into');
    expect(r.stdout).toContain('"build": false');
    expect(r.stdout).toContain('client.js');
    expect(existsSync(join(dir, '.cybermp/pack/hud'))).toBe(false);
  });

  it('exits 2 for a missing addon name', () => {
    const dir = copyProject('pack-no-name');

    const r = run(['pack'], dir);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Usage:');
  });

  it('exits 2 for --dry-run with --tarball', () => {
    const dir = copyProject('pack-both');

    const r = run(['pack', 'hud', '--dry-run', '--tarball'], dir);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--dry-run');
  });

  it('exits 1 and leaves an unrelated directory untouched', () => {
    const dir = copyProject('pack-unowned');
    const out = join(dir, 'unrelated');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'package.json'), '{"name":"unrelated"}\n');
    writeFileSync(join(out, 'keep.txt'), 'keep me\n');

    const r = run(['pack', 'hud', '--out=unrelated'], dir);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('pack.out-exists');
    expect(readFileSync(join(out, 'keep.txt'), 'utf8')).toBe('keep me\n');
    expect(existsSync(join(out, 'client.js'))).toBe(false);
  });

  it('exits 1 and leaves the source addon untouched when --out names it', () => {
    const dir = copyProject('pack-source');
    const addon = join(dir, 'addons', 'hud');

    const r = run(['pack', 'hud', '--out=addons/hud'], dir);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('pack.bad-out');
    expect(existsSync(join(addon, 'resource.toml'))).toBe(true);
    expect(existsSync(join(addon, 'client', 'src', 'index.ts'))).toBe(true);
  });

  it.each(['--progress=auto', '--progress=plain', '--quiet'])('streams verbose tarball output with %s', (progressFlag) => {
    const dir = copyProject('pack-verbose');
    const bin = join(dir, 'bin');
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
  process.stdout.write(JSON.stringify([{ files: files.map((file) => ({ path: file, size: 1, mode: 420 })), filename: name }]));
  process.exit(0);
}
process.stdout.write('shim-pack-out\\n');
process.stderr.write('shim-pack-err');
const destination = args.find((arg) => arg.startsWith('--pack-destination='));
const out = destination === undefined ? '.' : destination.slice('--pack-destination='.length);
c({ gzip: true, file: path.join(out, name), cwd: process.cwd() }, files);
`,
    );

    const env = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    };
    const r = run(['pack', 'hud', '--tarball', '--verbose', progressFlag], dir, env);

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(
      /^packed hud into .* \(tarball .*cybermp-fixtures-hud-1\.1\.0\.tgz, verified for publication\)\n$/,
    );
    expect(r.stderr).toContain('shim-pack-out\n');
    expect(r.stderr).toContain('shim-pack-err\n');
    expect(r.stderr).not.toContain('shim-dry-out');
  });
});

describe('cybermp usage errors', () => {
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
    const r = run(['build', '--wat']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--wat');
  });

  it('exits 2 on a surplus positional', () => {
    expect(run(['check', 'a', 'b']).status).toBe(2);
  });

  it('prints help and exits 0 for --help', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage:');
    expect(r.stdout).toContain('build [dir]');
    expect(r.stdout).toContain('--browser=<html|react|vue|svelte>');
    expect(r.stdout).toContain('--yes');
    expect(r.stdout).toContain('--no-input');
    // Progress flags are documented per command, not as universal.
    expect(r.stdout).toContain('`build` and `download` report progress');
    expect(r.stdout).toContain('`check` ignores the flags');
    // Plain `pack` output is staging; only the verified archive is publishable.
    expect(r.stdout).toContain('not verified for publication');
    expect(r.stdout).toContain('verified artifact');
  });
});
