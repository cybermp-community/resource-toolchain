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
 * 4. the tree is rendered, then the root `package.json` is adjusted for the
 *    package manager and the lint choice;
 * 5. `<pm> install` runs unless `install: false`.
 *
 * Steps 1–2 write nothing, and the target directory is not even created for a
 * project that fails them; a rejected invocation leaves the filesystem exactly
 * as it was. The package manager is `--pm` when given, otherwise the one the
 * target already declares, otherwise `pnpm` — an empty directory has nothing to
 * detect, and the shipped template is a pnpm workspace.
 *
 * The type packages come from `templates/types.json` (see `scaffold/types.ts`):
 * the community set, with the official package standing in for a realm the gate
 * recorded as blocked, or one set for everything with `types`.
 *
 * Errors, all `BuilderError` with a stable code: `init.directory-not-empty`,
 * `init.not-directory`, `init.bad-name`, `init.package-manager`,
 * `init.template`, `init.template-missing`, `init.template-invalid`,
 * `init.types` (`--types=none` belongs to `create addon`), `init.write`, the
 * `types.*` codes, plus `pm.missing` / `pm.failed` from the install.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  detectPackageManager,
  PACKAGE_MANAGERS,
  runPackageManager,
  type PackageManager,
} from '../addons/sources/npm.js';
import { BuilderError } from '../errors.js';
import { renderTemplate } from '../scaffold/render.js';
import {
  packageRoot,
  resolveTypePins,
  TYPED_REALMS,
  type TypePins,
  type TypesMode,
  type TypedRealm,
} from '../scaffold/types.js';

/** The template used when `--template` is not given. */
export const DEFAULT_TEMPLATE = 'project-default';

/** Package name of a project whose directory has none (or `init .` at a root). */
const DEFAULT_PROJECT_NAME = 'cybermp-project';

/** A template name is one lowercase directory inside `templates/`. */
const TEMPLATE_NAME = /^[a-z][a-z0-9-]*$/;

/** A project name doubles as an npm package name (scoped addon names derive from it). */
const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** Workspace members: every addon and every browser app inside one. */
const WORKSPACES = ['addons/*', 'addons/*/browser'];

/** Options of {@link initProject}. */
export interface InitOptions {
  /** Project directory to create or fill; `.` is the current directory. */
  dir: string;
  /** Template directory name inside the package; defaults to `project-default`. */
  template?: string;
  /** Package manager override, as passed to `--pm`. */
  pm?: string;
  /** Run `<pm> install` after rendering. Defaults to `true`. */
  install?: boolean;
  /** Include the biome config and its dev dependency. Defaults to `true`. */
  lint?: boolean;
  /**
   * Which type-package set to pin (`--types`). Absent pins the community set
   * and falls forward to the official package for a realm the gate blocked.
   */
  types?: TypesMode;
  /** Render into a non-empty directory, overwriting the files the template names. */
  force?: boolean;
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
   * Realms the default set had to pin from the official packages because the
   * typecheck gate blocked the community one. Empty for an explicit `--types`.
   */
  typeFallbacks: TypeFallback[];
}

/** One realm where the default type set fell back to the official package. */
export interface TypeFallback {
  realm: TypedRealm;
  /** Community package the gate blocked (`@cybermp-community/client-types`). */
  blocked: string;
  /** Official package pinned instead (`@cybermp/client-types`). */
  pinned: string;
}

/**
 * Scaffold a project into `options.dir`.
 *
 * See the module comment for the order of operations and the error contract.
 */
export async function initProject(options: InitOptions): Promise<InitReport> {
  const target = resolve(options.dir);
  const name = projectName(target);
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
  const typeFallbacks = fallbacksOf(pins, options.types);
  const vars = templateVars(name, packageManager, pins);

  await prepareTarget(target, options.force === true);
  await renderTemplate(template, target, vars);
  await finalizeProject(target, { packageManager, lint });

  if (installed) await runPackageManager(target, packageManager, ['install']);

  return { dir: target, name, packageManager, installed, typeFallbacks };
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
 * The lines `cybermp init` prints after a successful scaffold: what was
 * created, any realm where the default type set fell back to the official
 * package, and the three commands that take the project to a running server.
 */
export function initNextSteps(report: InitReport): string {
  const installed = report.installed
    ? `installed dependencies with ${report.packageManager}`
    : `skipped the install; run \`${report.packageManager} install\` when ready`;
  const fallbacks = report.typeFallbacks.map(
    (fallback) =>
      `note: ${fallback.blocked} is blocked by the typecheck gate; pinned ` +
      `${fallback.pinned} for the ${fallback.realm} realm instead ` +
      '(pass --types=official to pin the official set everywhere)',
  );
  return [
    `created ${report.name} in ${report.dir} (${installed})`,
    ...fallbacks,
    'next steps:',
    '  cybermp download   # fetch the CyberMP server binaries',
    '  cybermp build      # build the addons and rewrite server.toml',
    '  cybermp run        # start the server against this project',
    '',
  ].join('\n');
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
  if (PROJECT_NAME.test(name)) return name;
  throw new BuilderError(
    'init.bad-name',
    `\`${name}\` cannot be a project name: use lowercase letters, digits, \`.\`, \`_\` and ` +
      '`-`, or scaffold into a directory with such a name',
  );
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
function packageManagerPin(pm: PackageManager): string {
  const version = probeVersion(pm);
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
 * The realms the default resolution had to pin from the official set.
 *
 * Only the default can fall back: `--types=official` is the caller asking for
 * the official packages, so it is not a surprise to report.
 */
function fallbacksOf(pins: TypePins, mode: TypesMode | undefined): TypeFallback[] {
  if (mode !== undefined) return [];
  const fallbacks: TypeFallback[] = [];
  for (const [realm, pin] of pins) {
    if (pin.set !== 'official') continue;
    fallbacks.push({
      realm,
      blocked: `@cybermp-community/${realm}-types`,
      pinned: pin.name,
    });
  }
  return fallbacks;
}

/**
 * Values every template renders with, including one type package per realm.
 *
 * A realm's package is not always from the same set — the default pins the
 * official package for a realm the gate blocked — so the name and the version
 * are separate variables rather than one prefix applied to every declaration.
 */
function templateVars(
  name: string,
  packageManager: PackageManager,
  pins: TypePins,
): Record<string, string> {
  const root = packageRoot();
  const vars: Record<string, string> = {
    PROJECT_NAME: name,
    PACKAGE_MANAGER: packageManager,
    PACKAGE_MANAGER_PIN: packageManagerPin(packageManager),
    BUILDER_RANGE: builderRange(root),
  };

  for (const [realm, pin] of pins) {
    vars[`${realm.toUpperCase()}_TYPES_PACKAGE`] = pin.name;
    vars[`${realm.toUpperCase()}_TYPES_VERSION`] = pin.version;
  }
  return vars;
}

/**
 * Adjust the rendered tree for the package manager and the lint choice.
 *
 * Two template files are conditional and are simply not part of the project
 * when they do not apply; `package.json` gains `workspaces` for every manager
 * except pnpm (which reads `pnpm-workspace.yaml`) and loses the lint wiring when
 * `--no-lint` was passed.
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
    manifest['workspaces'] = [...WORKSPACES];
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

