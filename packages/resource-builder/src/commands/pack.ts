/**
 * `cybermp pack` — turn one resolved source addon into a publishable prebuilt
 * package directory.
 *
 * A source addon is a workspace of realm packages plus a `resource.toml`; npm
 * cannot publish that as something another project can install as an addon,
 * because the installed package must already ship the built scripts, the
 * browser page and every file the manifest references. `pack` performs that
 * translation:
 *
 * 1. the addon is selected by resource name from {@link resolveProject}; a
 *    name that matches nothing is `pack.unknown-addon` and a prebuilt addon is
 *    `pack.not-source` (it is already in publishable shape);
 * 2. the package is assembled in `<workDir>/pack/.staging/<name>`: the
 *    manifest, every non-`browser/` `file` glob match (`.reds` sources and data
 *    assets included), then {@link buildLocalAddon} writes `client.js`,
 *    `server.js` and the built `browser/` directory into the same directory.
 *    Its `browser/` subtree is skipped when copying because the build supplies
 *    it, exactly as materialization treats a source addon;
 * 3. a distribution `package.json` is written at the package root: the addon's
 *    own name/version/description (description omitted when absent), `type:
 *    module`, `cybermp: { resource, requires?, build: false }` and a `files`
 *    array holding every produced path — so npm cannot drop a file the
 *    manifest references. No `private`, no `scripts`, no dependencies: the
 *    package is data, not a workspace;
 * 4. the assembled tree is checked twice: the builder-side coverage check
 *    (every manifest-referenced path is in `files` and exists on disk) and
 *    {@link validateAddon} with `kind: 'prebuilt'`, the same verdict an
 *    installing project gets;
 * 5. only then is the staging directory moved to `<workDir>/pack/<name>` (or
 *    the `--out` directory), and the `.staging` parent removed once it is
 *    empty. `--dry-run` stops before the move, reports what would be written
 *    and removes staging the same way.
 *
 * The staging directory shares nothing with a build: no `resourcesDir`, no
 * `server.toml`, no `built.json` registry and no `.addons.json` record is read
 * or written. One write does land outside the pack output: the browser build
 * runs the addon's own browser command in `addons/<name>/browser` and leaves
 * its `dist` directory there, exactly as `cybermp build` does — `--dry-run`
 * runs it too. Everything else `pack` writes, its package output included,
 * stays under `<workDir>/pack` (or the `--out` destination).
 *
 * Errors keep stable `area.reason` codes: `pack.unknown-addon`,
 * `pack.not-source`, `pack.no-manifest`, `pack.read`, `pack.missing` (a
 * manifest path absent from the assembled tree), `pack.bad-out`,
 * `pack.out-exists`, `pack.move`, `pack.tarball`, plus `manifest.*` from the
 * manifest parser, `build.*` from the local build, the validator's own codes
 * on a rejected package, and `pm.missing` / `pm.failed` from `--tarball`.
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  filePatterns,
  isRemoteCefUrl,
  parseManifest,
  SCRIPT_KEYS,
  scriptList,
  validateAddon,
  type ResourceManifest,
} from '@cybermp-community/addon';
import { expandFilePattern, isFileMatch, manifestPath } from '../addons/files.js';
import { MANIFEST_FILENAME } from '../addons/materialize.js';
import { detectPackageManager, runPackageManager } from '../addons/sources/npm.js';
import type { ResolvedAddon } from '../addons/types.js';
import { buildLocalAddon } from '../build/local.js';
import type { ProjectConfig } from '../config.js';
import { BuilderError, invalidAddonError } from '../errors.js';
import type { ProgressReporter } from '../progress.js';
import { resolveProject } from '../project.js';

/** Options of {@link packAddon}, mirroring the `pack` flags. */
export interface PackOptions {
  /**
   * Directory to write the package into. Default `<workDir>/pack/<name>`; a
   * relative value resolves against the project root.
   */
  out?: string;
  /**
   * npm name of the packed package. Default: the addon root `package.json`'s
   * own name (the resource name when it declares none).
   */
  name?: string;
  /** Run `<pm> pack` in the destination and report the tarball it wrote. */
  tarball?: boolean;
  /** Assemble, validate and print, but write no output directory. */
  dryRun?: boolean;
  /** Optional reporter for the assemble/validate/tarball stages. */
  progress?: ProgressReporter;
}

/** What one pack did, for the CLI to print and for callers to inspect. */
export interface PackReport {
  /** Absolute destination directory (not created by a dry run). */
  dir: string;
  /** Every produced package-relative path, `/`-separated, sorted. */
  files: string[];
  /** Absolute path of the tarball when `--tarball` ran and produced one. */
  tarball?: string;
  /**
   * The distribution `package.json` that was written — or that a dry run would
   * write. It is part of the report so `--dry-run` can print the manifest
   * without leaving a package behind.
   */
  packageJson: Record<string, unknown>;
}

/**
 * Pack the source addon `addonName` of the project at `root`.
 *
 * `progress` receives the same kind of stage lines a build does. A failure
 * leaves no staging directory and no destination: the move is the last step,
 * so a rejected package never replaces a previous one.
 */
export async function packAddon(
  root: string,
  addonName: string,
  options: PackOptions = {},
): Promise<PackReport> {
  try {
    return await runPack(root, addonName, options);
  } catch (error) {
    options.progress?.fail();
    throw error;
  }
}

/** The pack itself; {@link packAddon} frames a failure for the reporter. */
async function runPack(
  root: string,
  addonName: string,
  options: PackOptions,
): Promise<PackReport> {
  const progress = options.progress;
  progress?.stage(`packing ${addonName}`);

  const { config, addons } = await resolveProject(root);
  const addon = addons.find((entry) => entry.name === addonName);
  if (addon === undefined) {
    throw new BuilderError(
      'pack.unknown-addon',
      `\`${addonName}\` matches no addon in this project; known resources: ${listNames(addons)}`,
    );
  }
  if (addon.kind !== 'source') {
    throw new BuilderError(
      'pack.not-source',
      `\`${addonName}\` is a prebuilt addon; \`pack\` assembles source addons only`,
    );
  }

  const packRoot = join(config.workDir, 'pack');
  const stagingRoot = join(packRoot, '.staging');
  const staging = join(stagingRoot, addon.name);
  const destination =
    options.out === undefined ? join(packRoot, addon.name) : resolve(config.root, options.out);

  await assertDestinationSafe(config, destination);

  progress?.stage(`packing ${addon.name}: assemble`);
  await rm(staging, { recursive: true, force: true });

  try {
    await mkdir(staging, { recursive: true });
    const manifest = await copyManifestAndFiles(addon, staging);
    await buildLocalAddon(addon, stagingRoot, config, {
      progress: options.progress,
      label: addon.name,
    });

    const files = await listFiles(staging);
    const packageJson = distributionPackage(addon, files, options.name);
    await writeFile(join(staging, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`);

    await checkManifestCoverage(addon, manifest, staging, files);

    progress?.stage(`packing ${addon.name}: validate`);
    const validation = await validateAddon(staging, { kind: 'prebuilt' });
    if (!validation.ok) {
      throw invalidAddonError(`packed addon \`${addon.name}\``, validation.issues);
    }

    if (options.dryRun === true) {
      await clearStaging(staging, stagingRoot);
      progress?.done(`would pack ${addon.name} (${files.length} files)`);
      return { dir: destination, files, packageJson };
    }

    await publish(staging, destination);
    await pruneStagingRoot(stagingRoot);

    const report: PackReport = { dir: destination, files, packageJson };
    if (options.tarball === true) {
      progress?.stage(`packing ${addon.name}: tarball`);
      report.tarball = await packTarball(destination, config, packageJson);
    }

    progress?.done(`packed ${addon.name} into ${destination}`);
    return report;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Copy `resource.toml` and every `file` glob match the package ships.
 *
 * A source addon's `browser/` subtree is the build's output, not a shipped
 * source tree, so matches under it are skipped here and written by
 * {@link buildLocalAddon} instead. Non-file matches (directories a broad
 * glob swept up, broken links) are skipped like materialization does. The
 * manifest text is copied verbatim: project overrides belong to a build, not
 * to the distributable package.
 */
async function copyManifestAndFiles(
  addon: ResolvedAddon,
  staging: string,
): Promise<ResourceManifest> {
  const text = await readManifestText(addon);
  const manifest = parseManifest(text);
  await writeFile(join(staging, MANIFEST_FILENAME), text);

  for (const pattern of filePatterns(manifest)) {
    for (const match of expandFilePattern(addon.dir, pattern, 'pack')) {
      if (isBrowserPath(match.path) || !isFileMatch(match)) continue;
      const target = join(staging, ...match.path.split('/'));
      await mkdir(dirname(target), { recursive: true });
      await copyFile(match.real, target);
    }
  }

  return manifest;
}

/** `resource.toml` of the addon, or `pack.no-manifest` / `pack.read`. */
async function readManifestText(addon: ResolvedAddon): Promise<string> {
  try {
    return await readFile(join(addon.dir, MANIFEST_FILENAME), 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      throw new BuilderError(
        'pack.no-manifest',
        `addon \`${addon.name}\` has no ${MANIFEST_FILENAME} in \`${addon.dir}\``,
      );
    }
    throw new BuilderError(
      'pack.read',
      `cannot read ${MANIFEST_FILENAME} of addon \`${addon.name}\`: ${errorMessage(error)}`,
    );
  }
}

/**
 * The `package.json` the published addon carries.
 *
 * `files` is the produced tree (minus `package.json` itself, which npm always
 * includes), so nothing the manifest references can be dropped by the
 * packlist. `requires` is omitted when empty, matching the addon marker's own
 * shape; the addon root's `description` is copied only when it declares one —
 * the root manifest is read once for both fields, and inventing text would put
 * a false claim on npm.
 */
function distributionPackage(
  addon: ResolvedAddon,
  files: readonly string[],
  overrideName: string | undefined,
): Record<string, unknown> {
  const root = readRootManifest(addon);

  const marker: Record<string, unknown> = { resource: addon.name };
  if (addon.requires.length > 0) marker['requires'] = [...addon.requires];
  marker['build'] = false;

  return {
    name: overrideName ?? root.name,
    version: addon.version,
    ...(root.description === undefined ? {} : { description: root.description }),
    type: 'module',
    cybermp: marker,
    files: [...files],
  };
}

/** The addon root fields `pack` copies into the distribution package. */
interface RootManifest {
  /** npm package name; the resource name when the manifest declares none. */
  name: string;
  /** The declared `description`, when it is a non-empty string. */
  description?: string;
}

/**
 * Read `<addon>/package.json` once for the fields the distribution manifest
 * copies.
 *
 * Resolution already read and validated the same file (its `cybermp` marker is
 * what made the addon a source addon), so a failure here is `pack.read` rather
 * than a second `package.*` verdict.
 */
function readRootManifest(addon: ResolvedAddon): RootManifest {
  const dir = addon.dir;
  let text: string;
  try {
    text = readFileSync(join(dir, 'package.json'), 'utf8');
  } catch (error) {
    throw new BuilderError(
      'pack.read',
      `cannot read \`package.json\` of \`${dir}\`: ${errorMessage(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BuilderError(
      'pack.read',
      `invalid \`package.json\` of \`${dir}\`: ${errorMessage(error)}`,
    );
  }

  const manifest = isRecord(parsed) ? parsed : {};
  const name = manifest['name'];
  const description = manifest['description'];
  return {
    name: typeof name === 'string' && name.trim() !== '' ? name : addon.name,
    ...(typeof description === 'string' && description.trim() !== ''
      ? { description }
      : {}),
  };
}

/**
 * The builder-side pack check: every path `resource.toml` names must be in the
 * produced `files` list and exist in the assembled tree.
 *
 * The validator's own path pass runs on the same tree, but it only needs the
 * paths to exist; publishing additionally needs them inside `files`, because a
 * file that is present locally and absent from the tarball is the failure mode
 * `pack` exists to prevent. `browser/` glob matches are skipped for the same
 * reason they are not copied: the built page is what ships.
 */
async function checkManifestCoverage(
  addon: ResolvedAddon,
  manifest: ResourceManifest,
  staging: string,
  files: readonly string[],
): Promise<void> {
  const produced = new Set(files);

  const require = async (path: string, label: string): Promise<void> => {
    if (produced.has(path) && (await isFile(join(staging, ...path.split('/'))))) return;
    throw new BuilderError(
      'pack.missing',
      `\`${label}\` of addon \`${addon.name}\` is referenced by ${MANIFEST_FILENAME} but missing ` +
        `from the packed package; the built tree has: ` +
        `${files.length === 0 ? 'no files' : files.join(', ')}`,
    );
  };

  await require(MANIFEST_FILENAME, MANIFEST_FILENAME);

  for (const key of SCRIPT_KEYS) {
    for (const value of scriptList(manifest, key)) {
      await require(manifestPath(value, key, 'pack'), `${key} = ${JSON.stringify(value)}`);
    }
  }

  const cefUrl = manifest.cef_url;
  if (cefUrl !== undefined && !isRemoteCefUrl(cefUrl)) {
    await require(manifestPath(cefUrl, 'cef_url', 'pack'), `cef_url = ${JSON.stringify(cefUrl)}`);
  }

  for (const pattern of filePatterns(manifest)) {
    for (const match of expandFilePattern(addon.dir, pattern, 'pack')) {
      if (isBrowserPath(match.path) || !isFileMatch(match)) continue;
      await require(match.path, `file = ${JSON.stringify(pattern)} (matched \`${match.path}\`)`);
    }
  }
}

/** Every regular file under `root`, `/`-separated and sorted; `package.json` excluded. */
async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];

  const walk = async (prefix: string): Promise<void> => {
    const entries = await readdir(join(root, prefix), { withFileTypes: true });
    entries.sort((left, right) => compareStrings(left.name, right.name));
    for (const entry of entries) {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile() && path !== 'package.json') {
        files.push(path);
      }
    }
  };

  await walk('');
  return files.sort(compareStrings);
}

/**
 * Refuse a destination that could destroy the project or a hand-managed tree.
 *
 * The project root and any directory containing it are off limits (moving the
 * package there would replace the project itself). An existing directory is
 * replaced only when it looks like a package (has a `package.json`, which every
 * pack writes), so a mistyped `--out` cannot delete an unrelated directory.
 */
async function assertDestinationSafe(config: ProjectConfig, destination: string): Promise<void> {
  const target = resolve(destination);

  if (target === config.root || isInside(target, config.root)) {
    throw new BuilderError(
      'pack.bad-out',
      `\`${destination}\` is the project root or contains it; ` +
        'choose a directory outside the project',
    );
  }

  let info;
  try {
    info = await stat(target);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw new BuilderError(
      'pack.bad-out',
      `cannot inspect \`${destination}\`: ${errorMessage(error)}`,
    );
  }

  if (!info.isDirectory()) {
    throw new BuilderError('pack.bad-out', `\`${destination}\` exists and is not a directory`);
  }
  if (!existsSync(join(target, 'package.json'))) {
    throw new BuilderError(
      'pack.out-exists',
      `\`${destination}\` exists and is not a package directory (no package.json); ` +
        'move it or pass another --out',
    );
  }
}

/**
 * Remove the pack's staging tree and the `.staging` parent it leaves empty.
 *
 * The parent is shared by every pack of the run, so it is only removed when
 * nothing else is in it; an error path (another addon still assembling) keeps
 * it. The destination itself is never touched here.
 */
async function clearStaging(staging: string, stagingRoot: string): Promise<void> {
  await rm(staging, { recursive: true, force: true });
  await pruneStagingRoot(stagingRoot);
}

/** Drop an empty `.staging` directory; another pack's tree (or none) is left alone. */
async function pruneStagingRoot(stagingRoot: string): Promise<void> {
  try {
    await rmdir(stagingRoot);
  } catch (error) {
    // ENOENT: already gone. ENOTEMPTY: another pack is still assembling.
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTEMPTY')) return;
    throw new BuilderError(
      'pack.move',
      `cannot remove the staging directory \`${stagingRoot}\`: ${errorMessage(error)}`,
    );
  }
}

/** Move the assembled tree into place, removing a previous package first. */
async function publish(staging: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  await rm(destination, { recursive: true, force: true });

  try {
    await rename(staging, destination);
  } catch (error) {
    // A destination on another filesystem cannot be renamed into; copy and
    // drop the staging tree instead, so the result is the same either way.
    if (!isErrno(error, 'EXDEV')) {
      throw new BuilderError(
        'pack.move',
        `cannot move the packed addon to \`${destination}\`: ${errorMessage(error)}`,
      );
    }
    await cp(staging, destination, { recursive: true });
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Run `<pm> pack` in the destination and return the tarball it wrote.
 *
 * The expected name is npm's own convention (`@scope/pkg` → `scope-pkg-<v>.tgz`).
 * A package manager that names it differently is still accepted when it left
 * exactly one `.tgz` behind; anything else is `pack.tarball`, never a silently
 * missing path.
 */
async function packTarball(
  destination: string,
  config: ProjectConfig,
  packageJson: Record<string, unknown>,
): Promise<string> {
  const pm = detectPackageManager(config.root);
  await runPackageManager(destination, pm, ['pack']);

  const expected = tarballName(
    String(packageJson['name'] ?? ''),
    String(packageJson['version'] ?? ''),
  );
  const file = join(destination, expected);
  if (await isFile(file)) return file;

  const candidates = (await readdir(destination)).filter((entry) => entry.endsWith('.tgz'));
  if (candidates.length === 1) return join(destination, candidates[0] as string);

  throw new BuilderError(
    'pack.tarball',
    `\`${pm} pack\` did not produce \`${expected}\` in \`${destination}\``,
  );
}

/** npm's tarball name for a package: the scope separator becomes a dash. */
function tarballName(name: string, version: string): string {
  const base = name.startsWith('@') ? name.slice(1) : name;
  return `${base.replace(/\//g, '-')}-${version}.tgz`;
}

/** True when `path` is the `browser` directory or lies inside it. */
function isBrowserPath(path: string): boolean {
  return path === 'browser' || path.startsWith('browser/');
}

/** True when `target` is `root` or a descendant of it. */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** `a, b` for the error message of an unknown addon; `none` when empty. */
function listNames(addons: readonly ResolvedAddon[]): string {
  return addons.length === 0 ? 'none' : addons.map((addon) => addon.name).join(', ');
}

/** Code-unit comparison: the same answer on every host and locale. */
function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
