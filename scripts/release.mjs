#!/usr/bin/env node
/**
 * Lockstep release for the two published packages.
 *
 * `@cybermp-community/resource-builder` depends on `@cybermp-community/addon`
 * through the workspace protocol, so the pair only makes sense at one shared
 * version. This script moves both to `<version>`, publishes the addon first,
 * then the builder — a builder published against an addon the registry does not
 * have yet would resolve to nothing on install.
 *
 * Order of operations, because a release must not half-happen:
 *
 * 1. preflight — everything that can be checked is checked before a byte is
 *    written or uploaded: a clean tree on a branch with a configured identity,
 *    the version is new and greater than the current one, neither package is
 *    published at it, the tag is free, the builder still depends on the addon
 *    through `workspace:`, and the registry answers `npm whoami`;
 * 2. gate — `pnpm -r build` then `pnpm -r test`, so a broken package fails
 *    before the first upload rather than after the addon is already out;
 * 3. bump — both `package.json` versions and the pnpm lockfile, as one change;
 * 4. publish — addon, then builder, both at the same version;
 * 5. record — commit the bump (`chore(release): v<version>`) and tag it.
 *
 * A failure in steps 1–3 writes nothing; a failure during the bump is rolled
 * back from the in-memory copies; a failure after the addon is published says
 * exactly what is out and leaves the tree as it is, so the state is visible
 * instead of guessed at. Nothing is ever tagged before both packages are
 * uploaded.
 *
 * `--resume` finishes a release that was interrupted: both packages are
 * expected to be bumped already, each package that the registry does not serve
 * yet is published, and the tag is created once both uploads are done. It is
 * what a failed run points at, because a published version can never be
 * unpublished.
 *
 * Usage:
 *   node scripts/release.mjs <version> [--tag=<dist-tag>] [--registry=<url>]
 *                            [--trusted] [--resume] [--dry-run] [--push]
 *
 * Exit codes: `0` released (or a dry run that passed), `1` a step failed, `2`
 * a bad invocation.
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root: this file lives in `<root>/scripts`. */
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** The two packages, in publish order. */
const ADDON = {
  name: '@cybermp-community/addon',
  dir: join(ROOT, 'packages', 'addon'),
};
const BUILDER = {
  name: '@cybermp-community/resource-builder',
  dir: join(ROOT, 'packages', 'resource-builder'),
};

/** The lockfile the bump keeps in step with both `package.json` files. */
const LOCKFILE = join(ROOT, 'pnpm-lock.yaml');

/** A version this script accepts: `x.y.z`, optionally with a prerelease. */
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Per-call timeout for the `npm view` probes: a registry that accepts the
 * connection and then hangs must not block a release forever.
 */
const REGISTRY_PROBE_TIMEOUT_MS = 15_000;

const IS_WINDOWS = process.platform === 'win32';

const USAGE = `release: publish both packages at one version

Usage:
  node scripts/release.mjs <version> [options]

Options:
  --tag=<dist-tag>     npm dist-tag to publish under (default: latest)
  --registry=<url>     registry to publish to (default: the npm config one)
  --resume             finish an interrupted release: skip the packages the
                       registry already serves, then tag
  --no-publish         bump, commit and tag without publishing to the registry:
                       a release prepared ahead of the first npm publish
  --trusted            publish with the npm trusted publisher (GitHub OIDC):
                       no token and no 'npm login', needs 'id-token: write'
  --dry-run            check everything, print the plan, write and publish nothing
  --push               push the release commit and tag to origin
  -h, --help           show this help

Exit codes:
  0  released (or a dry run that passed)
  1  a step failed
  2  bad invocation
`;

/** A bad invocation: reported with the usage line, exit 2. */
class UsageError extends Error {}

/** A step that failed: reported as-is, exit 1. */
class ReleaseError extends Error {}

function log(message = '') {
  process.stdout.write(`${message}\n`);
}

function step(message) {
  log(`\n▸ ${message}`);
}

/** Run a command, inheriting stdio, and fail the release on a non-zero exit. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: process.env,
    stdio: options.capture === true ? 'pipe' : 'inherit',
    encoding: 'utf8',
    shell: IS_WINDOWS,
    timeout: options.timeout,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (result.error !== undefined) {
    // A probe killed by its timeout is a failure of that call, not of the
    // release: the registry simply had nothing to say in time.
    if (options.tolerateTimeout === true && result.error.code === 'ETIMEDOUT') {
      return { status: result.status, stdout, stderr: `${stderr}${result.error.message}\n` };
    }
    throw new ReleaseError(`cannot run \`${command}\`: ${result.error.message}`);
  }
  if (result.status !== 0 && options.allowFailure !== true) {
    const detail = `${stdout}${stderr}`.trim();
    throw new ReleaseError(
      `\`${command} ${args.join(' ')}\` exited ${result.status}${detail === '' ? '' : `:\n${detail}`}`,
    );
  }
  return { status: result.status, stdout, stderr };
}

/** Run a command and return its trimmed stdout, or `undefined` on a non-zero exit. */
function capture(command, args) {
  const result = run(command, args, { capture: true, allowFailure: true });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new ReleaseError(`cannot read \`${path}\`: ${error.message}`);
  }
}

/** Write a manifest back the way the repository formats them. */
function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Compare two versions the way semver orders them: core numbers first, then a
 * prerelease below its release and identifiers numerically where they are
 * numeric.
 */
function compareVersions(a, b) {
  const core = (version) => version.split('-')[0].split('.').map(Number);
  const left = core(a);
  const right = core(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  const prerelease = (version) => {
    const at = version.indexOf('-');
    return at === -1 ? undefined : version.slice(at + 1).split('.');
  };
  const x = prerelease(a);
  const y = prerelease(b);
  if (x === undefined || y === undefined) {
    if (x === undefined && y === undefined) return 0;
    return x === undefined ? 1 : -1;
  }
  for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
    const [one, two] = [x[index], y[index]];
    if (one === undefined) return -1;
    if (two === undefined) return 1;
    const [oneNumber, twoNumber] = [Number(one), Number(two)];
    const oneNumeric = Number.isInteger(oneNumber) && String(oneNumber) === one;
    const twoNumeric = Number.isInteger(twoNumber) && String(twoNumber) === two;
    if (oneNumeric && twoNumeric) {
      if (oneNumber !== twoNumber) return oneNumber < twoNumber ? -1 : 1;
    } else if (oneNumeric !== twoNumeric) {
      return oneNumeric ? -1 : 1;
    } else if (one !== two) {
      return one < two ? -1 : 1;
    }
  }
  return 0;
}

/** The command line, parsed; a bad flag is a usage error. */
function parseArguments(argv) {
  const options = {
    version: undefined,
    tag: 'latest',
    registry: undefined,
    resume: false,
    dryRun: false,
    push: false,
    publish: true,
    // `npm publish` trades a GitHub OIDC token for a short-lived registry
    // credential when a trusted publisher is configured for the package, so
    // nothing has to be stored or logged in. GitHub exports this variable for
    // a job with `id-token: write`.
    trusted: process.env.ACTIONS_ID_TOKEN_REQUEST_URL !== undefined,
    provenance: process.env.ACTIONS_ID_TOKEN_REQUEST_URL !== undefined,
  };
  for (const argument of argv) {
    if (argument === '--dry-run') options.dryRun = true;
    else if (argument === '--resume') options.resume = true;
    else if (argument === '--no-publish') options.publish = false;
    else if (argument === '--trusted') {
      options.trusted = true;
      options.provenance = true;
    }
    else if (argument === '--push') options.push = true;
    else if (argument === '-h' || argument === '--help') options.help = true;
    else if (argument.startsWith('--tag=')) options.tag = argument.slice('--tag='.length);
    else if (argument.startsWith('--registry=')) options.registry = argument.slice('--registry='.length);
    else if (argument.startsWith('-')) {
      throw new UsageError(`unknown option \`${argument}\``);
    } else if (options.version === undefined) {
      options.version = argument;
    } else {
      throw new UsageError(`one version, not \`${options.version}\` and \`${argument}\``);
    }
  }

  if (options.version === undefined) {
    if (options.help === true) return options;
    throw new UsageError('a version is required, e.g. `node scripts/release.mjs 0.1.0`');
  }
  if (!VERSION_PATTERN.test(options.version)) {
    throw new UsageError(
      `\`${options.version}\` is not a version: use \`<major>.<minor>.<patch>\` ` +
        '(optionally with a prerelease), without a leading `v`',
    );
  }
  if (options.tag === '' || options.tag.startsWith('-')) {
    throw new UsageError('`--tag` needs a dist-tag name, e.g. `latest` or `next`');
  }
  return options;
}

/** The git branch the release commits onto; a detached HEAD is not releasable. */
function currentBranch() {
  const branch = capture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === undefined || branch === 'HEAD') {
    throw new ReleaseError('HEAD is detached; check out the release branch first');
  }
  return branch;
}

/** Everything that can be refused before a write or an upload. */
function preflight(options) {
  step('Preflight');

  const top = capture('git', ['rev-parse', '--show-toplevel']);
  if (top === undefined || realpathSync(top) !== realpathSync(ROOT)) {
    throw new ReleaseError(`run this script from the repository at \`${ROOT}\``);
  }
  const branch = currentBranch();
  log(`  branch        ${branch}`);

  for (const command of ['git', 'npm', 'pnpm']) {
    const version = capture(command, ['--version']);
    if (version === undefined) throw new ReleaseError(`\`${command}\` is not on PATH`);
    log(`  ${command.padEnd(12)} ${version.split('\n')[0]}`);
  }

  const dirty = capture('git', ['status', '--porcelain']);
  if (dirty === undefined) throw new ReleaseError('cannot read `git status`');
  if (dirty !== '') {
    throw new ReleaseError(
      `the working tree is not clean:\n${dirty}\ncommit or stash these changes first`,
    );
  }

  const addonManifestPath = join(ADDON.dir, 'package.json');
  const builderManifestPath = join(BUILDER.dir, 'package.json');
  const addonManifest = readJson(addonManifestPath);
  const builderManifest = readJson(builderManifestPath);

  if (addonManifest.name !== ADDON.name || builderManifest.name !== BUILDER.name) {
    throw new ReleaseError(
      `expected \`${ADDON.name}\` and \`${BUILDER.name}\`, found ` +
        `\`${addonManifest.name}\` and \`${builderManifest.name}\``,
    );
  }
  if (addonManifest.version !== builderManifest.version) {
    throw new ReleaseError(
      `the packages are not in lockstep: ${ADDON.name} is ${addonManifest.version}, ` +
        `${BUILDER.name} is ${builderManifest.version}`,
    );
  }
  const current = addonManifest.version;
  log(`  version       ${current} -> ${options.version}`);

  if (!options.resume) {
    if (options.version === current) {
      throw new ReleaseError(
        `both packages are already at ${current}; pass \`--resume\` to finish a release ` +
          'whose addon is published and whose builder is not',
      );
    }
    if (compareVersions(options.version, current) <= 0) {
      throw new ReleaseError(
        `${options.version} does not come after the current ${current}; ` +
          'a release only moves forward',
      );
    }
  } else if (options.version !== current) {
    throw new ReleaseError(
      `\`--resume\` expects both packages already bumped to ${options.version}, ` +
        `but they are at ${current}`,
    );
  }

  const workspaceSpec = builderManifest.dependencies?.[ADDON.name];
  if (typeof workspaceSpec !== 'string' || !workspaceSpec.startsWith('workspace:')) {
    throw new ReleaseError(
      `${BUILDER.name} must depend on ${ADDON.name} through \`workspace:\` so the publish ` +
        `rewrites it to the released version; it depends on \`${String(workspaceSpec)}\``,
    );
  }
  log(`  dependency    ${ADDON.name}@${workspaceSpec}`);

  const identity = capture('git', ['config', 'user.email']);
  if (identity === undefined || identity === '') {
    throw new ReleaseError('git has no `user.email`; set one so the release commit can be made');
  }

  const tag = `v${options.version}`;
  if (capture('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]) !== undefined) {
    // A release prepared with `--no-publish` is already tagged; its publish run
    // must be able to finish rather than stop at its own tag.
    if (!(options.resume && tagAtHead(tag))) {
      throw new ReleaseError(`tag \`${tag}\` already exists`);
    }
    log(`  tag           ${tag} exists at HEAD; the publish run keeps it`);
  }

  // `--no-publish` prepares a release (bump, commit, tag) without touching a
  // registry: no registry to resolve, no auth, no published-version checks.
  const registry = options.publish
    ? (options.registry ??
      process.env.NPM_CONFIG_REGISTRY ??
      capture('npm', ['config', 'get', 'registry']))
    : '(none: --no-publish)';
  if (options.publish && (registry === undefined || registry === '')) {
    throw new ReleaseError('cannot tell which registry to publish to; pass `--registry=<url>`');
  }
  // Everything after this point publishes with the registry the preflight
  // verified, whatever its source (flag, environment, npm config).
  options.registry = registry;
  log(`  registry      ${registry}`);

  const addonPublished = options.publish ? isPublished(ADDON.name, options.version, registry) : false;
  const builderPublished = options.publish
    ? isPublished(BUILDER.name, options.version, registry)
    : false;
  if (options.publish) {
    log(
      `  published     ${ADDON.name}: ${addonPublished ? 'yes' : 'no'}, ` +
        `${BUILDER.name}: ${builderPublished ? 'yes' : 'no'}`,
    );
  } else {
    log('  publishing    skipped (`--no-publish`)');
  }
  if (options.publish && !options.resume) {
    if (addonPublished) {
      throw new ReleaseError(
        `${ADDON.name}@${options.version} is already published; if this is the retry of an ` +
          'interrupted release, pass `--resume`',
      );
    }
    if (builderPublished) {
      throw new ReleaseError(`${BUILDER.name}@${options.version} is already published`);
    }
  }

  if (!options.publish) {
    log('  auth          (not needed: nothing is published)');
  } else if (options.trusted) {
    // The credential is minted from the job's OIDC token at publish time;
    // there is nothing to log in to and `npm whoami` would fail.
    log('  auth          trusted publisher (GitHub OIDC)');
  } else if (!options.dryRun) {
    if (capture('npm', ['whoami', '--registry', registry]) === undefined) {
      throw new ReleaseError(
        `not authenticated against ${registry}: run \`npm login\`, or export ` +
          '`NODE_AUTH_TOKEN` for a token-based `.npmrc`',
      );
    }
  } else {
    log('  auth          (dry run: skipped `npm whoami`)');
  }

  return {
    current,
    registry,
    tag,
    addonManifestPath,
    builderManifestPath,
    addonPublished,
    builderPublished,
  };
}

/** Whether the registry serves `name@version`. */
function isPublished(name, version, registry) {
  const result = run('npm', ['view', `${name}@${version}`, 'version', '--registry', registry], {
    capture: true,
    allowFailure: true,
    timeout: REGISTRY_PROBE_TIMEOUT_MS,
    tolerateTimeout: true,
  });
  return result.status === 0 && result.stdout.trim() === version;
}

/**
 * Publish one workspace package at the version its manifest now carries.
 *
 * `npm publish` is the client that can exchange a GitHub OIDC token for a
 * registry credential, which is how a release runs without a stored token; it
 * does not understand the `workspace:` protocol, so a package that still points
 * at a sibling through it is published from a temporary copy with that spec
 * turned into the exact version — what `pnpm publish` does implicitly.
 */
function publish(pkg, options) {
  step(`Publishing ${pkg.name}@${options.version}`);
  const staged = stageForNpm(pkg, options.version);
  const args = [
    'publish',
    '--access',
    'public',
    '--tag',
    options.tag,
    '--registry',
    options.registry,
    // The build and the tests already ran, on the real tree with its
    // `node_modules`; `prepublishOnly` in a staged copy has neither and would
    // fail for the wrong reason.
    '--ignore-scripts',
  ];
  if (options.provenance) args.push('--provenance');
  try {
    run('npm', args, { cwd: staged ?? pkg.dir });
  } finally {
    if (staged !== undefined) rmSync(staged, { recursive: true, force: true });
  }
}

/**
 * A copy of `pkg.dir` whose sibling dependencies are pinned to `version`, or
 * `undefined` when the manifest has nothing to rewrite and the package can be
 * published in place. `node_modules` never ships, so it is not copied.
 */
function stageForNpm(pkg, version) {
  const manifest = readJson(join(pkg.dir, 'package.json'));
  const dependencies = manifest.dependencies ?? {};
  const workspace = Object.entries(dependencies).filter(([, spec]) =>
    `${spec}`.startsWith('workspace:'),
  );
  if (workspace.length === 0) return undefined;

  const staged = mkdtempSync(join(tmpdir(), 'cybermp-publish-'));
  for (const entry of readdirSync(pkg.dir)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    cpSync(join(pkg.dir, entry), join(staged, entry), { recursive: true });
  }
  for (const [name] of workspace) dependencies[name] = version;
  writeJson(join(staged, 'package.json'), manifest);
  log(`  staged a copy with ${workspace.map(([name]) => name).join(', ')} pinned to ${version}`);
  return staged;
}

/**
 * Read the dependencies of the published builder once and check the sibling
 * spec. A registry that does not serve the version yet is not a failure: the
 * upload succeeded, propagation is somebody else's clock, and the check only
 * matters when a manifest is readable and wrong.
 */
function verifyPublishedDependency(version, registry) {
  const raw = capture('npm', [
    'view',
    `${BUILDER.name}@${version}`,
    'dependencies',
    '--json',
    '--registry',
    registry,
  ]);
  if (raw === undefined) {
    log(`  the registry does not serve ${BUILDER.name}@${version} yet; ` +
      'the dependency check is left to the next run');
    return;
  }
  let dependencies;
  try {
    dependencies = JSON.parse(raw);
  } catch (error) {
    throw new ReleaseError(`the registry returned unreadable dependencies: ${error.message}`);
  }
  const spec = `${dependencies?.[ADDON.name] ?? ''}`;
  if (!spec.includes(version)) {
    throw new ReleaseError(
      `${BUILDER.name}@${version} was published depending on ${ADDON.name}@"${spec}", ` +
        `not on ${version}; the workspace rewrite did not happen`,
    );
  }
  log(`  depends on ${ADDON.name}@"${spec}"`);
}

/** Commit the bump and tag it; the tag never exists before both publishes do. */
function record(tag, manifests) {
  const dirty = run('git', ['status', '--porcelain'], { capture: true }).stdout.trim();
  if (dirty !== '') {
    step('Committing the version bump');
    run('git', ['add', manifests.addonManifestPath, manifests.builderManifestPath, LOCKFILE]);
    run('git', ['commit', '-m', `chore(release): ${tag}`]);
  } else {
    log('\n  the bump is already committed; tagging it');
  }
  if (tagAtHead(tag)) {
    // A release prepared without publishing (`--no-publish`) is tagged already;
    // the later publish run must not fail on its own tag.
    log(`  ${tag} already points at HEAD; keeping it`);
    return;
  }
  step(`Tagging ${tag}`);
  run('git', ['tag', '-a', tag, '-m', tag]);
}

/** True when `tag` exists and points at the current commit. */
function tagAtHead(tag) {
  const tagged = capture('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
  if (tagged === undefined) return false;
  const head = capture('git', ['rev-parse', 'HEAD']);
  return tagged === head;
}

function push(branch, tag) {
  step(`Pushing ${branch} and ${tag}`);
  run('git', ['push', 'origin', `HEAD:refs/heads/${branch}`]);
  run('git', ['push', 'origin', `refs/tags/${tag}`]);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help === true) {
    process.stdout.write(USAGE);
    return;
  }
  const state = preflight(options);

  step('Build and test');
  run('pnpm', ['-r', 'build']);
  run('pnpm', ['-r', 'test']);

  if (options.dryRun) {
    log('\nDry run: nothing was written and nothing was published. It would have run:');
    if (!options.resume) {
      log(`  write ${ADDON.name} and ${BUILDER.name} version ${options.version}`);
      log('  pnpm install --lockfile-only --ignore-scripts');
    }
    if (state.addonPublished) {
      log(`  skip publishing ${ADDON.name}@${options.version}: already published`);
    } else {
      log(`  (cd packages/addon && npm publish --access public --tag ${options.tag})`);
    }
    if (state.builderPublished) {
      log(`  skip publishing ${BUILDER.name}@${options.version}: already published`);
    } else {
      log(
        `  (cd packages/resource-builder && npm publish --access public --tag ${options.tag})` +
          `${options.trusted ? ', with the OIDC credential' : ''}`,
      );
    }
    log(`  verify ${BUILDER.name}@${options.version} depends on ${ADDON.name}@${options.version}`);
    log(`  git commit -m "chore(release): v${options.version}" (when the bump is uncommitted)`);
    log(`  git tag -a v${options.version}`);
    if (options.push) log('  git push origin HEAD and the tag');
    return;
  }

  // Rollback data: the exact bytes of every file the bump touches.
  const backups = new Map([
    [state.addonManifestPath, readFileSync(state.addonManifestPath, 'utf8')],
    [state.builderManifestPath, readFileSync(state.builderManifestPath, 'utf8')],
    [LOCKFILE, readFileSync(LOCKFILE, 'utf8')],
  ]);
  const restore = () => {
    for (const [path, text] of backups) writeFileSync(path, text);
  };

  const published = [];
  let committed = false;
  try {
    if (!options.resume) {
      step('Bumping both packages in lockstep');
      for (const path of [state.addonManifestPath, state.builderManifestPath]) {
        const manifest = readJson(path);
        manifest.version = options.version;
        writeJson(path, manifest);
      }
      run('pnpm', ['install', '--lockfile-only', '--ignore-scripts']);
      log(`  ${ADDON.name} and ${BUILDER.name} are at ${options.version}`);
    }

    if (!options.publish) {
      log('\n  skipping both publishes (`--no-publish`); the tag still records the version');
    } else {
      if (!state.addonPublished) {
        publish(ADDON, options);
        published.push(`${ADDON.name}@${options.version}`);
      } else {
        log(`\n  ${ADDON.name}@${options.version} is already published; skipping`);
      }

      if (!state.builderPublished) {
        publish(BUILDER, options);
        published.push(`${BUILDER.name}@${options.version}`);
      } else {
        log(`  ${BUILDER.name}@${options.version} is already published; skipping`);
      }
      verifyPublishedDependency(options.version, options.registry);
    }

    record(state.tag, state);
    committed = true;
    if (options.push) push(currentBranch(), state.tag);

    step(`Released ${state.tag}`);
    if (!options.publish) {
      log('  nothing was published to a registry; run the release again with the same');
      log('  version once a token is available (the tag is kept when it points at HEAD)');
    }
    log(`  ${ADDON.name}@${options.version}`);
    log(`  ${BUILDER.name}@${options.version}`);
    if (!options.push) {
      log(`\n  push when ready: git push origin HEAD && git push origin refs/tags/${state.tag}`);
    }
  } catch (error) {
    if (!committed) {
      if (published.length === 0) {
        restore();
        log('\nNothing was published; the version bump was rolled back.');
      } else {
        // A published version cannot be withdrawn, so the bump stays and is
        // committed: `--resume` requires a clean tree at the target version.
        try {
          const dirty = run('git', ['status', '--porcelain'], { capture: true }).stdout.trim();
          if (dirty !== '') {
            run('git', [
              'add',
              state.addonManifestPath,
              state.builderManifestPath,
              LOCKFILE,
            ]);
            run('git', ['commit', '-m', `chore(release): ${state.tag}`]);
            log('\nThe version bump was committed (without a tag) so `--resume` can finish.');
          }
        } catch {
          log('\nThe version bump could not be committed; commit it by hand before `--resume`.');
        }
        log(
          `\nPUBLISHED, and not rolled back: ${published.join(', ')}. ` +
            'Fix the cause and re-run with `--resume`; nothing was tagged.',
        );
      }
    }
    throw error;
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`release: ${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
  } else {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`release: ${detail}\n`);
    process.exitCode = 1;
  }
}
