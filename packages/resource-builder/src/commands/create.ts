/**
 * `cybermp create addon` — scaffold a local addon inside an existing project
 * (spec §10, §11.1).
 *
 * The addon is created at `<root>/addons/<name>` and is immediately a valid
 * local addon: a `package.json` with the `cybermp` marker, a `resource.toml`
 * whose scripts the build produces, the build entries the validator looks for,
 * one `tsconfig.json` per realm and the pinned type packages.
 *
 * Realms are the build targets the addon ships. `client` and `server` are the
 * defaults; `shared` holds code both sides import and has no type package of
 * its own; `browser` is the CEF page side. A realm's own `tsconfig.json`
 * extends the addon's root config because the `mp` global is typed differently
 * per realm — one program cannot include two declarations of it.
 *
 * The order of operations is the contract:
 *
 * 1. the project root and its package name are read, and the addon name is
 *    validated (pattern, then the toolchain's reserved names);
 * 2. the realms are normalized, the type packages resolved from
 *    `templates/types.json` (community, official, or the mixed default), and the
 *    package manager resolved;
 * 3. the project's addons are resolved so a name another addon already uses is
 *    refused, and an existing `addons/<name>` directory is refused;
 * 4. the tree is written and the addon is appended to `addons.local`;
 * 5. `<pm> install` runs at the project root unless `install: false`.
 *
 * Steps 1–3 write nothing, so a rejected invocation leaves the project exactly
 * as it was. The package name is `@<scope>/<name>` when the project is scoped
 * and `<project>-<name>` otherwise.
 *
 * Errors, all `BuilderError` with a stable code: `create.project`,
 * `create.bad-name`, `create.reserved-name`, `create.bad-realm`,
 * `create.duplicate-name`, `create.write`, the `types.*` codes of
 * `scaffold/types.ts`, plus the project config codes while the config is read
 * and `pm.missing` / `pm.failed` from the install.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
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
import { loadConfigSync, writeAddonConfig } from '../config.js';
import { BuilderError } from '../errors.js';
import {
  requireTypePin,
  resolveTypePins,
  TYPED_REALMS,
  type TypePin,
  type TypePins,
  type TypesMode,
} from '../scaffold/types.js';

/** Every build target an addon may ship. */
export const ADDON_REALMS = ['client', 'server', 'shared', 'browser'] as const;

/** One build target of an addon. */
export type AddonRealm = (typeof ADDON_REALMS)[number];

/** The realms a bare `create addon` scaffolds. */
const DEFAULT_REALMS: readonly AddonRealm[] = ['client', 'server'];

/** A realm with an `mp` global (`shared` is plain TypeScript). */
type TypedRealm = (typeof TYPED_REALMS)[number];

/** The global each type package declares, per realm. */
const REALM_GLOBALS: Record<TypedRealm, string> = {
  client: 'MpClient',
  server: 'MpServer',
  browser: 'MpBrowser',
};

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
  /** Run `<pm> install` after writing. Defaults to `true`. */
  install?: boolean;
  /** Package manager override, as passed to `--pm`. */
  pm?: PackageManager;
  /**
   * Which type-package set to pin (`--types`). Absent pins the community set
   * and falls forward to the official package for a realm the gate blocked;
   * `none` installs no type package and declares `mp` as `unknown`.
   */
  types?: TypesMode;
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

  const config = loadConfigSync(root);
  const addonDir = join(root, 'addons', options.name);
  await rejectExistingAddon(root, config.addons.local, options.name, addonDir);

  const packageName = addonPackageName(projectName, options.name);
  const files = addonFiles(options.name, packageName, projectName, realms, pins, untyped);
  await writeTree(addonDir, files);

  const entry = `./addons/${options.name}`;
  if (!config.addons.local.includes(entry)) {
    writeAddonConfig(root, { local: [...config.addons.local, entry] });
  }

  if (options.install !== false) {
    await runPackageManager(root, packageManager, ['install']);
  }

  return addonDir;
}

/**
 * Reject a name another addon in the project already uses, or a directory that
 * is already there but not (yet) a valid addon.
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
): Promise<void> {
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
 * The project's package name, which decides the addon's package name.
 *
 * A project without a readable `package.json` is `create.project`: the addon's
 * package name and its dependency placement both derive from it.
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
 */
function normalizeRealms(options: CreateAddonOptions): AddonRealm[] {
  const requested = options.realms ?? DEFAULT_REALMS;
  for (const realm of requested) {
    if (!ADDON_REALMS.includes(realm)) {
      throw new BuilderError(
        'create.bad-realm',
        `\`${realm}\` is not an addon realm; use ${ADDON_REALMS.join(', ')}`,
      );
    }
  }

  const wanted = new Set<AddonRealm>(requested);
  if (options.shared === true) wanted.add('shared');
  if (wanted.size === 0) {
    throw new BuilderError('create.bad-realm', `an addon needs at least one realm`);
  }
  return ADDON_REALMS.filter((realm) => wanted.has(realm));
}

/** The `@<scope>/<name>` or `<project>-<name>` package name of the addon. */
function addonPackageName(projectName: string, name: string): string {
  const scope = /^@([^/]+)\//.exec(projectName)?.[1];
  return scope === undefined ? `${projectName}-${name}` : `@${scope}/${name}`;
}

/**
 * The addon tree as `relative path → file text`.
 *
 * Building it before writing anything keeps a failed scaffold from leaving a
 * half-written package, and makes the shape of a generated addon one readable
 * place. With `untyped` (`--types=none`) no type package is declared and every
 * realm's `global.d.ts` declares `mp` as `unknown`.
 */
function addonFiles(
  name: string,
  packageName: string,
  projectName: string,
  realms: readonly AddonRealm[],
  pins: TypePins,
  untyped: boolean,
): Map<string, string> {
  const files = new Map<string, string>();
  const document = manifest(name, packageName, realms, pins);
  files.set('package.json', `${JSON.stringify(document, null, 2)}\n`);
  files.set('resource.toml', manifestToml(name, projectName, realms));
  files.set('tsconfig.json', `${JSON.stringify(rootTsconfig(), null, 2)}\n`);

  for (const realm of realms) {
    files.set(`${realm}/tsconfig.json`, `${JSON.stringify(realmTsconfig(), null, 2)}\n`);
    files.set(`${realm}/src/index.ts`, stub(name, realm, realms, untyped));
    if (isTypedRealm(realm)) {
      files.set(
        `${realm}/src/global.d.ts`,
        untyped
          ? untypedGlobalDeclaration()
          : globalDeclaration(realm, requireTypePin(pins, realm)),
      );
    }
  }
  return files;
}

/** `package.json` of the generated addon. */
function manifest(
  name: string,
  packageName: string,
  realms: readonly AddonRealm[],
  pins: TypePins,
): Record<string, unknown> {
  const build: Record<string, unknown> = {};
  if (realms.includes('client')) build['client'] = { entry: 'client/src/index.ts' };
  if (realms.includes('server')) build['server'] = { entry: 'server/src/index.ts' };

  const devDependencies: Record<string, string> = {};
  for (const pin of pins.values()) {
    devDependencies[pin.name] = `^${pin.version}`;
  }

  const typecheck = realms.map((realm) => `tsc --noEmit -p ${realm}`).join(' && ');
  const document: Record<string, unknown> = {
    name: packageName,
    version: '0.1.0',
    private: true,
    description: `CyberMP addon \`${name}\`.`,
    type: 'module',
    scripts: { typecheck },
    cybermp: { resource: name, build },
  };
  if (Object.keys(devDependencies).length > 0) document['devDependencies'] = devDependencies;
  return document;
}

/**
 * `resource.toml` of the generated addon.
 *
 * Only the scripts the build actually produces are declared: `client_script`
 * and `server_script` point at the bundle outputs, while `shared` is source the
 * two sides import and has no manifest key. `browser` is source for the CEF
 * page and declares no `cef_url` until the addon ships a page.
 */
function manifestToml(
  name: string,
  projectName: string,
  realms: readonly AddonRealm[],
): string {
  const lines = [
    '#:schema https://schemas.cyber.mp/resource/schema.json',
    '',
    `# ${name}: generated by \`cybermp create addon\`.`,
  ];
  if (realms.includes('client')) lines.push('client_script = ["./client.js"]');
  if (realms.includes('server')) lines.push('server_script = ["./server.js"]');
  lines.push('', `author = ${JSON.stringify(projectName)}`, 'version = "0.1.0"', '');
  return lines.join('\n');
}

/**
 * The addon's root tsconfig: the compiler options every realm program shares.
 *
 * `files` is empty so running `tsc` at the addon root has no program of its
 * own — the realm configs supply `include`. Extending the package base config
 * keeps the target, lib and strictness in one place.
 */
function rootTsconfig(): Record<string, unknown> {
  return {
    extends: '@cybermp-community/resource-builder/tsconfig.base.json',
    compilerOptions: {
      module: 'ESNext',
      moduleResolution: 'bundler',
      skipLibCheck: true,
      noEmit: true,
    },
    files: [],
  };
}

/** One realm's program: its own sources, inheriting the root options. */
function realmTsconfig(): Record<string, unknown> {
  return { extends: '../tsconfig.json', include: ['src/**/*.ts'] };
}

/** The realm's `global.d.ts`: the `mp` global typed by the realm's pinned package. */
function globalDeclaration(realm: TypedRealm, pin: TypePin): string {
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
 * With the `shared` realm, the client and server stubs import it, so the
 * scaffold shows the wiring instead of leaving `shared/src` dead code — the
 * import is relative because the addon is one package, not a workspace of its
 * own.
 *
 * With `untyped` (`--types=none`) the `mp` global is `unknown`, so the client
 * and server stubs cast it to the one event method they use; the scaffold still
 * typechecks and still shows where the API is reached.
 */
function stub(
  name: string,
  realm: AddonRealm,
  realms: readonly AddonRealm[],
  untyped: boolean,
): string {
  const sharedImport = realms.includes('shared')
    ? ["import { greeting } from '../../shared/src/index.js';", '']
    : [];
  const sharedBody = '  console.log(greeting());';

  switch (realm) {
    case 'client':
      return [
        ...sharedImport,
        `console.log('[${name}] client initialized');`,
        '',
        ...eventStub(
          'resourceStart',
          '',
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
    case 'browser':
      return [
        `console.log('[${name}] browser initialized');`,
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

function isTypedRealm(realm: AddonRealm): realm is TypedRealm {
  return (TYPED_REALMS as readonly string[]).includes(realm);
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
