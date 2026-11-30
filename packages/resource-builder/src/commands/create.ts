/**
 * `cybermp create addon` — scaffold a local addon inside an existing project
 * (spec §10, §11.1).
 *
 * The addon is created at `<root>/addons/<name>` as a root package that holds
 * only the `cybermp` marker plus one workspace package per realm:
 *
 * ```
 * addons/<name>/package.json          # name, version, private, type, marker
 * addons/<name>/resource.toml         # scripts + cef_url/file when browser
 * addons/<name>/client                # client|server|shared|browser
 * addons/<name>/client/package.json   # its own scripts, deps and typecheck
 * addons/<name>/client/tsconfig.json  # extends the package tsconfig base
 * addons/<name>/client/src/…
 * ```
 *
 * A realm package owns its tsconfig, scripts and dependencies because the `mp`
 * global is typed differently per realm — one program cannot include two
 * declarations of it — and because each realm's toolchain differs (the browser
 * page is a Vite app, the server bundle targets Node). The root package
 * declares no scripts and no dependencies: it is the addon contract only.
 *
 * Realms are the build targets the addon ships. `client` and `server` are the
 * defaults; `shared` holds code both sides import (by package name) and has no
 * type package of its own; `browser` is the CEF page side, rendered from one of
 * the browser flavors (`html` unless `--browser` names another).
 *
 * The order of operations is the contract:
 *
 * 1. the project root and its package name are read, the addon name is
 *    validated (pattern, then the toolchain's reserved names) and the realms
 *    are normalized (`--shared` and `--browser` add their realm);
 * 2. the type packages are resolved from `templates/types.json` (community,
 *    official, or the mixed default) and the package manager is resolved;
 * 3. the project's addons are resolved so a name another addon already uses is
 *    refused, an existing `addons/<name>` directory is refused, and no
 *    generated package name collides with a `package.json` name already in the
 *    project (an addon's realm packages included) or with the project itself;
 *    the workspace-file edit is planned here, so unsupported workspace syntax
 *    is refused before anything is written;
 * 4. the tree is written, the planned workspace edit is applied, and the addon
 *    is appended to `addons.local` only when no existing glob resolves it;
 * 5. `<pm> install` runs at the project root unless `install: false`.
 *
 * Steps 1–3 write nothing, so a rejected invocation leaves the project exactly
 * as it was. The addon's root package name is `@<scope>/<name>` when the
 * project is scoped and `<project>-<name>` otherwise; a realm package is that
 * name plus `-<realm>`.
 *
 * Errors, all `BuilderError` with a stable code: `create.project`,
 * `create.bad-name`, `create.reserved-name`, `create.bad-realm` (also an
 * unknown browser flavor), `create.duplicate-name`, `create.write`, the
 * `types.*` codes of `scaffold/types.ts`, the `workspace.*` codes of
 * `scaffold/workspace.ts`, plus the project config codes while the config is
 * read and `pm.missing` / `pm.failed` from the install.
 */
import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  RESERVED_RESOURCE_NAMES,
  RESOURCE_NAME_PATTERN,
} from '@cybermp-community/addon';
import { resolveLocalAddons } from '../addons/local.js';
import {
  detectPackageManager,
  runPackageManager,
  type PackageManager,
} from '../addons/sources/npm.js';
import {
  ADDON_REALMS,
  type AddonRealm,
  type ResolvedAddon,
} from '../addons/types.js';
import { loadConfigSync, writeAddonConfig } from '../config.js';
import { BuilderError } from '../errors.js';
import {
  BROWSER_FLAVORS,
  renderBrowserFlavor,
  type BrowserFlavor,
} from '../scaffold/browser.js';
import {
  emitArguments,
  emitShippedTypes,
  SHIPPED_TYPES_ENTRY,
  SHIPPED_TYPES_SCRIPT,
  shippedTypesBuildTsconfig,
} from '../scaffold/shippedTypes.js';
import {
  requireTypePin,
  resolveTypePins,
  TYPED_REALMS,
  type TypePin,
  type TypePins,
  type TypesMode,
} from '../scaffold/types.js';
import {
  applyWorkspaceUpdate,
  planWorkspacePatterns,
} from '../scaffold/workspace.js';

// The realm names live with the addon types; re-exported here because
// `create addon` is where callers have always found them.
export { ADDON_REALMS, type AddonRealm };

/** The realms a bare `create addon` scaffolds. */
const DEFAULT_REALMS: readonly AddonRealm[] = ['client', 'server'];

/** The browser flavor a browser realm gets when `--browser` names none. */
const DEFAULT_BROWSER_FLAVOR: BrowserFlavor = 'html';

/** TypeScript range every realm package pins; the browser templates pin it too. */
const TYPESCRIPT_RANGE = '^7.0.2';

/** `@types/node` range server packages pin; matches this package's toolchain. */
const NODE_TYPES_RANGE = '^26.6.11';

/**
 * The type package the browser template is rendered with when `--types=none`
 * is in effect. The rendered `package.json` entry and `src/global.d.ts` are
 * replaced right after rendering, so no realm package declares it.
 */
const UNTYPED_BROWSER_TYPES = '@cybermp/browser-types';

/** A realm with an `mp` global (`shared` is plain TypeScript). */
type TypedRealm = (typeof TYPED_REALMS)[number];

/** The global each type package declares, per realm. */
const REALM_GLOBALS: Record<TypedRealm, string> = {
  client: 'MpClient',
  server: 'MpServer',
  browser: 'MpBrowser',
};

/** The package name of the addon root and each of its realm packages. */
type AddonNames = Record<AddonRealm, string> & { root: string };

/** Options of {@link createAddon}. */
export interface CreateAddonOptions {
  /** Resource name and directory name under `<project>/addons`. */
  name: string;
  /** Project root the addon is created in; defaults to the current directory. */
  dir?: string;
  /** Realms to scaffold; defaults to client and server. */
  realms?: readonly AddonRealm[];
  /** Include the shared realm without having to name it in `realms`. */
  shared?: boolean;
  /**
   * Browser page flavor (`--browser`). Naming one implies the browser realm;
   * a browser realm selected without it renders `html`.
   */
  browser?: BrowserFlavor;
  /** Run `<pm> install` after writing. Defaults to `true`. */
  install?: boolean;
  /** Package manager override, as passed to `--pm`. */
  pm?: PackageManager;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
  /**
   * Which type-package set to pin (`--types`). Absent pins the official set;
   * `community` opts into the community packages, `none` installs no type
   * package and declares `mp` as `unknown`.
   */
  types?: TypesMode;
  /**
   * Ship generated TypeScript declarations with the addon (`--ship-types`).
   *
   * The shapes live in the `shared` realm, which is implied by the flag: the
   * realm package gains a `types:emit` script that writes declarations into
   * `types/generated`, and `types/index.d.ts` re-exports them, so a consumer
   * can import the addon package's types and merge them into its own program.
   * The emit runs once the install has put `tsc` in place; a failed emit is
   * reported and leaves the scaffold written.
   */
  shipTypes?: boolean;
}

/** Everything the generated tree is built from, resolved before any write. */
interface AddonContext {
  /** Resource name (the addon directory name). */
  name: string;
  /** The project's package name, which every generated name derives from. */
  projectName: string;
  /** Selected realms, in declaration order. */
  realms: readonly AddonRealm[];
  /** Pins of the selected typed realms; empty with `--types=none`. */
  pins: TypePins;
  /** Whether `--types=none` removed every type package. */
  untyped: boolean;
  /** Browser flavor to render. */
  flavor: BrowserFlavor;
  /** `workspace:*` for pnpm and bun, `*` for npm and yarn. */
  sharedSpec: string;
  /** Root and realm package names. */
  names: AddonNames;
  /** Whether the addon ships generated declarations (`--ship-types`). */
  shipTypes: boolean;
}

/**
 * Scaffold `options.name` into `<project>/addons` and return the new addon
 * directory.
 *
 * See the module comment for the order of operations and the error contract.
 */
export async function createAddon(options: CreateAddonOptions): Promise<string> {
  const root = projectRoot(options.dir ?? process.cwd());
  const projectName = readProjectName(root);

  validateName(options.name);
  const realms = normalizeRealms(options);
  const untyped = options.types === 'none';
  const pins = resolveTypePins(realms.filter(isTypedRealm), options.types);
  const packageManager = detectPackageManager(root, options.pm);
  // Planned before any write: a pnpm workspace file this version cannot
  // extend is refused while the project still has no addon directory.
  const workspaceUpdate = planWorkspacePatterns(root, packageManager);

  const config = loadConfigSync(root);
  const addonDir = join(root, 'addons', options.name);
  const addons = await rejectExistingAddon(root, config.addons.local, options.name, addonDir);

  const names = addonNames(projectName, options.name);
  assertPackageNamesFree(names, realms, packageNamesIn(projectName, addons));

  const context: AddonContext = {
    name: options.name,
    projectName,
    realms,
    pins,
    untyped,
    flavor: options.browser ?? DEFAULT_BROWSER_FLAVOR,
    sharedSpec: sharedDependencySpec(packageManager),
    names,
    shipTypes: options.shipTypes === true,
  };
  await writeTree(addonDir, await addonFiles(context));
  if (workspaceUpdate !== undefined) applyWorkspaceUpdate(workspaceUpdate);
  addLocalEntry(root, config.addons.local, addonDir, options.name);

  if (options.install !== false) {
    await runPackageManager(root, packageManager, ['install'], {
      verbose: options.verbose,
    });
    if (context.shipTypes) {
      await emitShippedTypes({
        root,
        packageManager,
        sharedPackage: context.names.shared,
        verbose: options.verbose,
      });
    }
  } else if (context.shipTypes) {
    // No install means no `tsc`, so the emit cannot run here: say how to run it.
    const args = emitArguments(packageManager, context.names.shared);
    process.stderr.write(
      `cybermp: skipped the install, so run \`${packageManager} ${args.join(' ')}\` in ${root} ` +
        'before `cybermp pack` to generate the shipped types\n',
    );
  }

  return addonDir;
}

/**
 * Reject a name another addon in the project already uses, or a directory that
 * is already there but not (yet) a valid addon, and return the resolved local
 * addons so the caller can screen their package names without resolving twice.
 *
 * Every local addon the config globs cover is resolved, so a name taken by an
 * addon outside `addons/*` is refused too. A *broken* addon in the project
 * fails this step with the addon package's own code rather than being skipped:
 * creating a second addon cannot be made safe without knowing the first one's
 * resource name.
 */
async function rejectExistingAddon(
  root: string,
  patterns: string[],
  name: string,
  addonDir: string,
): Promise<ResolvedAddon[]> {
  if (existsSync(addonDir)) {
    throw new BuilderError(
      'create.duplicate-name',
      `\`${addonDir}\` already exists; pick another name or remove the directory`,
    );
  }

  const addons = await resolveLocalAddons(root, patterns);
  const taken = addons.find((addon) => addon.name === name);
  if (taken !== undefined) {
    throw new BuilderError(
      'create.duplicate-name',
      `\`${name}\` is already the resource of the addon in \`${taken.dir}\`; pick another name`,
    );
  }
  return addons;
}

/** Resolve the project root; a path that is not a directory is `create.project`. */
function projectRoot(dir: string): string {
  try {
    return realpathSync(resolve(dir));
  } catch (error) {
    throw new BuilderError(
      'create.project',
      `\`${resolve(dir)}\` is not a project directory: ${errorMessage(error)}`,
    );
  }
}

/**
 * The project's package name, which decides the addon's package names.
 *
 * A project without a readable `package.json` is `create.project`: the addon's
 * package names and its dependency placement both derive from it.
 */
function readProjectName(root: string): string {
  const file = join(root, 'package.json');
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new BuilderError(
      'create.project',
      `\`${root}\` is not a project: cannot read \`package.json\`: ${errorMessage(error)}`,
    );
  }

  const name = (document as { name?: unknown } | null)?.name;
  if (typeof name !== 'string' || name === '') {
    throw new BuilderError(
      'create.project',
      `\`${file}\` must have a \`name\` to name the addon package after`,
    );
  }
  return name;
}

/** Validate the resource name: the addon contract's pattern, then the reserved list. */
function validateName(name: string): void {
  if (!RESOURCE_NAME_PATTERN.test(name)) {
    throw new BuilderError(
      'create.bad-name',
      `\`${name}\` is not an addon name: use lowercase letters, digits, \`_\` and \`-\`, ` +
        `starting with a letter or digit (${RESOURCE_NAME_PATTERN.source})`,
    );
  }
  if (RESERVED_RESOURCE_NAMES.includes(name)) {
    throw new BuilderError(
      'create.reserved-name',
      `\`${name}\` is reserved by the toolchain; pick another name`,
    );
  }
}

/**
 * The realms to scaffold, in declaration order.
 *
 * `--shared` is shorthand for adding `shared` to whichever realms were named,
 * so `--realms=client --shared` and `--realms=client,shared` are the same.
 * `--browser=<flavor>` likewise implies the browser realm; an unknown flavor is
 * `create.bad-realm`.
 */
function normalizeRealms(options: CreateAddonOptions): AddonRealm[] {
  const requested = options.realms ?? DEFAULT_REALMS;
  for (const realm of requested) {
    if (!(ADDON_REALMS as readonly string[]).includes(realm)) {
      throw new BuilderError(
        'create.bad-realm',
        `\`${realm}\` is not an addon realm; use ${ADDON_REALMS.join(', ')}`,
      );
    }
  }
  if (
    options.browser !== undefined &&
    !(BROWSER_FLAVORS as readonly string[]).includes(options.browser)
  ) {
    throw new BuilderError(
      'create.bad-realm',
      `\`${options.browser}\` is not a browser flavor; use ${BROWSER_FLAVORS.join(', ')}`,
    );
  }

  const wanted = new Set<AddonRealm>(requested);
  if (options.shared === true) wanted.add('shared');
  // Declarations are generated from the shared realm, so shipping them implies it.
  if (options.shipTypes === true) wanted.add('shared');
  if (options.browser !== undefined) wanted.add('browser');
  if (wanted.size === 0) {
    throw new BuilderError('create.bad-realm', `an addon needs at least one realm`);
  }
  return ADDON_REALMS.filter((realm) => wanted.has(realm));
}

/**
 * The `@<scope>/<name>` or `<project>-<name>` package name of the addon root.
 *
 * This is the one naming rule the whole toolchain follows: `create addon`
 * derives its realm names from it and `init` derives the template's gamemode
 * package names from it, so a project scaffolded both ways links.
 */
export function addonPackageName(projectName: string, name: string): string {
  const scope = /^@([^/]+)\//.exec(projectName)?.[1];
  return scope === undefined ? `${projectName}-${name}` : `@${scope}/${name}`;
}

/**
 * The package name of one realm package: the addon root name plus `-<realm>`.
 *
 * `@night-city/hud` becomes `@night-city/hud-client`; `night-city-hud` becomes
 * `night-city-hud-client`. Every generated name derives from the project's own
 * package name, so a scoped project keeps its scope and a plain one keeps its
 * prefix.
 */
export function realmPackageName(
  projectName: string,
  addon: string,
  realm: AddonRealm,
): string {
  return `${addonPackageName(projectName, addon)}-${realm}`;
}

/** The root package name and every realm package name of the new addon. */
function addonNames(projectName: string, addon: string): AddonNames {
  return {
    root: addonPackageName(projectName, addon),
    client: realmPackageName(projectName, addon, 'client'),
    server: realmPackageName(projectName, addon, 'server'),
    shared: realmPackageName(projectName, addon, 'shared'),
    browser: realmPackageName(projectName, addon, 'browser'),
  };
}

/** `workspace:*` where the manager links workspace members, `*` where it does not. */
function sharedDependencySpec(packageManager: PackageManager): string {
  return packageManager === 'pnpm' || packageManager === 'bun' ? 'workspace:*' : '*';
}

/**
 * Every package name the project already has: the project's own name plus the
 * `package.json` names anywhere under the resolved local addon directories
 * (an addon's realm packages included).
 */
function packageNamesIn(
  projectName: string,
  addons: readonly ResolvedAddon[],
): Set<string> {
  const names = new Set<string>([projectName]);
  for (const addon of addons) {
    let files: string[];
    try {
      files = globSync('**/package.json', {
        cwd: addon.dir,
        exclude: ['**/node_modules/**'],
      });
    } catch (error) {
      throw new BuilderError(
        'addons.glob',
        `cannot list the packages of \`${addon.dir}\`: ${errorMessage(error)}`,
      );
    }
    for (const file of files) {
      const name = readPackageName(join(addon.dir, file));
      if (name !== undefined) names.add(name);
    }
  }
  return names;
}

/** One `package.json`'s name, or `undefined` when it is unreadable or unnamed. */
function readPackageName(file: string): string | undefined {
  try {
    const document = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown };
    return typeof document.name === 'string' && document.name !== '' ? document.name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuse a scaffold whose root or realm package name the project already uses.
 *
 * A realm package is a workspace member like any other, so two members sharing
 * a name would make the package manager link the wrong sources. The check runs
 * before the tree is written, and names the first collision.
 */
function assertPackageNamesFree(
  names: AddonNames,
  realms: readonly AddonRealm[],
  taken: ReadonlySet<string>,
): void {
  const candidates = [names.root, ...realms.map((realm) => names[realm])];
  const clash = candidates.find((candidate) => taken.has(candidate));
  if (clash === undefined) return;
  throw new BuilderError(
    'create.duplicate-name',
    `package name \`${clash}\` is already used in this project; ` +
      'pick another addon name or remove the package that owns it',
  );
}

/**
 * The addon tree as `relative path → file text`.
 *
 * Building it before writing anything keeps a failed scaffold from leaving a
 * half-written package, and makes the shape of a generated addon one readable
 * place. With `untyped` (`--types=none`) no realm declares a type package and
 * every realm's `global.d.ts` declares `mp` as `unknown`.
 */
async function addonFiles(context: AddonContext): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  files.set(
    'package.json',
    json(addonManifest(context.name, context.names.root, context.realms)),
  );
  files.set('resource.toml', manifestToml(context));

  for (const realm of context.realms) {
    if (realm === 'browser') {
      await addBrowserFiles(files, context);
      continue;
    }
    files.set(`${realm}/package.json`, json(realmManifest(realm, context)));
    files.set(`${realm}/tsconfig.json`, json(realmTsconfig()));
    files.set(`${realm}/src/index.ts`, stub(realm, context));
    if (isTypedRealm(realm)) {
      files.set(
        `${realm}/src/global.d.ts`,
        context.untyped
          ? untypedGlobalDeclaration()
          : typedGlobalDeclaration(realm, requireTypePin(context.pins, realm)),
      );
    }
  }
  if (context.shipTypes) {
    files.set('shared/tsconfig.build.json', json(shippedTypesBuildTsconfig()));
    files.set('types/index.d.ts', SHIPPED_TYPES_ENTRY);
  }
  return files;
}

/**
 * `package.json` of the addon root: the `cybermp` marker plus an optional
 * description — no scripts and no dependencies, because the realms own their
 * manifests. `pack` copies the description into the published package.
 */
function addonManifest(
  name: string,
  packageName: string,
  realms: readonly AddonRealm[],
): Record<string, unknown> {
  const build: Record<string, unknown> = {};
  if (realms.includes('client')) build['client'] = { entry: 'client/src/index.ts' };
  if (realms.includes('server')) build['server'] = { entry: 'server/src/index.ts' };

  return {
    name: packageName,
    version: '0.1.0',
    description: `CyberMP addon \`${name}\`.`,
    private: true,
    type: 'module',
    cybermp: { resource: name, build },
  };
}

/**
 * `package.json` of one non-browser realm package: its own scripts, its type
 * package and — for client and server — the shared package it imports.
 *
 * The realm owns its dependencies because it owns its program: the shared
 * dependency only exists where the realm imports it, and the server adds
 * `@types/node` for the Node bundle. With `--types=none` only the tooling
 * (TypeScript, `@types/node`) is declared.
 */
function realmManifest(
  realm: AddonRealm,
  context: AddonContext,
): Record<string, unknown> {
  const document: Record<string, unknown> = {
    name: context.names[realm],
    version: '0.1.0',
    private: true,
    type: 'module',
  };

  if (realm === 'shared') {
    document['main'] = './src/index.ts';
    document['types'] = './src/index.ts';
  }
  document['scripts'] =
    realm === 'shared' && context.shipTypes
      ? { typecheck: 'tsc --noEmit', 'types:emit': SHIPPED_TYPES_SCRIPT }
      : { typecheck: 'tsc --noEmit' };

  if ((realm === 'client' || realm === 'server') && context.realms.includes('shared')) {
    document['dependencies'] = { [context.names.shared]: context.sharedSpec };
  }

  const devDependencies: Record<string, string> = {};
  if (isTypedRealm(realm) && !context.untyped) {
    const pin = requireTypePin(context.pins, realm);
    devDependencies[pin.name] = `^${pin.version}`;
  }
  devDependencies['typescript'] = TYPESCRIPT_RANGE;
  if (realm === 'server') devDependencies['@types/node'] = NODE_TYPES_RANGE;
  document['devDependencies'] = devDependencies;

  return document;
}

/**
 * `resource.toml` of the generated addon.
 *
 * Only the scripts the build actually produces are declared: `client_script`
 * and `server_script` point at the bundle outputs, while `shared` is source the
 * two sides import and has no manifest key. A browser realm ships a page, so it
 * declares `cef_url` and the `file` glob that carries the built page into the
 * resource directory.
 */
function manifestToml(context: AddonContext): string {
  const lines = [
    '#:schema https://schemas.cyber.mp/resource/schema.json',
    '',
    `# ${context.name}: generated by \`cybermp create addon\`.`,
  ];
  if (context.realms.includes('client')) {
    lines.push('client_script = ["./client.js"]');
  }
  if (context.realms.includes('server')) {
    lines.push('server_script = ["./server.js"]');
  }
  if (context.realms.includes('browser')) {
    lines.push('cef_url = "./browser/index.html"');
    lines.push('file = ["./browser/**/*"]');
  }
  lines.push(
    '',
    `author = ${JSON.stringify(context.projectName)}`,
    'version = "0.1.0"',
    '',
  );
  return lines.join('\n');
}

/**
 * One realm's program.
 *
 * Every realm extends the package's base config — the one shipped with this
 * package — so target, lib, module resolution and strictness live in one place
 * and `--types=none` still typechecks. `include` is the realm's own sources;
 * `mp` is declared per realm in `global.d.ts`.
 */
function realmTsconfig(): Record<string, unknown> {
  return {
    extends: '@cybermp-community/resource-builder/tsconfig.base.json',
    include: ['src/**/*.ts'],
  };
}

/**
 * Render the browser realm from its flavor template, then fit it to the addon.
 *
 * The template already ships a Vite project whose `tsconfig.json` extends the
 * package base (with the flavor's own compiler options), so only the package
 * name and the type pin are injected. With `--types=none` the rendered type
 * dependency and `src/global.d.ts` are replaced, so the page declares `mp` as
 * `unknown` like the other realms instead of naming a package it does not have.
 */
async function addBrowserFiles(
  files: Map<string, string>,
  context: AddonContext,
): Promise<void> {
  const pin = context.untyped ? undefined : requireTypePin(context.pins, 'browser');
  const rendered = await renderBrowserFlavor(context.flavor, {
    BROWSER_PACKAGE_NAME: context.names.browser,
    BROWSER_TYPES_PACKAGE: pin?.name ?? UNTYPED_BROWSER_TYPES,
    BROWSER_TYPES_VERSION: pin?.version ?? '0.0.0',
  });

  for (const [path, text] of rendered) {
    files.set(`browser/${path}`, text);
  }
  if (context.untyped) {
    files.set('browser/package.json', withoutTypePackage(files.get('browser/package.json')));
    files.set('browser/src/global.d.ts', untypedGlobalDeclaration());
  }
}

/** Drop the placeholder type package from a rendered browser manifest. */
function withoutTypePackage(text: string | undefined): string {
  if (text === undefined) {
    throw new BuilderError(
      'init.template-invalid',
      'the browser template rendered no `package.json` to strip its type package from',
    );
  }
  const document = JSON.parse(text) as Record<string, unknown>;
  const devDependencies = document['devDependencies'];
  if (typeof devDependencies === 'object' && devDependencies !== null) {
    delete (devDependencies as Record<string, unknown>)[UNTYPED_BROWSER_TYPES];
  }
  return json(document);
}

/** The realm's `global.d.ts`: the `mp` global typed by the realm's pinned package. */
function typedGlobalDeclaration(realm: TypedRealm, pin: TypePin): string {
  const global = REALM_GLOBALS[realm];
  const lines = [
    `import type { ${global} } from '${pin.name}';`,
    '',
    'declare global {',
    `  const mp: ${global};`,
    '}',
  ];
  // The browser page is a module of its own; `export {}` makes that explicit.
  if (realm === 'browser') lines.push('', 'export {};');
  lines.push('');
  return lines.join('\n');
}

/**
 * The realm's `global.d.ts` with `--types=none`: no type package is installed,
 * so `mp` is declared as `unknown`.
 *
 * The stub exists so `mp` still resolves (without it every use is `TS2304`);
 * using it requires an explicit cast, which is the point of asking for no
 * packages.
 */
function untypedGlobalDeclaration(): string {
  const lines = [
    '// `--types=none`: no type package is installed, so `mp` is untyped.',
    '// Cast it where you use it, or scaffold again with a type package.',
    'declare global {',
    '  const mp: unknown;',
    '}',
  ];
  // `declare global` needs a module to augment, so the file exports nothing.
  lines.push('', 'export {};');
  lines.push('');
  return lines.join('\n');
}

/**
 * A typed entry stub for one realm; it compiles and does nothing else.
 *
 * With the `shared` realm, the client and server stubs import it by package
 * name — the realm packages are workspace members, so a relative path across
 * packages would bypass the dependency the manifest declares.
 *
 * With `untyped` (`--types=none`) the `mp` global is `unknown`, so the client
 * and server stubs cast it to the one event method they use; the scaffold still
 * typechecks and still shows where the API is reached.
 */
function stub(realm: AddonRealm, context: AddonContext): string {
  const { name, realms, names, untyped } = context;
  const sharedImport = realms.includes('shared')
    ? [`import { greeting } from '${names.shared}';`, '']
    : [];
  const sharedBody = '  console.log(greeting());';

  switch (realm) {
    case 'client':
      return [
        ...sharedImport,
        `console.log('[${name}] client initialized');`,
        '',
        ...gameLoadedStub(
          realms.includes('shared') ? sharedBody : `  console.log('[${name}] client started');`,
          untyped,
        ),
        '',
      ].join('\n');
    case 'server':
      return [
        ...sharedImport,
        `console.log('[${name}] server initialized');`,
        '',
        ...eventStub(
          'playerConnected',
          'playerId: number',
          realms.includes('shared')
            ? sharedBody
            : `  console.log(\`[${name}] player \${playerId} connected\`);`,
          untyped,
        ),
        '',
      ].join('\n');
    case 'shared':
      return [
        '/** Values the client and server both import. */',
        `export const ADDON_NAME = '${name}';`,
        '',
        'export function greeting(): string {',
        '  return `[${ADDON_NAME}] ready`;',
        '}',
        '',
      ].join('\n');
    case 'browser':
      // The browser realm is a rendered page, not a generated stub.
      return '';
  }
}

/**
 * The `mp.events.on(...)` block of a client or server stub.
 *
 * A typed scaffold calls the global directly. An untyped one first casts the
 * `unknown` global to just the shape it uses, so `--types=none` stays
 * type-correct without pretending `mp` has a type.
 */
function eventStub(
  event: string,
  parameters: string,
  body: string,
  untyped: boolean,
): string[] {
  if (!untyped) {
    return [`mp.events.on('${event}', (${parameters}) => {`, body, '});'];
  }
  return [
    '// `--types=none`: `mp` is `unknown`; cast it to the API you use.',
    'const api = mp as {',
    '  events: {',
    `    on(event: '${event}', handler: (${parameters}) => void): void;`,
    '  };',
    '};',
    '',
    `api.events.on('${event}', (${parameters}) => {`,
    body,
    '});',
  ];
}

/** The client stub waits for the world before touching the server or natives. */
function gameLoadedStub(body: string, untyped: boolean): string[] {
  if (!untyped) {
    return ['mp.game.onGameLoaded(() => {', body, '});'];
  }
  return [
    '// `--types=none`: `mp` is `unknown`; cast it to the API you use.',
    'const api = mp as {',
    '  game: {',
    '    onGameLoaded(handler: () => void): void;',
    '  };',
    '};',
    '',
    'api.game.onGameLoaded(() => {',
    body,
    '});',
  ];
}

function isTypedRealm(realm: AddonRealm): realm is TypedRealm {
  return (TYPED_REALMS as readonly string[]).includes(realm);
}

/**
 * Append the addon to `addons.local` only when no existing glob resolves its
 * directory.
 *
 * `addons/*` already covers every addon, so a literal `./addons/<name>` would
 * be redundant — and a project that narrows its globs still gets the explicit
 * entry it needs. The directory is written first, so the glob can see it.
 */
function addLocalEntry(
  root: string,
  patterns: readonly string[],
  addonDir: string,
  name: string,
): void {
  if (coversDirectory(root, patterns, addonDir)) return;
  writeAddonConfig(root, { local: [...patterns, `./addons/${name}`] });
}

/** Whether any of `patterns` resolves `addonDir` against the project root. */
function coversDirectory(
  root: string,
  patterns: readonly string[],
  addonDir: string,
): boolean {
  if (patterns.length === 0) return false;
  let matches: string[];
  try {
    matches = globSync(patterns, { cwd: root });
  } catch (error) {
    throw new BuilderError(
      'addons.glob',
      `cannot expand \`addons.local\` globs in \`${root}\`: ${errorMessage(error)}`,
    );
  }
  return matches.some((match) => resolve(root, match) === addonDir);
}

/** Serialize a generated JSON file with the trailing newline every tool expects. */
function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Write every file of the addon tree; I/O failures are `create.write`. */
async function writeTree(base: string, files: Map<string, string>): Promise<void> {
  try {
    await mkdir(base, { recursive: true });
  } catch (error) {
    throw new BuilderError('create.write', `cannot create \`${base}\`: ${errorMessage(error)}`);
  }

  for (const [path, content] of files) {
    const target = join(base, path);
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    } catch (error) {
      throw new BuilderError('create.write', `cannot write \`${target}\`: ${errorMessage(error)}`);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
