/**
 * `cybermp init` — scaffold a new project from a template shipped inside this
 * package (spec §10, §11).
 *
 * `init` replaces the deprecated `typescript-template` repository: the templates
 * live under `templates/` in this package, are rendered with the project's name
 * and the detected package manager, and are pinned to the type packages the
 * template's addon uses (`templates/types.json`, the file the typecheck gate
 * maintains).
 *
 * The order of operations is the contract:
 *
 * 1. the project name (the target directory's own name) is validated;
 * 2. the package manager, the template and the type versions are resolved;
 * 3. a target that exists is refused when it is not a directory or, unless
 *    `force`, when it holds anything at all;
 * 4. the tree is rendered, the selected browser flavor is materialized into
 *    `addons/gamemode/browser` (or an explicitly chosen `--no-browser` removes
 *    the previous page files), then the root `package.json` is adjusted for the
 *    package manager and the lint choice;
 * 5. `<pm> install` runs unless `install: false`.
 *
 * A `force` refresh is not a wipe: it overwrites the files the template names
 * and keeps every other file. On the browser realm, the generated package
 * carries an ownership record (`.cybermp-browser.json`: relative path + sha256,
 * see `scaffold/browserOwnership.ts`). A refresh replaces or retires only a
 * path that record proves was generated and the user left unchanged; a
 * scaffold from before the record existed falls back to an exact byte match
 * with the same path in the previous flavor's template. Kept files are
 * reported, never silently overwritten or deleted, and a flavor switch that
 * needs a user-modified path refuses with `init.write` instead. An omitted
 * browser option keeps the choice the project already made rather than
 * silently switching to `html`.
 *
 * Steps 1–2 write nothing, and the target directory is not even created for a
 * project that fails them; a rejected invocation leaves the filesystem exactly
 * as it was. The package manager is `--pm` when given, otherwise the one the
 * target already declares, otherwise `pnpm` — an empty directory has nothing to
 * detect, and the shipped template is a pnpm workspace.
 *
 * The type packages come from `templates/types.json` (see `scaffold/types.ts`):
 * the official set by default, the community set with `--types=community`, or
 * no package at all with `--types=none`.
 *
 * Errors, all `BuilderError` with a stable code: `init.directory-not-empty`,
 * `init.not-directory`, `init.bad-name`, `init.package-manager`,
 * `init.template`, `init.template-missing`, `init.template-invalid`,
 * `init.types` (`--types=none` belongs to `create addon`), `init.write`, the
 * `types.*` codes, plus `pm.missing` / `pm.failed` from the install.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rmdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  detectPackageManager,
  PACKAGE_MANAGERS,
  runPackageManager,
  type PackageManager,
} from '../addons/sources/npm.js';
import { BuilderError } from '../errors.js';
import { renderBrowserFlavor, type BrowserFlavor } from '../scaffold/browser.js';
import {
  BROWSER_OWNERSHIP_FILE,
  browserFileDigest,
  browserOwnershipText,
  parseBrowserOwnership,
  type BrowserOwnership,
} from '../scaffold/browserOwnership.js';
import { renderTemplate } from '../scaffold/render.js';
import {
  emitArguments,
  emitShippedTypes,
  SHIPPED_TYPES_ENTRY,
  SHIPPED_TYPES_SCRIPT,
  shippedTypesBuildTsconfig,
} from '../scaffold/shippedTypes.js';
import {
  packageRoot,
  resolveTypePins,
  TYPED_REALMS,
  type TypePins,
  type TypesMode,
  type TypedRealm,
} from '../scaffold/types.js';
import { WORKSPACE_PATTERNS } from '../scaffold/workspace.js';
import { addonPackageName, realmPackageName } from './create.js';

/** The template used when `--template` is not given. */
export const DEFAULT_TEMPLATE = 'project-default';

/** Package name of a project whose directory has none (or `init .` at a root). */
const DEFAULT_PROJECT_NAME = 'cybermp-project';

/** A template name is one lowercase directory inside `templates/`. */
const TEMPLATE_NAME = /^[a-z][a-z0-9-]*$/;

/** A project name doubles as an npm package name (scoped addon names derive from it). */
const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** Why `name` cannot be a project name, or `undefined` when it can. */
export function projectNameProblem(name: string): string | undefined {
  if (PROJECT_NAME.test(name)) return undefined;
  return (
    `\`${name}\` cannot be a project name: use lowercase letters, digits, \`.\`, \`_\` and ` +
    '`-`, starting with a letter or digit'
  );
}

/**
 * `name` when it can be a project name; otherwise `init.bad-name`.
 *
 * A prompted name is validated as it is typed and again here, so a resolver
 * that never saw the prompt (or a caller passing `name` directly) cannot write
 * a scaffold whose package names are invalid.
 */
export function assertProjectName(name: string): string {
  const problem = projectNameProblem(name);
  if (problem !== undefined) throw new BuilderError('init.bad-name', problem);
  return name;
}

/**
 * The default project name for `dir`: its basename, lowercased and stripped to
 * the characters a package name accepts.
 *
 * `My Project!` becomes `my-project`; a directory with nothing usable left
 * falls back to {@link DEFAULT_PROJECT_NAME}. The prompt offers this as its
 * default, and a non-interactive run uses it directly.
 */
export function defaultProjectName(dir: string): string {
  const name = basename(resolve(dir))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '');
  return name === '' ? DEFAULT_PROJECT_NAME : name;
}

/** The browser realm `init` materializes when `--browser` names none. */
const DEFAULT_BROWSER_FLAVOR: BrowserFlavor = 'html';

/** Where the example addon's browser package is materialized. */
const GAMEMODE_BROWSER_DIR = 'addons/gamemode/browser';

/** The template's addon, where the shipped-types pipeline lands. */
const GAMEMODE_ADDON_DIR = 'addons/gamemode';

/** Where a package keeps the declarations `pack` publishes. */
const TYPES_DIR = 'types';

/** The example addon's manifest, edited by `init` for the browser choice. */
const GAMEMODE_MANIFEST = 'addons/gamemode/resource.toml';

/** The `sendToCef` helper rendered into the client when a page exists. */
const CEF_SEND = `function sendToCef(text: string): void {
  mp.events.emitCef('gamemode:sendToCef', text);
}`;

/** The same helper for `--no-browser`: it keeps the call site but sends nothing. */
const NO_CEF_SEND = `function sendToCef(_text: string): void {
  // This project has no browser (CEF) realm, so there is no page to notify.
}`;

/** Options of {@link initProject}. */
export interface InitOptions {
  /** Project directory to create or fill; `.` is the current directory. */
  dir: string;
  /**
   * Package name to write, overriding the directory basename. The interactive
   * prompt fills it; without it the directory's own (validated) name is used.
   */
  name?: string;
  /** Template directory name inside the package; defaults to `project-default`. */
  template?: string;
  /** Package manager override, as passed to `--pm`. */
  pm?: string;
  /** Run `<pm> install` after rendering. Defaults to `true`. */
  install?: boolean;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
  /** Include the biome config and its dev dependency. Defaults to `true`. */
  lint?: boolean;
  /**
   * Which type-package set to pin (`--types`). Absent pins the official set;
   * `community` opts into the community packages, `none` into no package.
   */
  types?: TypesMode;
  /**
   * Browser realm: a flavor to materialize into `addons/gamemode/browser`, or
   * `false` for no browser realm at all (`--no-browser`). Absent keeps the
   * flavor an existing scaffold already uses, otherwise defaults to `html`.
   */
  browser?: BrowserFlavor | false;
  /** Render into a non-empty directory, overwriting only the files the template names. */
  force?: boolean;
  /**
   * Ship generated TypeScript declarations with the template addon
   * (`--ship-types`).
   *
   * The template's `shared` realm holds the shapes, a `types:emit` script in
   * that realm writes declarations into `addons/gamemode/types/generated`, and
   * `addons/gamemode/types/index.d.ts` re-exports them for consumers. Existing
   * files are kept on a refresh, and the emit runs after the install.
   */
  shipTypes?: boolean;
}

/** What the install step did, for the CLI's next-steps output. */
export interface InitReport {
  /** Absolute path of the project root. */
  dir: string;
  /** Project name written into `package.json`. */
  name: string;
  /** Package manager the project was written for. */
  packageManager: PackageManager;
  /** Whether `<pm> install` ran. */
  installed: boolean;
  /**
   * Browser files the refresh kept because the scaffold could not prove it
   * generated their current contents. Paths are relative to the project root.
   */
  retained: readonly string[];
  /** Package name of the shared realm, when the shipped-types pipeline was scaffolded. */
  sharedPackage?: string;
}

/**
 * Scaffold a project into `options.dir`.
 *
 * See the module comment for the order of operations and the error contract.
 */
export async function initProject(options: InitOptions): Promise<InitReport> {
  const target = resolve(options.dir);
  const name = options.name === undefined ? projectName(target) : assertProjectName(options.name);
  const lint = options.lint !== false;
  const installed = options.install !== false;

  if (options.types === 'none') {
    throw new BuilderError(
      'init.types',
      '`--types=none` is for `cybermp create addon`: the project template ships typed addons, ' +
        'so scaffold the project with a type set and use `create addon --types=none` for an ' +
        'untyped addon inside it',
    );
  }

  // Everything that can reject the invocation is resolved before the target is
  // touched: an unsupported package manager or an unknown template must leave
  // the directory exactly as it was, so nothing is even created for it.
  const packageManager = initPackageManager(target, options.pm);
  const template = templateDirectory(options.template ?? DEFAULT_TEMPLATE);
  const pins = resolveTypePins(TYPED_REALMS, options.types);
  // Read once: the ownership record names the prior flavor even when the user
  // edited the browser package, and the same record authorizes the refresh.
  const ownership = await readBrowserOwnership(target);
  const previous = await existingBrowserChoiceFrom(target, ownership);
  const browser = options.browser ?? previous ?? DEFAULT_BROWSER_FLAVOR;
  const managerVersion = probeVersion(packageManager);
  const vars = templateVars(name, packageManager, managerVersion, pins, browser);

  await prepareTarget(target, options.force === true);
  const browserUpdate = await stageBrowserUpdate(
    target,
    name,
    pins,
    previous,
    browser,
    ownership,
  );
  try {
    await renderTemplate(template, target, vars);
    await finalizeGamemodeManifest(target, browser);
    await finalizeProject(target, { packageManager, lint });
    if (options.shipTypes === true) await addShippedTypes(target);
    await installBrowserUpdate(browserUpdate);
  } finally {
    if (browserUpdate.staging !== undefined) {
      await rm(browserUpdate.staging, { recursive: true, force: true });
    }
  }

  const sharedPackage = realmPackageName(name, 'gamemode', 'shared');
  if (installed) {
    await runPackageManager(target, packageManager, ['install'], {
      verbose: options.verbose,
    });
    if (options.shipTypes === true) {
      await emitShippedTypes({
        root: target,
        packageManager,
        sharedPackage,
        verbose: options.verbose,
      });
    }
  }

  return {
    dir: target,
    name,
    packageManager,
    installed,
    retained: browserUpdate.retained,
    ...(options.shipTypes === true ? { sharedPackage } : {}),
  };
}

/**
 * Add the shipped-types pipeline to the template's gamemode addon.
 *
 * A refresh keeps what it finds: the entry and the build tsconfig are written
 * only when absent, so an author's edits survive `init --force`, and the
 * `types:emit` script is added next to whatever scripts the realm already has.
 */
async function addShippedTypes(target: string): Promise<void> {
  const addon = join(target, GAMEMODE_ADDON_DIR);
  const realm = join(addon, 'shared');
  await writeIfAbsent(
    join(realm, 'tsconfig.build.json'),
    `${JSON.stringify(shippedTypesBuildTsconfig(), null, 2)}\n`,
  );
  await writeIfAbsent(join(addon, TYPES_DIR, 'index.d.ts'), SHIPPED_TYPES_ENTRY);
  await addRealmScript(join(realm, 'package.json'), 'types:emit', SHIPPED_TYPES_SCRIPT);
}

/** Write `content` unless the file is already there. */
async function writeIfAbsent(file: string, content: string): Promise<void> {
  if (existsSync(file)) return;
  await mkdir(dirname(file), { recursive: true }).catch((error: unknown) => {
    throw new BuilderError('init.write', `cannot create \`${dirname(file)}\`: ${errorMessage(error)}`);
  });
  await writeFile(file, content).catch((error: unknown) => {
    throw new BuilderError('init.write', `cannot write \`${file}\`: ${errorMessage(error)}`);
  });
}

/** Add one script to a realm package without disturbing the others. */
async function addRealmScript(file: string, name: string, command: string): Promise<void> {
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readText(file));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('the package.json is not an object');
    }
    manifest = parsed as Record<string, unknown>;
  } catch (error) {
    throw new BuilderError('init.write', `cannot read \`${file}\`: ${errorMessage(error)}`);
  }

  const scripts = manifest['scripts'];
  if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) {
    manifest['scripts'] = { [name]: command };
  } else if ((scripts as Record<string, unknown>)[name] === undefined) {
    (scripts as Record<string, unknown>)[name] = command;
  } else {
    return;
  }

  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`).catch((error: unknown) => {
    throw new BuilderError('init.write', `cannot write \`${file}\`: ${errorMessage(error)}`);
  });
}

/**
 * The package manager `init` writes into the project.
 *
 * An explicit `--pm` wins and must be one the builder drives. Otherwise the
 * target's own manifest or lockfile decides, so `init --force` inside an
 * existing project keeps that project's manager; a brand-new directory has
 * nothing to detect and gets `pnpm`, which the shipped template's workspace
 * layout and lockfile examples assume.
 *
 * Errors: `init.package-manager` for an unsupported name, `pm.unsupported` when
 * the target's `packageManager` field names one.
 */
export function initPackageManager(dir: string, explicit?: string): PackageManager {
  if (explicit !== undefined) {
    if (!(PACKAGE_MANAGERS as readonly string[]).includes(explicit)) {
      throw new BuilderError(
        'init.package-manager',
        `\`${explicit}\` is not one of ${PACKAGE_MANAGERS.join(', ')}`,
      );
    }
    return explicit as PackageManager;
  }

  return declaresPackageManagerState(dir) ? detectPackageManager(dir) : 'pnpm';
}

/**
 * The lines `cybermp init` prints after a successful scaffold: what was created
 * and the three commands that take the project to a running server.
 */
export function initNextSteps(report: InitReport): string {
  const installed = report.installed
    ? `installed dependencies with ${report.packageManager}`
    : `skipped the install; run \`${report.packageManager} install\` when ready`;
  const lines = [
    `created ${report.name} in ${report.dir} (${installed})`,
    'next steps:',
    '  cybermp download   # fetch the CyberMP server binaries',
    '  cybermp build      # build the addons and rewrite server.toml',
    '  cybermp run        # start the server against this project',
  ];
  if (report.sharedPackage !== undefined) {
    const emit = [report.packageManager, ...emitArguments(report.packageManager, report.sharedPackage)];
    lines.push(`  ${emit.join(' ')}   # regenerate the shipped types before packing`);
  }
  if (report.retained.length > 0) {
    lines.push(
      '',
      `kept ${report.retained.length} browser file(s) this scaffold does not own or you changed:`,
      ...report.retained.map((path) => `  ${path}`),
      'delete them if they are obsolete, or restore the generated copies to refresh them',
    );
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * `target`'s project name: the directory name when it is a valid package name.
 *
 * `cybermp init my-gamemode` creates `./my-gamemode` named `my-gamemode`; with
 * `--force` inside an existing project the directory name is kept too, so a
 * re-scaffold never renames anything.
 *
 * Errors: `init.bad-name` when the directory name cannot be a package name —
 * the scaffold's addon packages are scoped after it.
 */
function projectName(target: string): string {
  const name = basename(target);
  if (name === '' || name === '.') return DEFAULT_PROJECT_NAME;
  return assertProjectName(name);
}

/**
 * Create the target if it is missing; refuse it when it is a file or, unless
 * `force`, when it already holds anything at all.
 *
 * Nothing is written here beyond the directory itself, and only when it was
 * absent, so a rejected target stays exactly as it was found.
 */
async function prepareTarget(target: string, force: boolean): Promise<void> {
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      await mkdir(target, { recursive: true }).catch((failure: unknown) => {
        throw new BuilderError('init.write', `cannot create \`${target}\`: ${errorMessage(failure)}`);
      });
      return;
    }
    throw new BuilderError('init.write', `cannot inspect \`${target}\`: ${errorMessage(error)}`);
  }

  if (!info.isDirectory()) {
    throw new BuilderError('init.not-directory', `\`${target}\` exists and is not a directory`);
  }
  if (force) return;

  const entries = await readdir(target).catch((error: unknown) => {
    throw new BuilderError('init.write', `cannot read \`${target}\`: ${errorMessage(error)}`);
  });
  if (entries.length === 0) return;

  throw new BuilderError(
    'init.directory-not-empty',
    `\`${target}\` is not empty; scaffold into an empty directory or pass --force to overwrite`,
  );
}

/**
 * Locate a template directory inside the package.
 *
 * The name is screened first (one lowercase segment), then both paths are
 * resolved and the template must stay inside the package's `templates/`
 * directory. A template is never taken from the current directory or from an
 * absolute path a caller supplies.
 *
 * Errors: `init.template` for a name that is not a template name or a directory
 * that resolves outside the package, `init.template-missing` when the directory
 * or the package itself cannot be found.
 */
function templateDirectory(name: string): string {
  if (!TEMPLATE_NAME.test(name)) {
    throw new BuilderError(
      'init.template',
      `\`${name}\` is not a template name; templates are lowercase directories shipped with the package`,
    );
  }

  const root = join(packageRoot(), 'templates');
  const dir = join(root, name);

  let realRoot: string;
  let realDir: string;
  try {
    realRoot = realpathSync(root);
    realDir = realpathSync(dir);
  } catch (error) {
    throw new BuilderError(
      'init.template-missing',
      `no \`${name}\` template in \`${root}\`: ${errorMessage(error)}`,
    );
  }

  if (!isInside(realRoot, realDir)) {
    throw new BuilderError(
      'init.template',
      `template \`${name}\` resolves outside the package's templates directory`,
    );
  }
  return realDir;
}

/** The package's own version, or `undefined` when its manifest is unreadable. */
function ownVersion(root: string): string | undefined {
  try {
    const manifest: unknown = JSON.parse(readText(join(root, 'package.json')));
    if (typeof manifest !== 'object' || manifest === null) return undefined;
    const version = (manifest as Record<string, unknown>)['version'];
    return typeof version === 'string' && version !== '' ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The value of the project's `packageManager` field: `<pm>@<version>`.
 *
 * The version comes from the manager itself (`<pm> --version`), because a
 * guessed pin is worse than none and both corepack and pnpm validate the field.
 * When the binary is absent or answers something unexpected the bare name is
 * written: the builder's own detector accepts either form, and the install
 * reports `pm.missing` with the real reason.
 */
function packageManagerPin(pm: PackageManager, version: string | undefined): string {
  return version === undefined ? pm : `${pm}@${version}`;
}

/** `<pm> --version`, normalised to `X.Y.Z`, or `undefined`. */
function probeVersion(pm: PackageManager): string | undefined {
  const probe = spawnSync(pm, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    shell: process.platform === 'win32',
  });
  if (probe.status !== 0 || typeof probe.stdout !== 'string') return undefined;
  const match = /^v?(\d+\.\d+\.\d+)/.exec(probe.stdout.trim());
  return match?.[1];
}

/** The range the scaffold depends on the builder itself with. */
function builderRange(root: string): string {
  const version = ownVersion(root);
  // An unreleased working copy (0.0.0) has no version to pin; the install's
  // lockfile is what fixes the version either way.
  return version === undefined || version === '0.0.0' ? 'latest' : `^${version}`;
}

/**
 * Values every template renders with, including one type package per realm.
 *
 * A project can be scaffolded with either published set and a realm can be left
 * untyped (`--types=none` on `create addon`), so the name and the version are
 * separate variables rather than one prefix applied to every declaration.
 *
 * The example addon's package names use the same rule as `create addon`
 * (`addonPackageName` / `realmPackageName`), so a project scaffolded by `init`
 * and an addon added with `create addon` share one naming scheme: unscoped
 * projects get `<project>-gamemode` and `<project>-gamemode-<realm>`.
 *
 * Three values depend on the package manager `init` resolved: the pin, the
 * recursive `typecheck` script, and the spec the client and server packages use
 * to depend on the shared package. The browser realm is materialized after
 * rendering, because the page tree depends on whether a browser was selected;
 * the client's CEF helper is chosen here so the generated source never sends to
 * a page a `--no-browser` project does not have.
 */
function templateVars(
  name: string,
  packageManager: PackageManager,
  managerVersion: string | undefined,
  pins: TypePins,
  browser: BrowserFlavor | false,
): Record<string, string> {
  const root = packageRoot();
  const vars: Record<string, string> = {
    PROJECT_NAME: name,
    PACKAGE_MANAGER: packageManager,
    PACKAGE_MANAGER_PIN: packageManagerPin(packageManager, managerVersion),
    BUILDER_RANGE: builderRange(root),
    TYPECHECK_SCRIPT: typecheckScript(packageManager, managerVersion),
    SHARED_DEP_SPEC: sharedDependencySpec(packageManager),
    GAMEMODE_PACKAGE: addonPackageName(name, 'gamemode'),
    GAMEMODE_CLIENT_PACKAGE: realmPackageName(name, 'gamemode', 'client'),
    GAMEMODE_SERVER_PACKAGE: realmPackageName(name, 'gamemode', 'server'),
    GAMEMODE_SHARED_PACKAGE: realmPackageName(name, 'gamemode', 'shared'),
    CEF_SEND: browser === false ? NO_CEF_SEND : CEF_SEND,
  };

  for (const [realm, pin] of pins) {
    vars[`${realm.toUpperCase()}_TYPES_PACKAGE`] = pin.name;
    vars[`${realm.toUpperCase()}_TYPES_VERSION`] = pin.version;
  }
  return vars;
}

/**
 * The root `typecheck` script, in the form the manager recurses with.
 *
 * pnpm, npm and bun each name workspaces differently; yarn's form follows the
 * major `init` pinned, because Classic and Berry spell it differently and the
 * project's `packageManager` field is what later invocations honour. A yarn
 * that did not answer `--version` is pinned as bare `yarn`, which Classic
 * (and Corepack's default) understands, so the Classic form is written.
 */
function typecheckScript(
  packageManager: PackageManager,
  managerVersion: string | undefined,
): string {
  switch (packageManager) {
    case 'pnpm':
      return 'pnpm -r --if-present run typecheck';
    case 'npm':
      return 'npm run typecheck --workspaces --if-present';
    case 'bun':
      return "bun run --filter '*' typecheck";
    case 'yarn':
      return yarnMajor(managerVersion) >= 2
        ? 'yarn workspaces foreach -A run typecheck'
        : 'yarn workspaces run typecheck';
  }
}

/** The detected yarn major; an unprobed or unparsable version is Classic. */
function yarnMajor(version: string | undefined): number {
  const major = Number.parseInt(version?.split('.')[0] ?? '', 10);
  return Number.isNaN(major) ? 1 : major;
}

/**
 * How a realm depends on the shared package.
 *
 * pnpm and bun link a workspace member with the `workspace:` protocol; npm
 * does not understand it and yarn resolves the member by its matching version,
 * so both take `*`.
 */
function sharedDependencySpec(packageManager: PackageManager): string {
  return packageManager === 'pnpm' || packageManager === 'bun' ? 'workspace:*' : '*';
}

/** The existing generated browser choice, or `undefined` if unrecognized. */
export async function existingBrowserChoice(
  dir: string,
): Promise<BrowserFlavor | false | undefined> {
  return existingBrowserChoiceFrom(dir, await readBrowserOwnership(dir));
}

/**
 * The same lookup with an already-read ownership record.
 *
 * The record is the strongest evidence this module has: it was written by a
 * previous scaffold, so it names the prior flavor even after the user edits
 * `package.json`. A project without a record falls back to the shape checks of
 * the shipped package, which is how scaffolds from before the record existed
 * are still recognized. A customized or incomplete package stays
 * `undefined` and authorizes no cleanup.
 */
async function existingBrowserChoiceFrom(
  dir: string,
  ownership: BrowserOwnership | undefined,
): Promise<BrowserFlavor | false | undefined> {
  const manifest = join(dir, GAMEMODE_MANIFEST);
  try {
    const text = await readFile(manifest, 'utf8');
    if (!/^[ \t]*cef_url[ \t]*=/m.test(text)) return false;

    const browserDir = join(dir, GAMEMODE_BROWSER_DIR);
    if (!(await lstat(browserDir)).isDirectory()) return undefined;
    if (ownership !== undefined) return ownership.flavor;

    const addon = JSON.parse(await readFile(join(dirname(manifest), 'package.json'), 'utf8')) as {
      name?: unknown;
    };
    const browser = JSON.parse(await readFile(join(browserDir, 'package.json'), 'utf8')) as {
      name?: unknown;
      private?: boolean;
      scripts?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    // Vite alone is not evidence of ownership. Recognize the names and scripts
    // of the shipped scaffold, including projects created before this fix.
    if (
      typeof addon?.name !== 'string' || browser?.name !== `${addon.name}-browser` ||
      browser.private !== true || browser.scripts?.['build'] !== 'vite build' ||
      browser.scripts['dev'] !== 'vite' || browser.scripts['preview'] !== 'vite preview' ||
      browser.devDependencies?.['vite'] === undefined
    ) return undefined;

    const deps = browser.devDependencies;
    if (deps['@vitejs/plugin-react'] !== undefined) return 'react';
    if (deps['@vitejs/plugin-vue'] !== undefined) return 'vue';
    if (deps['@sveltejs/vite-plugin-svelte'] !== undefined) return 'svelte';
    return 'html';
  } catch {
    // An incomplete or customized scaffold does not authorize stale removal.
    return undefined;
  }
}

/**
 * Read the ownership record beside the generated browser package.
 *
 * A missing, unreadable or malformed record yields `undefined`: without a
 * record the only evidence left is an exact template-content match, never an
 * assumption that a path is disposable.
 */
async function readBrowserOwnership(target: string): Promise<BrowserOwnership | undefined> {
  const file = join(target, GAMEMODE_BROWSER_DIR, BROWSER_OWNERSHIP_FILE);
  try {
    // Do not traverse a symlink to read the marker or its enclosing directory.
    if (await inspectBrowserEntry(target, `${GAMEMODE_BROWSER_DIR}/${BROWSER_OWNERSHIP_FILE}`) !== 'file') {
      return undefined;
    }
    return parseBrowserOwnership(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

interface BrowserUpdate {
  dir: string;
  staging?: string;
  /** Browser-relative paths to move into place. */
  files: readonly string[];
  /** Browser-relative paths to remove. */
  stale: readonly string[];
  /** Project-relative paths kept because ownership could not be proven. */
  retained: readonly string[];
  /** Inventory text to write, or `false` to remove the record. */
  ownership: string | false | undefined;
}

/**
 * Decide what the refresh may replace, retire and must keep, then stage every
 * replacement before touching the project.
 *
 * Ownership has two sources: the recorded path + sha256, and nothing. A
 * scaffold from before the ownership record keeps every existing file: same
 * paths are skipped on a same-flavor refresh, and a flavor switch that would
 * need one refuses with `init.write` instead of overwriting it.
 */
async function stageBrowserUpdate(
  target: string,
  projectName: string,
  pins: TypePins,
  previous: BrowserFlavor | false | undefined,
  browser: BrowserFlavor | false,
  ownership: BrowserOwnership | undefined,
): Promise<BrowserUpdate> {
  const dir = join(target, GAMEMODE_BROWSER_DIR);
  const browserState = await inspectBrowserEntry(target, GAMEMODE_BROWSER_DIR);
  if (browserState !== 'missing' && browserState !== 'directory') {
    if (browser === false) {
      return { dir, files: [], stale: [], retained: [GAMEMODE_BROWSER_DIR], ownership: undefined };
    }
    throw new BuilderError('init.write', `\`${GAMEMODE_BROWSER_DIR}\` is not a real directory`);
  }
  const recordState = await inspectOwnershipRecord(join(dir, BROWSER_OWNERSHIP_FILE));
  const replacement = browser === false ? new Map<string, string>() :
    await renderBrowserTree(browser, projectName, pins);
  const sameFlavor = typeof browser === 'string' && previous === browser;
  const replacementPaths = new Set(replacement.keys());
  const install: string[] = [];
  const retained = new Set<string>();

  for (const path of replacement.keys()) {
    const relative = `${GAMEMODE_BROWSER_DIR}/${path}`;
    const state = await inspectBrowserEntry(target, relative);
    if (state === 'missing') {
      install.push(path);
      continue;
    }
    if (state !== 'file') {
      throw new BuilderError(
        'init.write',
        `\`${relative}\` has a conflicting path at \`${join(dir, path)}\``,
      );
    }

    const digest = browserFileDigest(await readFile(join(dir, path)));
    const recorded = ownership?.files.get(path);
    if (recorded === digest) {
      install.push(path);
      continue;
    }
    if (recorded !== undefined) {
      if (sameFlavor) {
        retained.add(relative);
        continue;
      }
      throw new BuilderError(
        'init.write',
        `\`${relative}\` was changed from the file this scaffold generated; refusing to ` +
          'replace it while switching browser flavors — restore it or remove it, then run ' +
          'init again',
      );
    }

    if (sameFlavor) {
      retained.add(relative);
      continue;
    }
    throw new BuilderError(
      'init.write',
      `\`${relative}\` already exists and was not generated by this scaffold; refusing ` +
        'to overwrite it',
    );
  }

  // Retire only what the ownership record proves generated. A legacy scaffold
  // has no record, so nothing there can be proven stale: unknown files stay in
  // place and are reported instead of being deleted by a byte comparison.
  const stale: string[] = [];
  const candidates = new Set<string>(ownership?.files.keys() ?? []);

  for (const path of [...candidates].sort()) {
    if (replacementPaths.has(path)) continue;
    const relative = `${GAMEMODE_BROWSER_DIR}/${path}`;
    const state = await inspectBrowserEntry(target, relative);
    if (state === 'missing') continue;
    if (state !== 'file') {
      retained.add(relative);
      continue;
    }

    const digest = browserFileDigest(await readFile(join(dir, path)));
    const recorded = ownership?.files.get(path);
    if (recorded === digest) {
      stale.push(path);
    } else {
      retained.add(relative);
    }
  }

  if (browserState === 'directory' && ownership === undefined) {
    const planned = new Set([...install, ...stale, BROWSER_OWNERSHIP_FILE]);
    for (const path of await listRetainedBrowserEntries(dir, planned)) {
      retained.add(`${GAMEMODE_BROWSER_DIR}/${path}`);
    }
  }

  // Check the record destination before moving any file into place.
  let record: string | false | undefined;
  if (browser === false) {
    if (recordState === 'record') record = false;
    else if (recordState === 'other') {
      // Something other than our record lives there; keep and report it.
      retained.add(`${GAMEMODE_BROWSER_DIR}/${BROWSER_OWNERSHIP_FILE}`);
    }
  } else {
    await assertOwnershipRecordReplaceable(join(dir, BROWSER_OWNERSHIP_FILE));
    record = browserOwnershipText(
      browser,
      nextBrowserOwnership(replacement, new Set(install), ownership),
    );
  }

  let staging: string | undefined;
  try {
    if (install.length > 0) {
      staging = await mkdtemp(join(target, '.cybermp-browser-'));
      for (const path of install) {
        const text = replacement.get(path);
        if (text === undefined) throw new Error(`no staged content for \`${path}\``);
        const file = join(staging, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
      }
    }
  } catch (error) {
    if (staging !== undefined) await rm(staging, { recursive: true, force: true });
    throw new BuilderError('init.write', `cannot stage browser files: ${errorMessage(error)}`);
  }

  return {
    dir,
    staging,
    files: install,
    stale,
    retained: [...retained].sort(),
    ownership: record,
  };
}

/**
 * The record a successful refresh leaves behind.
 *
 * Installed files get the hash of what was written. A kept same-flavor file
 * keeps the hash of the generated bytes it was recorded with, so a later run
 * still sees it as user-modified rather than silently adopting the edit. A
 * path the selected flavor does not render is no longer part of the scaffold,
 * so an entry for it is dropped even when the file itself was kept.
 */
function nextBrowserOwnership(
  replacement: ReadonlyMap<string, string>,
  installed: ReadonlySet<string>,
  ownership: BrowserOwnership | undefined,
): Map<string, string> {
  const record = new Map<string, string>();
  for (const [path, text] of replacement) {
    if (installed.has(path)) {
      record.set(path, browserFileDigest(text));
      continue;
    }
    const prior = ownership?.files.get(path);
    if (prior !== undefined) record.set(path, prior);
  }
  return record;
}

/** Move only staged files into place, then retire what was proven generated. */
async function installBrowserUpdate({
  dir,
  staging,
  files,
  stale,
  ownership,
}: BrowserUpdate): Promise<void> {
  let removed = false;
  try {
    if (staging !== undefined) {
      for (const path of files) {
        const destination = join(dir, path);
        await mkdir(dirname(destination), { recursive: true });
        await rename(join(staging, path), destination);
      }
    }
    for (const path of stale) {
      await rm(join(dir, path), { force: true });
      removed = true;
    }

    const record = join(dir, BROWSER_OWNERSHIP_FILE);
    if (ownership === false) {
      removed = existsSync(record) || removed;
      await rm(record, { force: true });
    } else if (ownership !== undefined) {
      await mkdir(dir, { recursive: true });
      await assertOwnershipRecordReplaceable(record);
      await writeFile(record, ownership);
    }

    if (removed) {
      const removedPaths = ownership === false
        ? [...stale, BROWSER_OWNERSHIP_FILE]
        : stale;
      await pruneEmptyBrowserDirectories(dir, removedPaths);
    }
  } catch (error) {
    throw new BuilderError('init.write', `cannot update the browser realm: ${errorMessage(error)}`);
  }
}

/** Render one flavor package with the current project's package names. */
async function renderBrowserTree(
  flavor: BrowserFlavor,
  projectName: string,
  pins: TypePins,
): Promise<Map<string, string>> {
  const pin = pins.get('browser');
  if (pin === undefined) {
    throw new BuilderError(
      'types.missing',
      'no browser type package was resolved for the browser realm',
    );
  }

  return renderBrowserFlavor(flavor, {
    BROWSER_PACKAGE_NAME: realmPackageName(projectName, 'gamemode', 'browser'),
    BROWSER_TYPES_PACKAGE: pin.name,
    BROWSER_TYPES_VERSION: pin.version,
  });
}

/** Enumerate legacy leftovers without following links or expanding dependencies. */
async function listRetainedBrowserEntries(
  dir: string,
  planned: ReadonlySet<string>,
  prefix = '',
): Promise<string[]> {
  const retained: string[] = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (planned.has(path)) continue;
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      retained.push(...await listRetainedBrowserEntries(dir, planned, path));
    } else {
      retained.push(path);
    }
  }
  return retained;
}

/** What sits at a project-relative browser path. */
type BrowserPathState = 'missing' | 'file' | 'directory' | 'other';

/**
 * Classify what sits at the ownership-record path.
 *
 * `record` is a regular file this module can parse; `other` is a link,
 * directory or any file that is not one of our records. Only `record` may be
 * replaced or removed.
 */
async function inspectOwnershipRecord(file: string): Promise<'missing' | 'record' | 'other'> {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return 'missing';
    throw new BuilderError(
      'init.write',
      `cannot inspect \`${BROWSER_OWNERSHIP_FILE}\`: ${errorMessage(error)}`,
    );
  }
  if (!info.isFile()) return 'other';
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new BuilderError(
      'init.write',
      `cannot read \`${BROWSER_OWNERSHIP_FILE}\`: ${errorMessage(error)}`,
    );
  }
  return parseBrowserOwnership(text) === undefined ? 'other' : 'record';
}

/**
 * Refuse to write the ownership record through a link, over a directory, or
 * over a file that is not a record this scaffold wrote.
 *
 * The record is metadata this module owns. A link there is either a
 * hand-edited project or an attempt to redirect the write outside the browser
 * package; arbitrary content at that path is a user file. Neither may be
 * overwritten silently.
 */
async function assertOwnershipRecordReplaceable(file: string): Promise<void> {
  const state = await inspectOwnershipRecord(file);
  if (state === 'missing' || state === 'record') return;
  throw new BuilderError(
    'init.write',
    `\`${BROWSER_OWNERSHIP_FILE}\` exists but is not an ownership record this scaffold ` +
      'wrote; refusing to overwrite it',
  );
}

/**
 * Classify the leaf at `relative`, refusing to traverse a non-directory.
 *
 * A symlinked parent is `other` at that segment, never followed; a symlink at
 * the leaf is `other` rather than a file, so a refresh neither writes through
 * it nor deletes it as if it were generated.
 */
async function inspectBrowserEntry(
  target: string,
  relative: string,
): Promise<BrowserPathState> {
  const parts = relative.split('/');
  let current = target;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return 'missing';
      throw new BuilderError(
        'init.write',
        `cannot inspect \`${relative}\`: ${errorMessage(error)}`,
      );
    }
    const leaf = index === parts.length - 1;
    if (!leaf) {
      if (info.isDirectory()) continue;
      throw new BuilderError(
        'init.write',
        `\`${relative}\` has a conflicting path at \`${current}\``,
      );
    }
    if (info.isFile()) return 'file';
    if (info.isDirectory()) return 'directory';
    return 'other';
  }
  return 'missing';
}

/**
 * Remove directories the stale files leave empty, deepest first, never
 * recursively: `rmdir` only succeeds on an empty directory, so a user file
 * keeps its parent (and the browser realm itself) in place.
 */
async function pruneEmptyBrowserDirectories(
  dir: string,
  removed: readonly string[],
): Promise<void> {
  const parents = new Set<string>();
  for (const relative of removed) {
    const parts = relative.split('/');
    while (parts.length > 1) {
      parts.pop();
      parents.add(parts.join('/'));
    }
  }

  const ordered = [...parents].sort(
    (left, right) => right.split('/').length - left.split('/').length,
  );
  for (const parent of ordered) {
    await removeEmptyDirectory(join(dir, ...parent.split('/')), parent);
  }
  await removeEmptyDirectory(dir, GAMEMODE_BROWSER_DIR);
}

/** `rmdir` an empty directory; non-empty and already-removed are not errors. */
async function removeEmptyDirectory(path: string, label: string): Promise<void> {
  try {
    await rmdir(path);
  } catch (error) {
    if (
      isErrno(error, 'ENOENT') ||
      isErrno(error, 'ENOTEMPTY') ||
      isErrno(error, 'EEXIST') ||
      isErrno(error, 'EPERM')
    ) {
      return;
    }
    throw new BuilderError('init.write', `cannot remove \`${label}\`: ${errorMessage(error)}`);
  }
}

/**
 * Apply the browser choice to the example addon's manifest: the CEF URL and the
 * built page tree exist only when a browser realm was selected, while the
 * REDscript sources ship either way.
 *
 * The edit is line-ending independent: the template may have been checked out
 * with LF or CRLF, and replacing only the matched characters keeps every other
 * ending as it was.
 */
export function applyBrowserToManifest(
  text: string,
  browser: BrowserFlavor | false,
  manifest: string = GAMEMODE_MANIFEST,
): string {
  const cefLine = /^cef_url = "\.\/browser\/index\.html"[ \t]*(?:\r?\n|$)/m;
  const assetsOnly = /^file = \["\.\/assets\/\*\*\/\*"\][ \t]*/m;
  const withBrowser = /^file = \["\.\/browser\/\*\*\/\*", "\.\/assets\/\*\*\/\*"\]/m;

  if (browser === false) {
    return text.replace(cefLine, '').replace(withBrowser, 'file = ["./assets/**/*"]');
  }

  if (!cefLine.test(text)) {
    throw new BuilderError(
      'init.write',
      `\`${manifest}\` does not declare the browser lines the template ships`,
    );
  }
  // Idempotent: the browser glob is already in place.
  if (withBrowser.test(text)) return text;
  if (!assetsOnly.test(text)) {
    throw new BuilderError(
      'init.write',
      `\`${manifest}\` does not declare the browser lines the template ships`,
    );
  }

  return text.replace(
    assetsOnly,
    'file = ["./browser/**/*", "./assets/**/*"]',
  );
}

/** Read the example manifest and apply the browser choice to it. */
async function finalizeGamemodeManifest(
  target: string,
  browser: BrowserFlavor | false,
): Promise<void> {
  const manifest = join(target, GAMEMODE_MANIFEST);
  const text = await readFile(manifest, 'utf8').catch((error: unknown) => {
    throw new BuilderError('init.write', `cannot read \`${manifest}\`: ${errorMessage(error)}`);
  });

  const rendered = applyBrowserToManifest(text, browser);

  await writeFile(manifest, rendered).catch((error: unknown) => {
    throw new BuilderError('init.write', `cannot write \`${manifest}\`: ${errorMessage(error)}`);
  });
}

/**
 * Adjust the rendered tree for the package manager and the lint choice.
 *
 * `pnpm-workspace.yaml` and `biome.json` are conditional and are simply not
 * part of the project when they do not apply; `package.json` gains
 * `workspaces` for every manager except pnpm (which reads the workspace file)
 * and loses the lint wiring when `--no-lint` was passed.
 */
async function finalizeProject(
  target: string,
  setup: { packageManager: PackageManager; lint: boolean },
): Promise<void> {
  const conditional: ReadonlyArray<{ path: string; keep: boolean }> = [
    { path: 'pnpm-workspace.yaml', keep: setup.packageManager === 'pnpm' },
    { path: 'biome.json', keep: setup.lint },
  ];

  for (const { path, keep } of conditional) {
    if (keep) continue;
    await rm(join(target, path), { force: true }).catch((error: unknown) => {
      throw new BuilderError('init.write', `cannot remove \`${path}\`: ${errorMessage(error)}`);
    });
  }

  await rewriteManifest(target, setup);
}

/** Apply the package-manager and lint choices to the rendered root manifest. */
async function rewriteManifest(
  target: string,
  setup: { packageManager: PackageManager; lint: boolean },
): Promise<void> {
  const file = join(target, 'package.json');
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readText(file));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('the template package.json is not an object');
    }
    manifest = parsed as Record<string, unknown>;
  } catch (error) {
    throw new BuilderError('init.write', `cannot read \`${file}\`: ${errorMessage(error)}`);
  }

  if (setup.packageManager !== 'pnpm') {
    manifest['workspaces'] = [...WORKSPACE_PATTERNS];
  }
  if (!setup.lint) {
    dropTableEntry(manifest, 'scripts', 'lint');
    dropTableEntry(manifest, 'devDependencies', '@biomejs/biome');
  }

  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`).catch((error: unknown) => {
    throw new BuilderError('init.write', `cannot write \`${file}\`: ${errorMessage(error)}`);
  });
}

/**
 * True when the target already has a manifest or a lockfile to detect from.
 *
 * A brand-new directory has none of them, and that is what selects the default
 * manager rather than a detection result.
 */
function declaresPackageManagerState(dir: string): boolean {
  const markers = [
    'package.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'npm-shrinkwrap.json',
  ];
  return markers.some((marker) => existsSync(join(dir, marker)));
}

/** Delete `table[key]`, leaving every other value untouched. */
function dropTableEntry(manifest: Record<string, unknown>, table: string, key: string): void {
  const value = manifest[table];
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    delete (value as Record<string, unknown>)[key];
  }
}

/** `isInside` for real paths: `target` is `root` or a descendant of it. */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

/** One small file (a manifest or the type table); read synchronously. */
function readText(file: string): string {
  return readFileSync(file, 'utf8');
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

