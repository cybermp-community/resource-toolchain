#!/usr/bin/env node
/**
 * `cybermp` — the project CLI.
 *
 * Thin wrappers around the library:
 *
 * - `init [dir]` renders the project template into an empty directory and
 *   prints the commands that take it to a running server;
 * - `build [dir]` runs {@link buildProject} (default: the current directory)
 *   and prints the resources it wrote;
 * - `check [dir]` runs {@link checkProject}, prints one line per issue and a
 *   summary, and fails when any issue is an error.
 *
 * Output contract, because CI reads it:
 *
 * - `build` prints its one-line summary on stdout, nothing else; progress
 *   (`--progress`, `--quiet`) is written to stderr only, so a redirected
 *   stdout stays exactly one line, while `--watch` prints one `rebuilt …`
 *   line per completed rebuild;
 * - `check` prints every issue on stderr as `<level> <code> <path>: <message>`
 *   and its one-line summary on stdout, so stderr stays pure diagnostics;
 * - exit `0` success (check: no errors), `1` validation or build failure,
 *   `2` usage error, `130` a prompt was cancelled with Ctrl+C (nothing was
 *   written).
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { RESOURCE_NAME_PATTERN, type Issue } from '@cybermp-community/addon';
import { PACKAGE_MANAGERS, type PackageManager } from './addons/sources/npm.js';
import { splitFilterList } from './build/filter.js';
import { buildProject } from './build/index.js';
import { watchProject } from './build/watch/index.js';
import { checkProject, type CheckResult } from './check.js';
import {
  addAddon,
  installProject,
  listAddons,
  removeAddon,
  updateAddon,
} from './commands/addons.js';
import { ADDON_REALMS, type AddonRealm, createAddon } from './commands/create.js';
import { initNextSteps, initProject } from './commands/init.js';
import { packAddon } from './commands/pack.js';
import { BuilderError } from './errors.js';
import {
  createInquirerPrompter,
  isPromptCancel,
  resolveCreateAnswers,
  resolveInitAnswers,
  type CreateAnswers,
} from './prompts.js';
import {
  createProgress,
  isProgressMode,
  PROGRESS_MODES,
  type ProgressMode,
  type ProgressReporter,
} from './progress.js';
import { BROWSER_FLAVORS, type BrowserFlavor } from './scaffold/browser.js';
import { TYPES_MODES, type TypesMode } from './scaffold/types.js';
import { loadConfig } from './config.js';
import {
  downloadServer,
  hostPlatform,
  readInstalledVersion,
  type ServerPlatform,
  serverDir,
} from './server/download.js';
import { runServer } from './server/run.js';

/** No errors; warnings are reported but never fail a check. */
const EXIT_OK = 0;
/** Validation or build failure. */
const EXIT_INVALID = 1;
/** Bad invocation: unknown command, unknown option, surplus argument. */
const EXIT_USAGE = 2;
/** The prompt was cancelled with Ctrl+C before anything was written. */
const EXIT_INTERRUPTED = 130;

const USAGE = `cybermp: scaffold, build and check a CyberMP project

Usage:
  cybermp init [dir] [--template=<name>] [--types=<community|official>] [--pm=<pm>] [--browser=<html|react|vue|svelte>|--no-browser] [--no-install] [--no-lint] [--force]
  cybermp create addon <name> [dir] [--realms=<client,server,shared,browser>] [--shared] [--browser=<html|react|vue|svelte>] [--types=<community|official|none>] [--no-install] [--pm=<pm>]
  cybermp build [dir] [--filter=<names>] [--watch] [--no-browser] [--no-redscripts]
  cybermp check [dir] [--no-redscripts]
  cybermp add <spec> [dir] [--first|--before=<name>|--after=<name>] [--asset=<name|glob>] [--copy] [--pm=<pm>]
  cybermp remove <name-or-package> [dir] [--pm=<pm>]
  cybermp list [dir]
  cybermp install [dir] [--pm=<pm>]
  cybermp update [name] [dir] [--to=<tag>]
  cybermp download [dir] [--platform=<win|linux>] [--version=<tag>] [--latest]
  cybermp run [dir] [--prod]
  cybermp pack <name> [dir] [--out=<dir>] [--name=<package>] [--tarball] [--dry-run]

Commands:
  init [dir]   Scaffold a project from the template shipped with this package
               (default: the current directory), install dependencies and
               print the next steps.
  create addon <name> [dir]
               Scaffold a local addon at addons/<name> in an existing project:
               the package marker, resource.toml and one workspace package per
               realm named by --realms, each with its own tsconfig, scripts and
               type packages pinned in the package's type table.
  build [dir]  Resolve, build and materialize the project, then rewrite
               server.toml and write .addons.json.
  check [dir]  Validate the project: compare server.toml with the order a
               build would write (the generated scripts first when they would
               be built) and run the addon validator over every addon.
  add <spec>   Install an addon from an npm package, a gh:/gl: release, an
               http(s) archive URL or a local path, validate it and add it to
               addons.order.
  remove <n>   Remove a lock entry or an npm dependency and its addons.order
               entry. Accepts a resource name or an npm package name.
  list         Print the installed addons: name, version, source and order.
  install      Install package-manager dependencies and restore release
               addons recorded in cybermp.lock.json.
  update [n]   Re-resolve releases (unless pinned), accept a new tag with
               --to, and recompute the hash of local path addons.
  download     Fetch the CyberMP server binaries for server.platforms into
               workDir/mp/<platform>.
  run          Start the downloaded server with the project as its cwd.
  pack <name>  Build one local source addon into a staged prebuilt package
               directory (default <workDir>/pack/<name>): every file
               resource.toml references, client/server bundles, the browser
               page and a distribution package.json validated as prebuilt.
               The staged directory is not verified for publication: npm can
               omit a file the manifest names. Pass --tarball to also build
               and verify the archive, the verified artifact to publish.
               --dry-run prints that package.json and the file list and writes
               no package (the browser build still runs).

Options:
  --template=<name>    Project template to render (init; default: project-default).
  --no-install         Skip the package manager install (init, create).
  --no-lint            Leave the biome config and dependency out (init).
  --types=<set>        Type packages to pin (init, create): official or
                       community. Default: official. \`community\` refuses a
                       realm the typecheck gate blocked; \`none\` (create only)
                       installs no package and stubs \`mp\` as \`unknown\`.
  --realms=<list>      Addon realms to scaffold (create): a comma-separated
                       subset of client, server, shared, browser; default
                       client,server.
  --shared             Include the shared realm (create).
  --ship-types         Ship generated TypeScript declarations (init, create):
                       the shared realm holds the shapes, its \`types:emit\`
                       script writes them into \`types/generated\`, and
                       \`types/index.d.ts\` re-exports them for consumers. Off
                       by default; the emit runs after the install.
  --browser=<flavor>   Browser page flavor (init, create): html, react, vue or
                       svelte. Implies the browser realm; default html, or the
                       existing flavor on an init refresh.
  --force              Scaffold into a non-empty directory (init); files the
                       template does not name are kept.
  --yes                Accept every default without prompting; accepted by
                       every command.
  --no-input           Never prompt; a missing required value is a usage error.
                       Accepted by every command.
  --filter=<names>     Build only the named resources (comma-separated).
  --watch              Keep rebuilding the selected local addons when their
                       sources change until interrupted. The browser and
                       redscripts stages are skipped, and server.toml and
                       .addons.json are left as the last full build wrote them;
                       --no-redscripts is accepted and ignored.
  --no-browser         Leave the browser realm out (init), or skip the browser
                       (CEF) build of local addons (build).
  --no-redscripts      Skip final_redscripts: build leaves it out, check accepts
                       a list without it.
  --first              Insert the addon first in addons.order.
  --before=<name>      Insert the addon before an existing order entry.
  --after=<name>       Insert the addon after an existing order entry.
  --asset=<name|glob>  Pick the release archive when a release ships several.
  --copy               Snapshot a local path into ./addons/<resource>.
  --pm=<pm>            Package manager: pnpm, npm, yarn or bun.
  --to=<tag>           Release tag to pin (update).
  --platform=<win|linux>  Server platform to download for this run (download).
  --version=<tag>      Server release tag to download (download).
  --latest             Download the latest server release (download).
  --prod               Start the server with NODE_ENV=production (run).
  --out=<dir>          Destination directory for \`pack\` (default:
                       <workDir>/pack/<name>).
  --name=<package>     npm name of the packed package (pack; default: the name
                       of the addon's own package.json).
  --tarball            Also run \`<pm> pack\` in the packed directory, compare
                       the real archive with the staged files and report it as
                       the verified artifact to publish (pack). Without it the
                       directory is staged only, not verified for publication.
  --dry-run            Print the file list and distribution package.json (pack);
                       no package is written, but the browser build still runs.
  --progress=<mode>    Progress on stderr: auto (a live line on a terminal,
                       silent otherwise), plain (milestone lines) or off.
                       Default: auto. \`build\` and \`download\` report progress;
                       \`check\` ignores the flags; the other commands accept
                       them as no-ops.
  --quiet              Same as \`--progress=off\`, with the same no-op rule.
  --verbose            Stream package-manager and browser build output to stderr.
  -h, --help           Show this help.

Exit codes:
  0  success (check: no errors)
  1  validation or build failure
  2  usage error
  130 prompt cancelled with Ctrl+C (nothing was written)
`;

/** Parsed flags; `parseArgs` guarantees the shape of each entry. */
interface Flags {
  help?: boolean;
  template?: string;
  'no-install'?: boolean;
  'no-lint'?: boolean;
  types?: string;
  realms?: string;
  shared?: boolean;
  'ship-types'?: boolean;
  browser?: string;
  force?: boolean;
  /** Accept every default without prompting. */
  yes?: boolean;
  /** Never prompt; a missing required value is a usage error. */
  'no-input'?: boolean;
  filter?: string;
  'no-browser'?: boolean;
  'no-redscripts'?: boolean;
  /** Rebuild the selected local addons when their sources change. */
  watch?: boolean;
  first?: boolean;
  before?: string;
  after?: string;
  asset?: string;
  copy?: boolean;
  pm?: string;
  to?: string;
  platform?: string;
  version?: string;
  latest?: boolean;
  prod?: boolean;
  /** `pack` destination directory. */
  out?: string;
  /** `pack` package name override. */
  name?: string;
  /** Run the package manager's `pack` in the packed directory. */
  tarball?: boolean;
  /** Print what `pack` would ship, writing no package directory. */
  'dry-run'?: boolean;
  /** Progress rendering: `auto` (default), `plain` or `off`. */
  progress?: string;
  /** Shorthand for `--progress=off`. */
  quiet?: boolean;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
}

/** Flags every command accepts, whatever its own option set says. */
const GLOBAL_FLAGS: ReadonlySet<keyof Flags> = new Set([
  'yes',
  'no-input',
  'progress',
  'quiet',
  'verbose',
]);

/** Flags each command understands; anything else is a usage error. */
const COMMAND_FLAGS: Record<string, ReadonlySet<keyof Flags>> = {
  init: new Set([
    'template',
    'types',
    'ship-types',
    'pm',
    'browser',
    'no-browser',
    'no-install',
    'no-lint',
    'force',
  ]),
  create: new Set(['realms', 'shared', 'ship-types', 'browser', 'types', 'no-install', 'pm']),
  build: new Set(['filter', 'no-browser', 'no-redscripts', 'watch']),
  check: new Set(['no-redscripts']),
  add: new Set(['first', 'before', 'after', 'asset', 'copy', 'pm']),
  remove: new Set(['pm']),
  list: new Set(),
  install: new Set(['pm']),
  update: new Set(['to']),
  download: new Set(['platform', 'version', 'latest']),
  run: new Set(['prod']),
  pack: new Set(['out', 'name', 'tarball', 'dry-run']),
};

async function main(): Promise<void> {
  const options = readOptions(process.argv.slice(2));
  if (options === undefined) return;

  const { flags, positionals } = options;
  if (flags.help === true) {
    process.stdout.write(USAGE);
    return;
  }

  const [command, ...args] = positionals;
  if (command === undefined) {
    usageError('a command is required');
    return;
  }

  const allowed = COMMAND_FLAGS[command];
  if (allowed === undefined) {
    usageError(`unknown command \`${command}\``);
    return;
  }

  const misplaced = (Object.keys(flags) as (keyof Flags)[]).find(
    (flag) => !allowed.has(flag) && !GLOBAL_FLAGS.has(flag),
  );
  if (misplaced !== undefined) {
    usageError(`\`${command}\` does not take \`--${misplaced}\``);
    return;
  }

  if (flags.pm !== undefined && !isPackageManager(flags.pm)) {
    usageError(`\`--pm=${flags.pm}\` is not one of ${PACKAGE_MANAGERS.join(', ')}`);
    return;
  }

  if (flags.types !== undefined && !isTypesMode(flags.types)) {
    usageError(`\`--types=${flags.types}\` is not one of ${TYPES_MODES.join(', ')}`);
    return;
  }

  if (flags.browser !== undefined && !isBrowserFlavor(flags.browser)) {
    usageError(`\`--browser=${flags.browser}\` is not one of ${BROWSER_FLAVORS.join(', ')}`);
    return;
  }

  if (flags.progress !== undefined && !isProgressMode(flags.progress)) {
    usageError(`\`--progress=${flags.progress}\` is not one of ${PROGRESS_MODES.join(', ')}`);
    return;
  }

  switch (command) {
    case 'init':
      await runInit(args, flags);
      return;
    case 'create':
      await runCreate(args, flags);
      return;
    case 'build':
      await runBuild(args, flags);
      return;
    case 'check':
      await runCheck(args, flags);
      return;
    case 'add':
      await runAdd(args, flags);
      return;
    case 'remove':
      await runRemove(args, flags);
      return;
    case 'list':
      await runList(args);
      return;
    case 'install':
      await runInstall(args, flags);
      return;
    case 'update':
      await runUpdate(args, flags);
      return;
    case 'download':
      await runDownload(args, flags);
      return;
    case 'run':
      await runServe(args, flags);
      return;
    case 'pack':
      await runPack(args, flags);
      return;
  }
}

/**
 * `init` — scaffold a project and print the next steps.
 *
 * Every flag is optional: with no positional the current directory is
 * scaffolded, which is why `init .` must also work (`--force` aside, only an
 * empty directory is accepted).
 */
async function runInit(args: string[], flags: Flags): Promise<void> {
  const [dir, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`init` takes at most one directory');
    return;
  }
  if (flags.types === 'none') {
    usageError(
      '`init` does not take `--types=none`; scaffold the project with a type set and use ' +
        '`create addon --types=none` for an untyped addon inside it',
    );
    return;
  }

  // Every value a flag supplied is kept; the resolver asks for the rest only
  // when both standard streams are terminals and neither --yes nor --no-input
  // is set. `--no-browser` beats a flavor, as it always has.
  const answers = await resolveInitAnswers(
    {
      dir: dir ?? '.',
      template: flags.template,
      pm: packageManager(flags),
      install: flags['no-install'] === true ? false : undefined,
      lint: flags['no-lint'] === true ? false : undefined,
      types: typesMode(flags),
      shipTypes: flags['ship-types'] === true ? true : undefined,
      browser: flags['no-browser'] === true ? false : browserFlavor(flags),
      force: flags.force === true,
      yes: flags.yes === true,
      noInput: flags['no-input'] === true,
      verbose: flags.verbose === true,
    },
    createInquirerPrompter(),
  );

  const report = await initProject(answers);
  process.stdout.write(initNextSteps(report));
}

/**
 * Codes `create addon` reports as usage errors: the name cannot be scaffolded,
 * so the invocation is wrong rather than the project.
 *
 * `createAddon` owns the checks (the reserved list and the addons already in the
 * project), so the CLI maps its verdict instead of duplicating it.
 */
const CREATE_USAGE_CODES: ReadonlySet<string> = new Set([
  'create.bad-name',
  'create.reserved-name',
  'create.duplicate-name',
]);

/**
 * `create addon` — scaffold a local addon inside the project.
 *
 * The name is screened here as well as in {@link createAddon}, so a typo is a
 * usage error (exit 2) with the usage block rather than a project failure. A
 * missing name is a usage error too unless a terminal is available, where the
 * prompt asks for it. The realm list is only syntax-validated: `createAddon`
 * owns the scaffold.
 */
async function runCreate(args: string[], flags: Flags): Promise<void> {
  const [kind, name, dir, ...surplus] = args;
  if (kind === undefined) {
    usageError('`create` needs a kind, e.g. `create addon hud`');
    return;
  }
  if (kind !== 'addon') {
    usageError(`\`create\` cannot create \`${kind}\`; only \`addon\` is supported`);
    return;
  }
  if (surplus.length > 0) {
    usageError('`create addon` takes a name and at most one directory');
    return;
  }
  if (name !== undefined && !RESOURCE_NAME_PATTERN.test(name)) {
    usageError(
      `\`${name}\` is not an addon name: use lowercase letters, digits, \`_\` and \`-\`, ` +
        'starting with a letter or digit',
    );
    return;
  }

  const realms = flags.realms === undefined ? undefined : parseRealms(flags.realms);
  if (flags.realms !== undefined && realms === undefined) return;

  // The name has no default: an interactive run asks for it, while --yes or a
  // non-TTY run reports it as the usage error it is. Everything else resolves
  // from the flags or its default.
  let answers: CreateAnswers;
  try {
    answers = await resolveCreateAnswers(
      {
        dir: resolve(dir ?? process.cwd()),
        name,
        realms,
        shared: flags.shared === true,
        browser: browserFlavor(flags),
        install: flags['no-install'] === true ? false : undefined,
        types: typesMode(flags),
        shipTypes: flags['ship-types'] === true ? true : undefined,
        pm: packageManager(flags),
        yes: flags.yes === true,
        noInput: flags['no-input'] === true,
        verbose: flags.verbose === true,
      },
      createInquirerPrompter(),
    );
  } catch (error) {
    // A missing, reserved or already-used name is a bad invocation: exit 2 with
    // the usage block, and nothing was written.
    if (error instanceof BuilderError && CREATE_USAGE_CODES.has(error.code)) {
      usageError(error.message);
      return;
    }
    throw error;
  }

  let addonDir: string;
  try {
    addonDir = await createAddon(answers);
  } catch (error) {
    // A reserved or already-used name is a bad invocation: exit 2 with the
    // usage block, and nothing was written.
    if (error instanceof BuilderError && CREATE_USAGE_CODES.has(error.code)) {
      usageError(error.message);
      return;
    }
    throw error;
  }
  process.stdout.write(`created addon ${answers.name} in ${addonDir}\n`);
}

/** `add` — install one addon and print what was added. */
async function runAdd(args: string[], flags: Flags): Promise<void> {
  const [spec, dir, ...surplus] = args;
  if (spec === undefined) {
    usageError('`add` needs an addon spec');
    return;
  }
  if (surplus.length > 0) {
    usageError('`add` takes a spec and at most one directory');
    return;
  }

  const addon = await addAddon(resolve(dir ?? process.cwd()), spec, {
    first: flags.first === true,
    before: flags.before,
    after: flags.after,
    asset: flags.asset,
    copy: flags.copy === true,
    pm: packageManager(flags),
    verbose: flags.verbose === true,
  });
  process.stdout.write(`added ${addon.name}@${addon.version} (${addon.source})\n`);
}

/** `remove` — drop one addon and print its name and source. */
async function runRemove(args: string[], flags: Flags): Promise<void> {
  const [name, dir, ...surplus] = args;
  if (name === undefined) {
    usageError('`remove` needs a resource or package name');
    return;
  }
  if (surplus.length > 0) {
    usageError('`remove` takes a name and at most one directory');
    return;
  }

  const removed = await removeAddon(resolve(dir ?? process.cwd()), name, {
    pm: packageManager(flags),
    verbose: flags.verbose === true,
  });
  process.stdout.write(`removed ${removed.name} (${removed.source})\n`);
}

/** `list` — one row per installed addon: name, version, source, order. */
async function runList(args: string[]): Promise<void> {
  const [dir, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`list` takes at most one directory');
    return;
  }

  const rows = await listAddons(resolve(dir ?? process.cwd()));
  if (rows.length === 0) {
    process.stdout.write('no addons installed\n');
    return;
  }
  for (const row of rows) {
    const order = row.order === undefined ? '-' : String(row.order);
    process.stdout.write(`${row.name}  ${row.version}  ${row.source}  ${order}\n`);
  }
}

/** `install` — dependencies plus missing release addons. */
async function runInstall(args: string[], flags: Flags): Promise<void> {
  const [dir, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`install` takes at most one directory');
    return;
  }

  const report = await installProject(resolve(dir ?? process.cwd()), {
    pm: packageManager(flags),
    verbose: flags.verbose === true,
  });
  const dependencies = report.ranPackageManager
    ? `installed dependencies with ${report.packageManager}`
    : 'no package.json, skipped the package manager';
  const restored =
    report.restored.length === 0
      ? 'no release addons to restore'
      : `restored ${plural(report.restored.length, 'release addon')}: ${report.restored.join(', ')}`;
  process.stdout.write(`${dependencies}; ${restored}\n`);
}

/** `update` — one line per lock entry. */
async function runUpdate(args: string[], flags: Flags): Promise<void> {
  const [first, second, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`update` takes at most a name and a directory');
    return;
  }

  // One positional is the addon name, two are the name and the project dir.
  const name = first;
  const target = resolve(second ?? process.cwd());
  const results = await updateAddon(target, name, flags.to);
  if (results.length === 0) {
    process.stdout.write('nothing to update\n');
    return;
  }

  for (const result of results) {
    if (result.changed) {
      process.stdout.write(`updated ${result.name} ${result.from} -> ${result.to}\n`);
    } else if (result.pinned) {
      process.stdout.write(`${result.name} is pinned at ${result.to}\n`);
    } else {
      process.stdout.write(`${result.name} is up to date at ${result.to}\n`);
    }
  }
}

/**
 * `download` — fetch the server binaries for the configured platforms.
 *
 * The tag is the explicit `--version`, `--latest`, else `server.version`, and
 * the platforms are `--platform` (one run only) or `server.platforms`. Each
 * installed platform is reported with the tag its marker records.
 */
async function runDownload(args: string[], flags: Flags): Promise<void> {
  const [dir, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`download` takes at most one directory');
    return;
  }
  if (flags.latest === true && flags.version !== undefined) {
    usageError('`download` takes `--latest` or `--version=<tag>`, not both');
    return;
  }
  if (flags.platform !== undefined && !isServerPlatform(flags.platform)) {
    usageError(`\`--platform=${flags.platform}\` is not one of win, linux`);
    return;
  }

  const config = await loadConfig(resolve(dir ?? process.cwd()));
  const platforms: ServerPlatform[] =
    flags.platform !== undefined ? [flags.platform] : config.server.platforms;
  const version = flags.latest === true ? 'latest' : (flags.version ?? config.server.version);

  const progress = progressReporter(flags);
  try {
    await downloadServer({
      workDir: config.workDir,
      version,
      platforms,
      onProgress: progress,
    });
  } catch (error) {
    progress.fail();
    throw error;
  }

  for (const platform of platforms) {
    const tag = (await readInstalledVersion(config.workDir, platform)) ?? 'unknown';
    process.stdout.write(
      `downloaded cybermp-server ${tag} for ${platform} into ${serverDir(config.workDir, platform)}\n`,
    );
  }
}

/**
 * `run` — start the downloaded server against the project.
 *
 * The platform follows the redscripts rule — `redscripts.platform`, then
 * `server.platforms[0]`, then the host — so the server runs the build the
 * scripts were compiled for. The child's exit code becomes ours.
 */
async function runServe(args: string[], flags: Flags): Promise<void> {
  const [dir, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`run` takes at most one directory');
    return;
  }

  const config = await loadConfig(resolve(dir ?? process.cwd()));
  const platform = config.redscripts.platform ?? config.server.platforms[0] ?? hostPlatform();

  await runServer({
    root: config.root,
    workDir: config.workDir,
    resourcesDir: config.resourcesDir,
    prod: flags.prod === true,
    platform,
  });
}

/**
 * `pack` — assemble one source addon into a prebuilt package staged for publication.
 *
 * stdout is the deliverable: the destination and (with `--tarball`) the
 * tarball path, or with `--dry-run` the file list and the distribution
 * `package.json` that would be written. Progress stays on stderr like every
 * other command. An unknown or prebuilt addon name is a `BuilderError` (exit
 * 1), because the project — not the invocation — is what cannot satisfy it.
 */
async function runPack(args: string[], flags: Flags): Promise<void> {
  const [name, dir, ...surplus] = args;
  if (name === undefined) {
    usageError('`pack` needs an addon name');
    return;
  }
  if (surplus.length > 0) {
    usageError('`pack` takes an addon name and at most one directory');
    return;
  }
  if (flags['dry-run'] === true && flags.tarball === true) {
    usageError('`pack` takes `--dry-run` or `--tarball`, not both');
    return;
  }
  if (flags.name !== undefined && flags.name.trim() === '') {
    usageError('`--name` must not be empty');
    return;
  }

  const progress = progressReporter(flags);
  try {
    const report = await packAddon(resolve(dir ?? process.cwd()), name, {
      out: flags.out,
      name: flags.name,
      tarball: flags.tarball === true,
      dryRun: flags['dry-run'] === true,
      verbose: flags.verbose === true,
      progress,
    });

    if (flags['dry-run'] === true) {
      process.stdout.write(`would pack ${name} into ${report.dir}\n`);
      for (const file of report.files) process.stdout.write(`  ${file}\n`);
      process.stdout.write(`${JSON.stringify(report.packageJson, null, 2)}\n`);
      return;
    }

    if (report.tarball !== undefined) {
      process.stdout.write(
        `packed ${name} into ${report.dir} (tarball ${report.tarball}, verified for publication)\n`,
      );
      return;
    }
    process.stdout.write(
      `staged ${name} into ${report.dir} (not verified for publication; ` +
        'rerun with --tarball for a verified archive)\n',
    );
  } catch (error) {
    progress.fail();
    throw error;
  }
}

function isServerPlatform(value: string): value is ServerPlatform {
  return value === 'win' || value === 'linux';
}

function isPackageManager(value: string): value is PackageManager {
  return (PACKAGE_MANAGERS as readonly string[]).includes(value);
}

function isTypesMode(value: string): value is TypesMode {
  return (TYPES_MODES as readonly string[]).includes(value);
}

function isBrowserFlavor(value: string): value is BrowserFlavor {
  return (BROWSER_FLAVORS as readonly string[]).includes(value);
}

/** `--browser` as a flavor; the value is already validated in `main`. */
function browserFlavor(flags: Flags): BrowserFlavor | undefined {
  return flags.browser !== undefined && isBrowserFlavor(flags.browser)
    ? flags.browser
    : undefined;
}

/** `--types` as a mode; the value is already validated in `main`. */
function typesMode(flags: Flags): TypesMode | undefined {
  return flags.types !== undefined && isTypesMode(flags.types) ? flags.types : undefined;
}

function packageManager(flags: Flags): PackageManager | undefined {
  return flags.pm !== undefined && isPackageManager(flags.pm) ? flags.pm : undefined;
}

/**
 * The progress mode the flags ask for. `--quiet` is `off` and wins over an
 * explicit `--progress`; otherwise the default is `auto`, which stays silent on
 * a pipe. `check` never calls this: it has no stages and must not create a
 * reporter at all.
 */
function progressMode(flags: Flags): ProgressMode {
  if (flags.quiet === true) return 'off';
  return flags.progress !== undefined && isProgressMode(flags.progress)
    ? flags.progress
    : 'auto';
}

/** A reporter on stderr for the commands that describe their work. */
function progressReporter(flags: Flags): ProgressReporter {
  return createProgress(progressMode(flags));
}

/**
 * `--realms=a,b` as the realm list `create` scaffolds.
 *
 * The option is comma-separated and order-insensitive: an unknown or empty
 * entry is a usage error naming the accepted values (the return value is
 * `undefined`), rather than a scaffold with a silently missing realm.
 * Duplicates collapse in `createAddon`.
 */
function parseRealms(value: string): AddonRealm[] | undefined {
  const named = value.split(',').map((realm) => realm.trim());
  const unknown = named.find(
    (realm) => realm === '' || !(ADDON_REALMS as readonly string[]).includes(realm),
  );
  if (unknown !== undefined) {
    usageError(
      `\`--realms=${value}\` is not a realm list; use a comma-separated subset of ` +
        ADDON_REALMS.join(', '),
    );
    return undefined;
  }
  return named as AddonRealm[];
}

/**
 * `--filter=a,b` as the resource-name list `build` and watch mode select.
 *
 * `undefined` means the option was not given, so everything is selected. An
 * empty entry — `a,,b` or a trailing comma — is a typo in the invocation, not
 * a request to build the names around it, so it is a usage error. Duplicates
 * collapse in first-seen order.
 */
function filterList(value?: string): string[] | undefined {
  if (value === undefined) return undefined;
  const names = splitFilterList(value);
  if (names.some((name) => name === '')) {
    usageError('`--filter` must be a comma-separated list of resource names');
    return undefined;
  }
  return [...new Set(names)];
}

/** `build` — run the pipeline and print the resources it produced. */
async function runBuild(args: string[], flags: Flags): Promise<void> {
  const [dir, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`build` takes at most one directory');
    return;
  }

  // Validate the filter before a reporter exists or anything is written: an
  // empty entry is a bad invocation, not a verdict on the project.
  const filters = filterList(flags.filter);
  if (flags.filter !== undefined && filters === undefined) return;

  if (flags.watch === true) {
    await runWatch(dir, filters, flags);
    return;
  }

  const progress = progressReporter(flags);
  try {
    const report = await buildProject(resolve(dir ?? process.cwd()), {
      filter: filters,
      noBrowser: flags['no-browser'] === true,
      noRedscripts: flags['no-redscripts'] === true,
      verbose: flags.verbose === true,
      progress,
    });
    const names = report.addons.map((addon) => addon.name);
    process.stdout.write(`built ${plural(names.length, 'resource')}: ${names.join(', ')}\n`);
  } catch (error) {
    progress.fail();
    throw error;
  }
}

/**
 * `build --watch` — rebuild the selected local addons until interrupted.
 *
 * stdout gets one line per completed rebuild, so a redirected stdout stays a
 * log of what changed; stderr gets the watching line and every rebuild error.
 * A rebuild failure does not stop watching, and the process exits 0 on
 * SIGINT/SIGTERM: stopping the watcher is not a failed build.
 *
 * `--no-redscripts` is not forwarded: watch already skips the stage without
 * touching its output, while the flag would mean skipping *and dropping* it.
 * `--no-browser` is not forwarded either: watch always takes the preserve path.
 */
async function runWatch(
  dir: string | undefined,
  filters: string[] | undefined,
  flags: Flags,
): Promise<void> {
  const progress = progressReporter(flags);
  const handle = await watchProject(resolve(dir ?? process.cwd()), {
    filter: filters,
    progress,
    verbose: flags.verbose === true,
    onWatching(names) {
      process.stderr.write(`watching ${plural(names.length, 'addon')}: ${names.join(', ')}\n`);
    },
    onRebuilt(names) {
      process.stdout.write(`rebuilt ${plural(names.length, 'resource')}: ${names.join(', ')}\n`);
    },
    onBuildError(error) {
      progress.fail();
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`cybermp: ${detail}\n`);
    },
  });

  const stop = (): void => {
    void handle.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await handle.closed;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

/** `check` — validate the project and report every issue. */
async function runCheck(args: string[], flags: Flags): Promise<void> {
  const [dir, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`check` takes at most one directory');
    return;
  }

  const target = resolve(dir ?? process.cwd());
  const result = await checkProject(target, {
    noRedscripts: flags['no-redscripts'] === true,
  });

  for (const issue of result.issues) {
    process.stderr.write(`${formatIssue(issue)}\n`);
  }
  process.stdout.write(`${summary(target, result)}\n`);
  process.exitCode = result.ok ? EXIT_OK : EXIT_INVALID;
}

/** The one-line wire format of an issue; `.` stands for the project root. */
function formatIssue(issue: Issue): string {
  return `${issue.level} ${issue.code} ${issue.path ?? '.'}: ${issue.message}`;
}

/** The one-line stdout summary: where we looked, how much was found. */
function summary(target: string, result: CheckResult): string {
  const errors = result.issues.filter((issue) => issue.level === 'error').length;
  const warnings = result.issues.length - errors;
  return `checked ${target}: ${plural(errors, 'error')}, ${plural(warnings, 'warning')}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * `parseArgs` in strict mode: an unknown option or a missing value is a usage
 * error, not a crash. `undefined` means the error was already reported.
 */
function readOptions(argv: string[]): { flags: Flags; positionals: string[] } | undefined {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        template: { type: 'string' },
        types: { type: 'string' },
        'no-install': { type: 'boolean' },
        'no-lint': { type: 'boolean' },
        realms: { type: 'string' },
        shared: { type: 'boolean' },
        'ship-types': { type: 'boolean' },
        browser: { type: 'string' },
        force: { type: 'boolean' },
        yes: { type: 'boolean' },
        'no-input': { type: 'boolean' },
        filter: { type: 'string' },
        'no-browser': { type: 'boolean' },
        'no-redscripts': { type: 'boolean' },
        watch: { type: 'boolean' },
        first: { type: 'boolean' },
        before: { type: 'string' },
        after: { type: 'string' },
        asset: { type: 'string' },
        copy: { type: 'boolean' },
        pm: { type: 'string' },
        to: { type: 'string' },
        platform: { type: 'string' },
        version: { type: 'string' },
        latest: { type: 'boolean' },
        prod: { type: 'boolean' },
        out: { type: 'string' },
        name: { type: 'string' },
        tarball: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        progress: { type: 'string' },
        quiet: { type: 'boolean' },
        verbose: { type: 'boolean' },
      },
    });
    return { flags: values as Flags, positionals };
  } catch (error) {
    usageError(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/** Report a bad invocation on stderr, with the usage block, and set exit 2. */
function usageError(message: string): void {
  process.stderr.write(`cybermp: ${message}\n\n${USAGE}`);
  process.exitCode = EXIT_USAGE;
}

try {
  await main();
} catch (error) {
  // Ctrl+C at a prompt is not a failure to report: the scaffold never started,
  // so exit 130 silently and leave the target exactly as it was.
  if (isPromptCancel(error)) {
    process.exitCode = EXIT_INTERRUPTED;
  } else {
    // A bug or an unreadable environment, not a verdict on the project: say so
    // and fail, never exit 0 on an internal error.
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`cybermp: ${detail}\n`);
    process.exitCode = EXIT_INVALID;
  }
}
