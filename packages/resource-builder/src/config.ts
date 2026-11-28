/**
 * `cybermp.config.json` — project-wide configuration (spec §8).
 *
 * The file is optional: without it every field falls back to the defaults
 * below. The key set is closed — `serverToml` and `build` are explicitly not
 * project keys (the former is always `<root>/server.toml`, the latter lives in
 * each addon's own `package.json`) and are reported as `config.unknown-key`
 * like any other typo.
 *
 * Every path on the returned object is absolute: file values and built-in
 * defaults are both resolved against the real path of the project root.
 */
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  RESERVED_RESOURCE_NAMES,
  RESOURCE_NAME_PATTERN,
  type ResourceManifest,
} from '@cybermp-community/addon';
import { BuilderError } from './errors.js';

/** Name of the optional project configuration file, relative to the root. */
export const CONFIG_FILENAME = 'cybermp.config.json';

/** Manifest fields a project may override on a materialized addon copy. */
export type AddonOverride = Partial<
  Pick<ResourceManifest, 'cef_url' | 'hotreload' | 'use_game_natives'>
>;

export interface ProjectConfig {
  /** Real path of the project root. */
  root: string;
  /**
   * Directory passed to `-rdir`. Always absolute; defaults to
   * `<root>/resources`.
   */
  resourcesDir: string;
  /**
   * Build state directory (compiler cache, unpacked release addons). Always
   * absolute; defaults to `<root>/.cybermp`.
   */
  workDir: string;
  addons: {
    /**
     * Directory globs, relative to `root`; absolute globs and `..` segments
     * are rejected. Default `['addons/*']`.
     */
    local: string[];
    /** Explicit load order; unlisted addons follow in graph order. */
    order: string[];
    /** Manifest edits applied to the materialized copy, keyed by addon name. */
    overrides: Record<string, AddonOverride>;
    /** Addons kept installed but neither built nor listed in `server.toml`. */
    disabled: string[];
    /** Hand-managed resources in `resourcesDir`, copied into `server.toml` as-is. */
    extraResources: string[];
  };
  redscripts: {
    /** Whether `final_redscripts` is built at all. Default `true`. */
    enabled: boolean;
    /** Pinned `redscript-cli` version. Default `'0.5.31'`. */
    compilerVersion: string;
    /**
     * Optional platform whose compiler and core baseline are used. Consumers
     * resolve the effective platform: this field, then `server.platforms[0]`,
     * then the host platform.
     */
    platform?: 'win' | 'linux';
    /**
     * `'core'` (core baseline), `'none'` (compile with core sources; refused
     * without `CYBERMP_REDSCRIPT_COMPILER` because the pinned compiler needs
     * `-b`) or a path.
     */
    baseline: 'core' | 'none' | string;
    /** Output resource name. Default `'final_redscripts'`. */
    output: string;
  };
  server: {
    /** Platform builds to keep downloaded. Default: the host platform. */
    platforms: Array<'win' | 'linux'>;
    /** Pinned server release tag; latest when absent. */
    version?: string;
  };
}

type Table = Record<string, unknown>;

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  '$schema',
  'resourcesDir',
  'workDir',
  'addons',
  'redscripts',
  'server',
]);

const ADDON_KEYS: ReadonlySet<string> = new Set([
  'local',
  'order',
  'overrides',
  'disabled',
  'extraResources',
]);

const OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'cef_url',
  'hotreload',
  'use_game_natives',
]);

const REDSCRIPT_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'compilerVersion',
  'platform',
  'baseline',
  'output',
]);

const SERVER_KEYS: ReadonlySet<string> = new Set(['platforms', 'version']);

const PLATFORMS: ReadonlySet<string> = new Set(['win', 'linux']);

/**
 * Resource names the generated scripts may not take: every name the toolchain
 * reserves, minus the one this stage exists to write. `final_redscripts` is
 * reserved for *addons* — an addon may not claim it — but it is exactly the
 * directory the redscripts stage produces, so it is allowed here and refused
 * only when the project already uses that name for something else.
 */
const RESERVED_OUTPUT_NAMES: ReadonlySet<string> = new Set(
  RESERVED_RESOURCE_NAMES.filter((name) => name !== 'final_redscripts'),
);

/**
 * Read and validate `<root>/cybermp.config.json`, synchronously.
 *
 * Same contract as {@link loadConfig}. The addon commands write the config
 * through {@link writeAddonConfig}, and a caller (or a test) that has just run
 * one can read the result back without awaiting.
 */
export function loadConfigSync(root: string): ProjectConfig {
  const projectRoot = resolveProjectRoot(root);
  const text = readConfigTextSync(projectRoot);
  return buildConfig(projectRoot, text);
}

/**
 * Read and validate `<root>/cybermp.config.json`.
 *
 * A missing file yields the defaults; malformed JSON is `config.parse`, an
 * unknown key (at any level) is `config.unknown-key`, and a value of the wrong
 * shape is `config.bad-type`.
 */
export async function loadConfig(root: string): Promise<ProjectConfig> {
  const projectRoot = resolveProjectRoot(root);
  const text = await readConfigText(projectRoot);
  return buildConfig(projectRoot, text);
}

/** Turn the raw file text (or `undefined`) into a validated config. */
function buildConfig(projectRoot: string, text: string | undefined): ProjectConfig {
  const file = text === undefined ? {} : parseConfigJson(text);

  rejectUnknownKeys(file, TOP_LEVEL_KEYS, '');
  optionalString(file, '$schema', '');

  return {
    root: projectRoot,
    resourcesDir: resolvePathField(file, 'resourcesDir', projectRoot, 'resources'),
    workDir: resolvePathField(file, 'workDir', projectRoot, '.cybermp'),
    addons: parseAddons(file.addons),
    redscripts: parseRedscripts(file.redscripts),
    server: parseServer(file.server),
  };
}

/**
 * The `addons` fields the addon commands may rewrite in
 * `cybermp.config.json`.
 *
 * The writer touches only these documented keys: every other key in the file
 * (including `$schema`, `addons.overrides` and the build settings) is preserved
 * exactly as written, so `cybermp add` never re-serializes a hand-tuned config
 * from the defaults it resolves.
 */
export interface AddonConfigEdit {
  /** Replace `addons.local` when given. */
  local?: string[];
  /** Replace `addons.order` when given. */
  order?: string[];
  /** Replace `addons.disabled` when given. */
  disabled?: string[];
}

/**
 * Rewrite the documented `addons` keys of `<root>/cybermp.config.json`.
 *
 * The file is re-read as raw JSON first, so keys this version of the builder
 * does not understand yet survive the edit; only the given keys are replaced.
 * The write is atomic (temporary file plus rename), and a failed write is
 * `config.write`.
 *
 * Errors: `config.read`, `config.parse`, `config.bad-type` from reading the
 * existing file, and `config.write` when it cannot be replaced.
 */
export function writeAddonConfig(root: string, edit: AddonConfigEdit): void {
  const projectRoot = resolveProjectRoot(root);
  const file = join(projectRoot, CONFIG_FILENAME);
  const text = readConfigTextSync(projectRoot);
  const document = text === undefined ? {} : parseConfigJson(text);

  let addons: Table;
  const existing = document.addons;
  if (existing === undefined) {
    addons = {};
    document.addons = addons;
  } else {
    addons = requireTable(existing, 'addons');
  }

  if (edit.local !== undefined) addons.local = edit.local;
  if (edit.order !== undefined) addons.order = edit.order;
  if (edit.disabled !== undefined) addons.disabled = edit.disabled;

  const serialized = `${JSON.stringify(document, null, 2)}\n`;
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, serialized);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new BuilderError(
      'config.write',
      `cannot write ${CONFIG_FILENAME}: ${errorMessage(error)}`,
    );
  }
}

function resolveProjectRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch (error) {
    throw new BuilderError(
      'config.root',
      `cannot resolve project root \`${root}\`: ${errorMessage(error)}`,
    );
  }
}

async function readConfigText(root: string): Promise<string | undefined> {
  try {
    return await readFile(join(root, CONFIG_FILENAME), 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw new BuilderError(
      'config.read',
      `cannot read ${CONFIG_FILENAME}: ${errorMessage(error)}`,
    );
  }
}

/** {@link readConfigText}, synchronously, for the addon commands. */
function readConfigTextSync(root: string): string | undefined {
  try {
    return readFileSync(join(root, CONFIG_FILENAME), 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw new BuilderError(
      'config.read',
      `cannot read ${CONFIG_FILENAME}: ${errorMessage(error)}`,
    );
  }
}

function parseConfigJson(text: string): Table {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BuilderError(
      'config.parse',
      `invalid JSON in ${CONFIG_FILENAME}: ${errorMessage(error)}`,
    );
  }
  return requireTable(parsed, CONFIG_FILENAME);
}

function parseAddons(value: unknown): ProjectConfig['addons'] {
  const table = optionalTable(value, 'addons');
  rejectUnknownKeys(table, ADDON_KEYS, 'addons');

  const local = stringListField(table, 'local', 'addons', ['addons/*']);
  for (const pattern of local) {
    if (!isRelativeGlob(pattern)) {
      throw new BuilderError(
        'config.bad-type',
        `\`addons.local\` entry ${JSON.stringify(pattern)} must be a relative glob inside the project root`,
      );
    }
  }

  return {
    local,
    order: stringListField(table, 'order', 'addons', []),
    overrides: parseOverrides(table.overrides),
    disabled: stringListField(table, 'disabled', 'addons', []),
    extraResources: stringListField(table, 'extraResources', 'addons', []),
  };
}

/**
 * `addons.local` globs are expanded relative to the project root. An absolute
 * glob or a `..` segment would let a config read, build and materialize addons
 * anywhere on disk, so both are rejected.
 */
function isRelativeGlob(pattern: string): boolean {
  if (isAbsolute(pattern)) return false;
  return !pattern.split(/[\\/]/).includes('..');
}

function parseOverrides(value: unknown): Record<string, AddonOverride> {
  if (value === undefined) return {};
  const table = requireTable(value, 'addons.overrides');
  const overrides: Record<string, AddonOverride> = {};

  for (const [name, entry] of Object.entries(table)) {
    const path = `addons.overrides.${name}`;
    const fields = requireTable(entry, path);
    rejectUnknownKeys(fields, OVERRIDE_KEYS, path);

    const override: AddonOverride = {};
    const cefUrl = optionalString(fields, 'cef_url', path);
    if (cefUrl !== undefined) override.cef_url = cefUrl;
    const hotreload = optionalBoolean(fields, 'hotreload', path);
    if (hotreload !== undefined) override.hotreload = hotreload;
    const useGameNatives = optionalBoolean(fields, 'use_game_natives', path);
    if (useGameNatives !== undefined) override.use_game_natives = useGameNatives;
    overrides[name] = override;
  }

  return overrides;
}

function parseRedscripts(value: unknown): ProjectConfig['redscripts'] {
  const table = optionalTable(value, 'redscripts');
  rejectUnknownKeys(table, REDSCRIPT_KEYS, 'redscripts');

  const config: ProjectConfig['redscripts'] = {
    enabled: booleanField(table, 'enabled', 'redscripts', true),
    compilerVersion: stringField(table, 'compilerVersion', 'redscripts', '0.5.31'),
    baseline: baselineField(table, 'baseline', 'redscripts', 'core'),
    output: outputNameField(table, 'output', 'redscripts', 'final_redscripts'),
  };

  const platform = optionalPlatform(table, 'platform', 'redscripts');
  if (platform !== undefined) config.platform = platform;
  return config;
}

/**
 * The `redscripts.baseline` field.
 *
 * `'none'` compiles the core's own `.reds` sources instead of a precompiled
 * bundle, which the pinned `redscript-cli` 0.5.31 cannot do: it declares `-b`
 * required, so the build would fail inside the compiler after every other stage
 * ran. Only a compiler override makes the mode usable, and the message says
 * exactly that — the same variable the compiler resolver honours.
 */
function baselineField(
  table: Table,
  key: string,
  prefix: string,
  fallback: string,
): string {
  const value = stringField(table, key, prefix, fallback);
  if (value !== 'none') return value;

  const override = process.env.CYBERMP_REDSCRIPT_COMPILER;
  if (override !== undefined && override !== '') return value;

  throw new BuilderError(
    'config.bad-value',
    `\`${fieldPath(prefix, key)}\` cannot be \`none\`: the pinned redscript-cli 0.5.31 ` +
      'requires `-b`, so a build cannot compile without a baseline; set ' +
      'CYBERMP_REDSCRIPT_COMPILER to a compiler that supports it, or point ' +
      `\`${fieldPath(prefix, key)}\` at a baseline`,
  );
}

/**
 * The `redscripts.output` field: a resource name the stage may create.
 *
 * Anything that is not one lowercase path segment is `config.bad-value` — the
 * stage joins the value onto the resources directory, so `../evil`, `a/b` and
 * an absolute path would write outside it — and so is a name the core or the
 * builder already owns. The message always states the accepted shape, so the
 * fix needs no reference to the docs.
 */
function outputNameField(
  table: Table,
  key: string,
  prefix: string,
  fallback: string,
): string {
  const value = stringField(table, key, prefix, fallback);

  if (!RESOURCE_NAME_PATTERN.test(value)) {
    throw new BuilderError(
      'config.bad-value',
      `\`${fieldPath(prefix, key)}\` must be a resource name matching ` +
        `\`${RESOURCE_NAME_PATTERN.source}\`, got ${JSON.stringify(value)}`,
    );
  }
  if (RESERVED_OUTPUT_NAMES.has(value)) {
    throw new BuilderError(
      'config.bad-value',
      `\`${fieldPath(prefix, key)}\` cannot be \`${value}\`: that name is reserved by the ` +
        `toolchain; choose a name matching \`${RESOURCE_NAME_PATTERN.source}\``,
    );
  }
  return value;
}

function parseServer(value: unknown): ProjectConfig['server'] {
  const table = optionalTable(value, 'server');
  rejectUnknownKeys(table, SERVER_KEYS, 'server');

  const config: ProjectConfig['server'] = {
    platforms: platformListField(table, 'platforms', 'server', [hostPlatform()]),
  };

  const version = optionalString(table, 'version', 'server');
  if (version !== undefined) config.version = version;
  return config;
}

/** The only build targets CyberMP ships binaries for; other hosts use Linux. */
function hostPlatform(): 'win' | 'linux' {
  return process.platform === 'win32' ? 'win' : 'linux';
}

function resolvePathField(
  table: Table,
  key: string,
  root: string,
  fallback: string,
): string {
  const value = optionalString(table, key, '');
  return resolve(root, value ?? fallback);
}

function rejectUnknownKeys(
  table: Table,
  allowed: ReadonlySet<string>,
  prefix: string,
): void {
  for (const key of Object.keys(table)) {
    if (allowed.has(key)) continue;
    const path = fieldPath(prefix, key);
    throw new BuilderError(
      'config.unknown-key',
      `unknown key \`${path}\` in ${CONFIG_FILENAME}`,
    );
  }
}

function optionalTable(value: unknown, path: string): Table {
  return value === undefined ? {} : requireTable(value, path);
}

function requireTable(value: unknown, path: string): Table {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badType(path, 'an object', value);
  }
  return value as Table;
}

function stringField(
  table: Table,
  key: string,
  prefix: string,
  fallback: string,
): string {
  return optionalString(table, key, prefix) ?? fallback;
}

function optionalString(table: Table, key: string, prefix: string): string | undefined {
  const value = table[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw badType(fieldPath(prefix, key), 'a string', value);
  }
  return value;
}

function booleanField(
  table: Table,
  key: string,
  prefix: string,
  fallback: boolean,
): boolean {
  return optionalBoolean(table, key, prefix) ?? fallback;
}

function optionalBoolean(
  table: Table,
  key: string,
  prefix: string,
): boolean | undefined {
  const value = table[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw badType(fieldPath(prefix, key), 'a boolean', value);
  }
  return value;
}

function stringListField(
  table: Table,
  key: string,
  prefix: string,
  fallback: string[],
): string[] {
  const value = table[key];
  const path = fieldPath(prefix, key);
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) throw badType(path, 'an array of strings', value);

  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw badType(`${path}[${index}]`, 'a string', entry);
    }
    return entry;
  });
}

function optionalPlatform(
  table: Table,
  key: string,
  prefix: string,
): 'win' | 'linux' | undefined {
  const value = table[key];
  if (value === undefined) return undefined;
  const path = fieldPath(prefix, key);
  if (typeof value !== 'string' || !PLATFORMS.has(value)) {
    throw badType(path, `one of ${[...PLATFORMS].map((p) => `\`${p}\``).join(', ')}`, value);
  }
  return value as 'win' | 'linux';
}

function platformListField(
  table: Table,
  key: string,
  prefix: string,
  fallback: Array<'win' | 'linux'>,
): Array<'win' | 'linux'> {
  const value = table[key];
  const path = fieldPath(prefix, key);
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) throw badType(path, 'an array of platforms', value);

  return value.map((entry, index) => {
    if (typeof entry !== 'string' || !PLATFORMS.has(entry)) {
      throw badType(`${path}[${index}]`, '`win` or `linux`', entry);
    }
    return entry as 'win' | 'linux';
  });
}

function fieldPath(prefix: string, key: string): string {
  return prefix === '' ? key : `${prefix}.${key}`;
}

function badType(path: string, expected: string, value: unknown): BuilderError {
  return new BuilderError(
    'config.bad-type',
    `\`${path}\` must be ${expected}, got ${describe(value)}`,
  );
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'string') return `a string (${JSON.stringify(value)})`;
  return `a ${typeof value}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}
