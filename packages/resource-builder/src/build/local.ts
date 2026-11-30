/**
 * Build of a local (source) addon: bundle its TypeScript entries with esbuild
 * into the resources layout, then produce the browser directory.
 *
 * The defaults mirror the addon template: `client/src/index.ts` becomes
 * `<out>/<name>/client.js` (`iife`, browser platform, `esnext`) and
 * `server/src/index.ts` becomes `<out>/<name>/server.js` (`cjs`, node platform,
 * `node22`), both bundled without a source map. Every field — `entry`,
 * `format`, `platform`, `target`, `sourcemap` — is overridable per entry from
 * `cybermp.build` in the addon's `package.json`, and `define` applies to both.
 *
 * A missing entry is not an error: an addon may be client-only or
 * server-only, so the convention is skipped. Only the files the build produces
 * are written; `resource.toml` and the `file` globs arrive through
 * materialization, and `browser/` through {@link runBrowserBuild}.
 *
 * Options: `noBrowser` skips only the browser build — the client and server
 * bundles still run, so a server-only iteration does not wait on a front-end
 * toolchain.
 *
 * Errors: a malformed `cybermp.build` block is `build.bad-config` (field shapes
 * are checked here rather than when the package is read, so a typo is a build
 * failure with a precise path), an entry that leaves the addon directory is
 * `build.entry`, a manifest whose `shared_script` the build cannot produce is
 * `build.shared-unsupported`, and esbuild failures are `build.client-failed` /
 * `build.server-failed`. Reading the marker keeps the addon package's own
 * `package.*` codes. A prebuilt addon (`build: false`) has nothing to build and
 * is copied like an installed one.
 */
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type BrowserBuildConfig,
  hasUnsupportedSharedScript,
  parseManifest,
  readAddonPackage,
  SHARED_SCRIPT_UNSUPPORTED,
} from '@cybermp-community/addon';
import { build } from 'esbuild';
import { MANIFEST_FILENAME } from '../addons/materialize.js';
import type { ResolvedAddon } from '../addons/types.js';
import type { ProjectConfig } from '../config.js';
import { BuilderError } from '../errors.js';
import type { ProgressReporter } from '../progress.js';
import { runBrowserBuild } from './browser.js';

type BundleFormat = 'iife' | 'cjs' | 'esm';
type BundlePlatform = 'browser' | 'node' | 'neutral';

interface BundleOptions {
  entry: string;
  format: BundleFormat;
  platform: BundlePlatform;
  target: string;
  sourcemap: boolean;
}

const FORMATS: readonly BundleFormat[] = ['iife', 'cjs', 'esm'];
const PLATFORMS: readonly BundlePlatform[] = ['browser', 'node', 'neutral'];

const CLIENT_DEFAULTS: BundleOptions = {
  entry: 'client/src/index.ts',
  format: 'iife',
  platform: 'browser',
  target: 'esnext',
  sourcemap: false,
};

const SERVER_DEFAULTS: BundleOptions = {
  entry: 'server/src/index.ts',
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
};

const BUILD_PATH = 'cybermp.build';
const BUILD_KEYS: ReadonlySet<string> = new Set(['client', 'server', 'browser', 'define']);
const BUNDLE_KEYS: ReadonlySet<string> = new Set([
  'entry',
  'format',
  'platform',
  'target',
  'sourcemap',
]);
const BROWSER_KEYS: ReadonlySet<string> = new Set(['build', 'dev', 'dist', 'timeout']);

/** Options for {@link buildLocalAddon}. */
export interface BuildLocalOptions {
  /** Skip only the browser (CEF) build; client and server still bundle. */
  noBrowser?: boolean;
  /** Optional reporter for the client/server/browser stages. */
  progress?: ProgressReporter;
  /** Stream the browser build command's output to stderr. */
  verbose?: boolean;
  /** Stage prefix, e.g. `[1/2] hud`; defaults to the addon's own name. */
  label?: string;
}

/**
 * Build one local addon into `<outDir>/<addon.name>`.
 *
 * `outDir` is resolved against `config.root` when relative, so callers may pass
 * either the configured resources directory or a path produced by joining it.
 * The resource name is used as a single directory name; uniqueness is already
 * enforced by ordering before the build runs.
 */
export async function buildLocalAddon(
  addon: ResolvedAddon,
  outDir: string,
  config: ProjectConfig,
  options: BuildLocalOptions = {},
): Promise<void> {
  if (addon.kind === 'prebuilt') return;

  const addonPackage = readAddonPackage(addon.dir);
  if (addonPackage.build === false) return;

  await assertSourceManifestSupported(addon);

  const buildConfig = table(addonPackage.build, BUILD_PATH);
  rejectUnknownKeys(buildConfig, BUILD_KEYS, BUILD_PATH);

  const define = readDefine(buildConfig['define']);
  const resourceDir = join(resolve(config.root, outDir), addon.name);
  const label = options.label ?? addon.name;
  const progress = options.progress;

  await bundle(
    addon,
    buildConfig['client'],
    'client',
    CLIENT_DEFAULTS,
    define,
    resourceDir,
    progress,
    label,
  );
  await bundle(
    addon,
    buildConfig['server'],
    'server',
    SERVER_DEFAULTS,
    define,
    resourceDir,
    progress,
    label,
  );
  if (options.noBrowser !== true) {
    progress?.stage(`${label}: browser`);
    await runBrowserBuild(addon.dir, resourceDir, readBrowser(buildConfig['browser']), {
      verbose: options.verbose,
      progress,
      projectRoot: config.root,
    });
  }
}

/**
 * Refuse a source addon whose manifest declares `shared_script`.
 *
 * The build writes `client.js` and `server.js` only, so the materialized
 * manifest would carry a line no file ever satisfies. The validator runs the
 * same check for `kind: 'source'`; running it here as well means a plain
 * `cybermp build` refuses the manifest instead of shipping it. A missing
 * manifest is not this check's business — materialization reports it first.
 *
 * Exported because `buildProject` runs it before the cleanup stage: a manifest
 * the build cannot honour must fail the run before anything is deleted, not
 * halfway through the tree.
 */
export async function assertSourceManifestSupported(addon: ResolvedAddon): Promise<void> {
  let text: string;
  try {
    text = await readFile(join(addon.dir, MANIFEST_FILENAME), 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw error;
  }

  if (hasUnsupportedSharedScript(parseManifest(text))) {
    throw new BuilderError('build.shared-unsupported', SHARED_SCRIPT_UNSUPPORTED);
  }
}

/** Bundle one entry, if it exists, to `<resourceDir>/<side>.js`. */
async function bundle(
  addon: ResolvedAddon,
  value: unknown,
  side: 'client' | 'server',
  defaults: BundleOptions,
  define: Record<string, string>,
  resourceDir: string,
  progress?: ProgressReporter,
  label?: string,
): Promise<void> {
  const options = readBundle(value, `${BUILD_PATH}.${side}`, defaults);
  const entry = resolve(addon.dir, options.entry);

  if (!isInside(addon.dir, entry)) {
    throw new BuilderError(
      'build.entry',
      `\`${BUILD_PATH}.${side}.entry\` must stay inside the addon, ` +
        `got ${JSON.stringify(options.entry)}`,
    );
  }
  if (!(await isFile(entry))) return;

  progress?.stage(`${label ?? addon.name}: ${side}`);
  try {
    await build({
      absWorkingDir: addon.dir,
      entryPoints: [entry],
      outfile: join(resourceDir, `${side}.js`),
      bundle: true,
      format: options.format,
      platform: options.platform,
      target: options.target,
      sourcemap: options.sourcemap,
      define,
      logLevel: 'silent',
    });
  } catch (error) {
    throw new BuilderError(
      `build.${side}-failed`,
      `${side} bundle of \`${addon.name}\` from \`${entry}\` failed: ${message(error)}`,
    );
  }
}

function readBundle(value: unknown, path: string, defaults: BundleOptions): BundleOptions {
  const raw = table(value, path);
  rejectUnknownKeys(raw, BUNDLE_KEYS, path);

  return {
    entry: optionalString(raw['entry'], `${path}.entry`) ?? defaults.entry,
    format: optionalOneOf(raw['format'], `${path}.format`, FORMATS) ?? defaults.format,
    platform: optionalOneOf(raw['platform'], `${path}.platform`, PLATFORMS) ?? defaults.platform,
    target: optionalString(raw['target'], `${path}.target`) ?? defaults.target,
    sourcemap: optionalBoolean(raw['sourcemap'], `${path}.sourcemap`) ?? defaults.sourcemap,
  };
}

function readDefine(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const raw = table(value, `${BUILD_PATH}.define`);
  const define: Record<string, string> = {};

  for (const [key, entry] of Object.entries(raw)) {
    if (typeof entry !== 'string') {
      throw badConfig(`${BUILD_PATH}.define.${key}`, 'a string', entry);
    }
    define[key] = entry;
  }
  return define;
}

function readBrowser(value: unknown): BrowserBuildConfig | undefined {
  if (value === undefined) return undefined;

  const path = `${BUILD_PATH}.browser`;
  const raw = table(value, path);
  rejectUnknownKeys(raw, BROWSER_KEYS, path);

  const browser: BrowserBuildConfig = {};
  const command = optionalString(raw['build'], `${path}.build`);
  if (command !== undefined) browser.build = command;
  const dev = optionalString(raw['dev'], `${path}.dev`);
  if (dev !== undefined) browser.dev = dev;
  const dist = optionalString(raw['dist'], `${path}.dist`);
  if (dist !== undefined) browser.dist = dist;
  const timeout = optionalPositiveInteger(raw['timeout'], `${path}.timeout`);
  if (timeout !== undefined) browser.timeout = timeout;
  return browser;
}

function table(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badConfig(path, 'an object', value);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
  table: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
): void {
  for (const key of Object.keys(table)) {
    if (allowed.has(key)) continue;
    throw new BuilderError(
      'build.bad-config',
      `unknown key \`${prefix}.${key}\` in \`package.json\``,
    );
  }
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw badConfig(path, 'a string', value);
  return value;
}

function optionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw badConfig(path, 'a boolean', value);
  return value;
}

function optionalPositiveInteger(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw badConfig(path, 'a positive integer of milliseconds', value);
  }
  return value;
}

function optionalOneOf<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw badConfig(path, `one of ${allowed.map((entry) => `\`${entry}\``).join(', ')}`, value);
  }
  return value as T;
}

function badConfig(path: string, expected: string, value: unknown): BuilderError {
  return new BuilderError(
    'build.bad-config',
    `\`${path}\` must be ${expected}, got ${describe(value)}`,
  );
}

function describe(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'string') return `a string (${JSON.stringify(value)})`;
  return `a ${typeof value}`;
}

/** A regular file; a missing entry is skipped, an uninspectable one is an error. */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return false;
    throw new BuilderError('build.entry', `cannot inspect \`${path}\`: ${message(error)}`);
  }
}

/** True when `target` is `root` or a descendant of it. */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
