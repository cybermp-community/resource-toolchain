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
 * 2. the package is assembled in a unique staging directory beside the
 *    destination: the manifest, every non-`browser/` `file` glob match (`.reds`
 *    sources and data assets included), then {@link buildLocalAddon} writes
 *    `client.js`, `server.js` and the built `browser/` directory into the same
 *    directory. Its `browser/` subtree is skipped when copying because the
 *    build supplies it, exactly as materialization treats a source addon;
 * 3. a distribution `package.json` is written at the package root: the addon's
 *    own name/version/description (description omitted when absent), `type:
 *    module`, `cybermp: { resource, requires?, build: false }` and a `files`
 *    array holding every produced path. No `private`, no `scripts` and no
 *    dependencies: the package is data, not a workspace;
 * 4. the assembled tree is checked against the built stage: every script,
 *    `cef_url` and `file` entry must resolve to a produced regular file,
 *    including `browser/` output, and a glob that matches nothing is an error
 *    rather than a dropped warning. Then {@link validateAddon} runs with
 *    `kind: 'prebuilt'`, the same verdict an installing project gets;
 * 5. `--tarball` produces the archive from that stage and verifies it before
 *    anything is swapped: npm's own dry-run file list is compared with the
 *    distribution `files`, and the real archive is listed (never extracted) so
 *    an always-ignored file such as `.npmrc` cannot produce a package that
 *    claims to be complete but is not;
 * 6. only then is a dedicated `.cybermp-pack.json` marker written and the
 *    staging directory moved to `<workDir>/pack/<name>` (or the `--out`
 *    directory). A previous output at the destination is renamed aside, not
 *    deleted; it is restored if the swap fails and removed only after the new
 *    package is in place.
 *
 * A destination may only be replaced when it carries the marker with a
 * supported `format` and the same `addon` name. The project root, the source
 * addon, its realm directories, any parent of the source addon, and any path
 * that resolves to one of them through a symlink are refused. The destination
 * itself may not be a symlink, so a destructive move never follows one. No
 * recursive removal of a destination is performed.
 *
 * The staging directory shares nothing with a build: no `resourcesDir`, no
 * `server.toml`, no `built.json` registry and no `.addons.json` record is read
 * or written. One write does land outside the pack output: the browser build
 * runs the addon's own browser command in `addons/<name>/browser` and leaves
 * its `dist` directory there, exactly as `cybermp build` does — `--dry-run`
 * runs it too.
 *
 * Errors keep stable `area.reason` codes: `pack.unknown-addon`,
 * `pack.not-source`, `pack.no-manifest`, `pack.read`, `pack.missing` (a
 * manifest path absent from the assembled tree), `pack.empty-pattern` (a
 * `file` glob with no regular-file match), `pack.reserved-path` (a manifest
 * entry naming pack metadata), `pack.bad-out`, `pack.out-exists`,
 * `pack.move`, `pack.tarball`, plus `manifest.*` from the manifest parser,
 * `build.*` from the local build, the validator's own codes on a rejected
 * package, and `pm.missing` / `pm.failed` from `--tarball`.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  filePatterns,
  isRemoteCefUrl,
  parseManifest,
  SCRIPT_KEYS,
  scriptList,
  validateAddon,
  type ResourceManifest,
} from '@cybermp-community/addon';
import { list } from 'tar';
import { expandFilePattern, isFileMatch, manifestPath } from '../addons/files.js';
import { MANIFEST_FILENAME } from '../addons/materialize.js';
import { detectPackageManager, runPackageManager } from '../addons/sources/npm.js';
import { ADDON_REALMS, type ResolvedAddon } from '../addons/types.js';
import { buildLocalAddon } from '../build/local.js';
import type { ProjectConfig } from '../config.js';
import { BuilderError, invalidAddonError } from '../errors.js';
import type { ProgressReporter } from '../progress.js';
import { resolveProject } from '../project.js';

/** The dedicated proof that a directory is previous `pack` output. */
const PACK_MARKER = '.cybermp-pack.json';

/** The only marker layout this version knows how to replace. */
const PACK_FORMAT = 1;

/** `package.json` is distribution metadata, never shippable addon content. */
const PACKAGE_JSON = 'package.json';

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
  /** Stream the browser build and the real tarball command's output to stderr. */
  verbose?: boolean;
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
 * leaves no staging directory and, unless a previous destination could not be
 * restored, no change to the destination: the swap is the last step, so a
 * rejected package never replaces a previous one.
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
  const destination =
    options.out === undefined ? join(packRoot, addon.name) : resolve(config.root, options.out);

  const target = assertDestinationSafe(config, addon, destination);

  const destinationParent = dirname(target);
  await mkdir(destinationParent, { recursive: true });
  // A unique sibling keeps the final rename on the destination's filesystem and
  // stops a concurrent pack from sharing (and deleting) another one's stage.
  const stagingRoot = await mkdtemp(
    join(destinationParent, '.cybermp-pack-staging-'),
  );
  const staging = join(stagingRoot, addon.name);

  try {
    progress?.stage(`packing ${addon.name}: assemble`);
    await mkdir(staging, { recursive: true });
    const manifest = await copyManifestAndFiles(addon, staging, [stagingRoot, target]);
    await buildLocalAddon(addon, stagingRoot, config, {
      progress: options.progress,
      verbose: options.verbose,
      label: addon.name,
    });

    const files = await listFiles(staging);
    // Coverage runs against the built stage and before the distribution
    // package.json exists: neither pack metadata nor its marker may stand in
    // for an input file the addon forgot to ship.
    await checkManifestCoverage(addon, manifest, staging, files);

    const packageJson = distributionPackage(addon, files, options.name);
    await writeFile(join(staging, PACKAGE_JSON), `${JSON.stringify(packageJson, null, 2)}\n`);

    progress?.stage(`packing ${addon.name}: validate`);
    const validation = await validateAddon(staging, { kind: 'prebuilt' });
    if (!validation.ok) {
      throw invalidAddonError(`packed addon \`${addon.name}\``, validation.issues);
    }

    if (options.dryRun === true) {
      progress?.done(`would pack ${addon.name} (${files.length} files)`);
      return { dir: destination, files, packageJson };
    }

    let tarball: string | undefined;
    if (options.tarball === true) {
      progress?.stage(`packing ${addon.name}: tarball`);
      const name = await packTarball(staging, stagingRoot, config, packageJson, files, options);
      tarball = join(destination, name);
    }

    // The marker is written only after every check has passed: a partial or
    // rejected stage must never claim ownership of a directory.
    await writeMarker(staging, addon);
    // Recheck immediately before the move: another pack (or anything else)
    // may have changed the destination while this one was assembling.
    if (assertDestinationSafe(config, addon, destination) !== target) {
      throw new BuilderError('pack.bad-out', `\`${destination}\` changed location while packing`);
    }
    await publish(staging, target, addon.name);

    const report: PackReport = { dir: destination, files, packageJson };
    if (tarball !== undefined) report.tarball = tarball;
    progress?.done(`packed ${addon.name} into ${destination}`);
    return report;
  } finally {
    // Only this pack's unique staging root is removed; the destination is
    // never recursively removed, here or anywhere else.
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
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
 *
 * The distribution `package.json` and the pack marker are reserved: a manifest
 * that names them is refused, so package metadata can never be mistaken for
 * addon content or overwrite the input the author meant to ship.
 */
async function copyManifestAndFiles(
  addon: ResolvedAddon,
  staging: string,
  outputPaths: readonly string[],
): Promise<ResourceManifest> {
  const text = await readManifestText(addon);
  const manifest = parseManifest(text);
  await writeFile(join(staging, MANIFEST_FILENAME), text);

  for (const pattern of filePatterns(manifest)) {
    for (const match of expandFilePattern(addon.dir, pattern, 'pack')) {
      // A custom output inside the addon is not source content.
      if (outputPaths.some((path) => isInside(path, match.real))) continue;
      if (isReservedPath(match.path)) {
        throw reservedPath(addon, pattern, match.path);
      }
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
    text = readFileSync(join(dir, PACKAGE_JSON), 'utf8');
  } catch (error) {
    throw new BuilderError(
      'pack.read',
      `cannot read \`${PACKAGE_JSON}\` of \`${dir}\`: ${errorMessage(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BuilderError(
      'pack.read',
      `invalid \`${PACKAGE_JSON}\` of \`${dir}\`: ${errorMessage(error)}`,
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
 * The builder-side pack check: every path `resource.toml` names must exist as a
 * produced regular file in the assembled stage.
 *
 * Patterns are expanded against the stage, not the source addon, so a
 * `browser/**` glob sees the built page and a missing source file cannot be
 * mistaken for an output the build happened to produce. A literal that exists
 * and a glob that matches at least one regular file are both required: the
 * prebuilt validator treats an empty pattern as a warning, and `pack` is the
 * place where that warning would become an incomplete package.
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
    const matches = expandFilePattern(staging, pattern, 'pack');
    const regular = matches.filter(isFileMatch);

    if (regular.length === 0) {
      if (!isGlobPattern(pattern)) {
        throw new BuilderError(
          'pack.missing',
          `\`file = ${JSON.stringify(pattern)}\` of addon \`${addon.name}\` is a literal path ` +
            `with no regular file in the packed package`,
        );
      }
      throw new BuilderError(
        'pack.empty-pattern',
        `\`file = ${JSON.stringify(pattern)}\` of addon \`${addon.name}\` matches no regular ` +
          'files in the packed package; a package must not silently drop the assets it declares',
      );
    }

    for (const match of regular) {
      await require(match.path, `file = ${JSON.stringify(pattern)} (matched \`${match.path}\`)`);
    }
  }
}

/**
 * Produce and verify the tarball from `staging`, returning its file name.
 *
 * The archive is written to a unique temporary directory, not into the
 * assembled tree, so an addon that legitimately ships a `.tgz` and an archive
 * name that collides with it cannot confuse which file the package manager
 * wrote. Verification uses `tar.list` (no extraction): npm's dry-run list is
 * compared with every expected distribution file, and the real archive's
 * members are compared the same way for every manager.
 */
async function packTarball(
  staging: string,
  stagingRoot: string,
  config: ProjectConfig,
  packageJson: Record<string, unknown>,
  files: readonly string[],
  options: PackOptions,
): Promise<string> {
  const pm = detectPackageManager(config.root);
  const expected = [...files, PACKAGE_JSON].sort(compareStrings);

  const artifactDir = await mkdtemp(join(stagingRoot, '.tarball-'));
  try {
    if (pm === 'npm') {
      const dryRun = await runPackageManager(staging, 'npm', ['pack', '--json', '--dry-run']);
      const listed = parseNpmPackJson(dryRun.stdout);
      assertSameFiles(listed, expected, '`npm pack --dry-run`');
    }

    const destinationFlag = pm === 'npm' || pm === 'pnpm';
    const before = destinationFlag ? undefined : new Set(readdirSync(staging));
    const args = destinationFlag
      ? ['pack', `--pack-destination=${relative(staging, artifactDir)}`]
      : ['pack'];
    const progress = options.verbose === true ? options.progress : undefined;
    await runPackageManager(staging, pm, args, {
      verbose: options.verbose,
      progress,
    });

    let archive: string;
    if (destinationFlag) {
      const produced = readdirSync(artifactDir).filter((entry) => entry.endsWith('.tgz'));
      const only = produced[0];
      if (produced.length !== 1 || only === undefined) {
        throw new BuilderError(
          'pack.tarball',
          `\`${pm} pack\` wrote ${produced.length} tarballs in \`${artifactDir}\`; expected one`,
        );
      }
      archive = join(artifactDir, only);
    } else {
      const produced = readdirSync(staging).filter(
        (entry) => entry.endsWith('.tgz') && before?.has(entry) !== true,
      );
      const only = produced[0];
      if (produced.length !== 1 || only === undefined) {
        throw new BuilderError(
          'pack.tarball',
          `\`${pm} pack\` wrote ${produced.length} new tarballs in \`${staging}\`; expected one`,
        );
      }
      archive = join(staging, only);
    }

    const name = basename(archive);
    const members = await archiveMembers(archive);
    assertSameFiles(members, expected, `tarball \`${name}\``);

    if (files.includes(name)) {
      throw new BuilderError(
        'pack.tarball',
        `the tarball name \`${name}\` collides with a packaged file; rerun with a different ` +
          '`--name` or version',
      );
    }

    // Joining the stage before the swap keeps the CLI's "tarball lives next to
    // the package" contract and leaves both files in the same atomic move.
    if (archive !== join(staging, name)) await rename(archive, join(staging, name));
    return name;
  } finally {
    await rm(artifactDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * File paths from `npm pack --json` output.
 *
 * npm 11 and older print a one-element JSON array; npm 12 prints an object
 * keyed by package name. Both forms carry `files` entries with relative paths.
 * Warnings on stdout would break a naive parse, so the first complete JSON
 * value is extracted explicitly and a malformed answer is a `pack.tarball`
 * failure rather than a silently skipped check.
 */
function parseNpmPackJson(stdout: string): string[] {
  const json = extractJsonValue(stdout);
  if (json === undefined) {
    throw new BuilderError(
      'pack.tarball',
      `\`npm pack --dry-run\` did not report its file list: ${preview(stdout)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new BuilderError(
      'pack.tarball',
      `cannot parse \`npm pack --dry-run\` output: ${errorMessage(error)}`,
    );
  }

  const report = unwrapPackReport(parsed);
  const entries = report['files'];
  if (!Array.isArray(entries)) {
    throw new BuilderError('pack.tarball', '`npm pack --dry-run` returned no file list');
  }

  const paths: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry['path'] !== 'string') {
      throw new BuilderError('pack.tarball', '`npm pack --dry-run` returned an invalid file entry');
    }
    paths.push(entry['path']);
  }
  return paths.sort(compareStrings);
}

/** Extract the first complete JSON object or array from noisy stdout. */
function extractJsonValue(text: string): string | undefined {
  const candidates = [text.indexOf('{'), text.indexOf('[')].filter((index) => index >= 0);
  if (candidates.length === 0) return undefined;
  const start = Math.min(...candidates);
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

/** Normalize the npm 11 array and the npm 12 name-keyed object to one report. */
function unwrapPackReport(parsed: unknown): Record<string, unknown> {
  if (Array.isArray(parsed)) {
    if (parsed.length === 1 && isRecord(parsed[0])) return parsed[0];
  } else if (isRecord(parsed)) {
    if (Array.isArray(parsed['files'])) return parsed;
    const values = Object.values(parsed);
    if (values.length === 1 && isRecord(values[0])) return values[0];
  }
  throw new BuilderError('pack.tarball', '`npm pack --dry-run` returned an unexpected result');
}

/** Compare an archive's regular-file members with the expected distribution. */
async function archiveMembers(file: string): Promise<string[]> {
  const members: string[] = [];
  try {
    await list({
      file,
      onReadEntry: (entry) => {
        if (entry.type !== 'File') return;
        members.push(normalizeArchivePath(entry.path));
      },
    });
  } catch (error) {
    throw new BuilderError(
      'pack.tarball',
      `cannot read the tarball \`${file}\`: ${errorMessage(error)}`,
    );
  }
  return members.sort(compareStrings);
}

/** Fail unless `actual` is exactly `expected`; both are sorted path lists. */
function assertSameFiles(actual: readonly string[], expected: readonly string[], context: string): void {
  const got = new Set(actual);
  const want = new Set(expected);
  const missing = expected.filter((path) => !got.has(path));
  const extra = actual.filter((path) => !want.has(path));
  if (missing.length === 0 && extra.length === 0) return;

  const details: string[] = [];
  if (missing.length > 0) details.push(`missing ${missing.join(', ')}`);
  if (extra.length > 0) details.push(`unexpected ${extra.join(', ')}`);
  throw new BuilderError(
    'pack.tarball',
    `${context} does not match the distribution files: ${details.join('; ')}`,
  );
}

/** Archive members may carry npm's `package/` prefix; the distribution does not. */
function normalizeArchivePath(path: string): string {
  return path.startsWith('package/') ? path.slice('package/'.length) : path;
}

/** The marker that proves a destination is previous pack output. */
interface PackMarker {
  format: number;
  addon: string;
  version: string;
}

/** Write the marker after validation; it is not part of the published files. */
async function writeMarker(staging: string, addon: ResolvedAddon): Promise<void> {
  const marker: PackMarker = {
    format: PACK_FORMAT,
    addon: addon.name,
    version: addon.version,
  };
  await writeFile(join(staging, PACK_MARKER), `${JSON.stringify(marker, null, 2)}\n`, { flag: 'wx' });
}

/**
 * Read the ownership marker of `dir`, or `undefined` when it is missing,
 * malformed, or reached through anything but a real directory and regular file.
 */
function readPackMarker(dir: string): PackMarker | undefined {
  try {
    if (!lstatSync(dir).isDirectory()) return undefined;
    const file = join(dir, PACK_MARKER);
    if (!lstatSync(file).isFile()) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(parsed)) return undefined;
    const format = parsed['format'];
    const addon = parsed['addon'];
    const version = parsed['version'];
    if (typeof format !== 'number' || typeof addon !== 'string' || typeof version !== 'string') {
      return undefined;
    }
    if (version === '') return undefined;
    return { format, addon, version };
  } catch {
    return undefined;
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
      } else if (entry.isFile() && path !== PACKAGE_JSON) {
        files.push(path);
      }
    }
  };

  await walk('');
  return files.sort(compareStrings);
}

/**
 * Refuse a destination that could destroy the project, an addon source or a
 * hand-managed tree.
 *
 * Ownership is the marker, not the presence of a `package.json`: any directory
 * can have one. A destination that resolves to the project root, the source
 * addon, one of its realm directories, or any parent of the source addon is
 * refused through both its lexical path and its real path, so a symlink alias
 * cannot defeat the check. The destination itself may not be a symlink.
 */
function assertDestinationSafe(
  config: ProjectConfig,
  addon: ResolvedAddon,
  destination: string,
): string {
  const target = resolve(destination);
  const info = lstatOrUndefined(target);
  if (info?.isSymbolicLink() === true) {
    throw new BuilderError(
      'pack.bad-out',
      `\`${destination}\` is a symbolic link; choose a real directory for --out`,
    );
  }
  if (info !== undefined && !info.isDirectory()) {
    throw new BuilderError('pack.bad-out', `\`${destination}\` exists and is not a directory`);
  }

  const targetCanon = canonicalPath(target, destination);
  const rootCanon = canonicalPath(config.root, config.root);
  const addonCanon = canonicalPath(addon.dir, addon.dir);

  if (targetCanon === rootCanon || isInside(targetCanon, rootCanon)) {
    throw new BuilderError(
      'pack.bad-out',
      `\`${destination}\` is the project root or contains it; ` +
        'choose a directory that does not replace the project',
    );
  }

  if (isInside(targetCanon, addonCanon)) {
    throw new BuilderError(
      'pack.bad-out',
      `\`${destination}\` is the source addon \`${addon.name}\` or contains it; ` +
        'pack output must not replace its input',
    );
  }

  for (const realm of ADDON_REALMS) {
    const realmDir = join(addon.dir, realm);
    const realmCanon = canonicalPath(realmDir, realmDir);
    if (isInside(realmCanon, targetCanon) || isInside(targetCanon, realmCanon)) {
      throw new BuilderError(
        'pack.bad-out',
        `\`${destination}\` overlaps the source realm directory \`${realmDir}\`; ` +
          'pack output must not replace its input',
      );
    }
  }

  if (info === undefined) return targetCanon;

  const marker = readPackMarker(target);
  if (marker === undefined) {
    throw new BuilderError(
      'pack.out-exists',
      `\`${destination}\` exists but is not previous pack output (no ${PACK_MARKER} marker); ` +
        'move it or pass another --out',
    );
  }
  if (marker.format !== PACK_FORMAT) {
    throw new BuilderError(
      'pack.out-exists',
      `\`${destination}\` is pack output in format ${marker.format}; ` +
        `this builder replaces format ${PACK_FORMAT} only`,
    );
  }
  if (marker.addon !== addon.name) {
    throw new BuilderError(
      'pack.out-exists',
      `\`${destination}\` is pack output of addon \`${marker.addon}\`, not \`${addon.name}\`; ` +
        'pass another --out',
    );
  }
  return targetCanon;
}

/**
 * Move the assembled tree into place without deleting the previous output
 * first.
 *
 * An existing destination is renamed to a unique sibling. Its marker is read
 * again at that new path: if a concurrent writer replaced it between the guard
 * and this rename, the directory is restored and the pack fails instead of
 * deleting something it does not own. The backup is removed only after the new
 * tree is in place; if the swap or a restore fails, the backup is kept and its
 * path is reported.
 */
async function publish(staging: string, destination: string, addonName: string): Promise<void> {
  const backup = uniqueSibling(destination, 'backup');
  let previousMoved = false;

  if (lstatOrUndefined(destination) !== undefined) {
    try {
      await rename(destination, backup);
      previousMoved = true;
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) {
        throw new BuilderError(
          'pack.move',
          `cannot move the previous package at \`${destination}\` aside: ${errorMessage(error)}`,
        );
      }
    }
  }

  if (previousMoved) {
    const marker = readPackMarker(backup);
    if (marker === undefined || marker.format !== PACK_FORMAT || marker.addon !== addonName) {
      const restored = await restore(backup, destination);
      if (!restored) {
        throw new BuilderError(
          'pack.out-exists',
          `\`${destination}\` changed while packing and is not owned by addon ` +
            `\`${addonName}\`; its previous contents are kept at \`${backup}\``,
        );
      }
      throw new BuilderError(
        'pack.out-exists',
        `\`${destination}\` changed while packing and is not owned by addon \`${addonName}\`; ` +
          'it was left untouched',
      );
    }
  }

  try {
    await renameIntoVacant(staging, destination);
  } catch (error) {
    let kept = '';
    if (previousMoved) {
      const restored = await restore(backup, destination);
      if (!restored) kept = `; the previous package is kept at \`${backup}\``;
    }
    throw new BuilderError(
      'pack.move',
      `cannot move the packed addon to \`${destination}\`: ${errorMessage(error)}${kept}`,
    );
  }

  if (previousMoved) {
    // Only after the new package is in place is the owned previous output
    // disposable. A cleanup failure leaves it recoverable rather than turning a
    // successful pack into an error.
    await rm(backup, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Restore a renamed-aside destination; false when something now occupies it. */
async function restore(backup: string, destination: string): Promise<boolean> {
  try {
    await renameIntoVacant(backup, destination);
    return true;
  } catch {
    return false;
  }
}

/** Do not let POSIX rename silently replace a newly occupied empty directory. */
async function renameIntoVacant(from: string, to: string): Promise<void> {
  // Windows cannot rename a directory over another directory, even if empty.
  if (process.platform === 'win32') {
    await rename(from, to);
    return;
  }

  // mkdir is exclusive: if anyone else has created the destination, leave it
  // alone. A successful rename replaces only the empty directory we reserved.
  await mkdir(to);
  const reserved = lstatOrUndefined(to);
  try {
    await rename(from, to);
  } catch (error) {
    const current = lstatOrUndefined(to);
    if (reserved !== undefined && current?.dev === reserved.dev && current.ino === reserved.ino) {
      await rmdir(to).catch(() => undefined);
    }
    throw error;
  }
}

/** A unique non-existent path beside `destination`, for the renamed backup. */
function uniqueSibling(destination: string, kind: string): string {
  const parent = dirname(destination);
  const base = basename(destination);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = join(parent, `.${base}.${kind}-${randomUUID()}`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new BuilderError(
    'pack.move',
    `cannot reserve a unique ${kind} path beside \`${destination}\``,
  );
}

/**
 * Resolve a path to its real location, tolerating components that do not exist
 * yet: the nearest existing ancestor is resolved through every symlink and the
 * remaining names are appended. A destination that is an alias of a protected
 * source therefore compares equal to that source.
 */
function canonicalPath(path: string, display: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ENOTDIR')) {
      throw new BuilderError(
        'pack.bad-out',
        `cannot resolve \`${display}\`: ${errorMessage(error)}`,
      );
    }
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(canonicalPath(parent, display), basename(absolute));
  }
}

/** `lstat` without following the final component; undefined when absent. */
function lstatOrUndefined(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return undefined;
    throw error;
  }
}

/** True when `path` is the `browser` directory or lies inside it. */
function isBrowserPath(path: string): boolean {
  return path === 'browser' || path.startsWith('browser/');
}

/**
 * True when a manifest path names pack metadata. Compared case-insensitively:
 * on a case-insensitive filesystem `Package.json` is the distribution manifest
 * even though the path differs by case.
 */
function isReservedPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === PACKAGE_JSON || lower === PACK_MARKER.toLowerCase();
}

/**
 * True when a `file` pattern contains glob syntax; a literal gets a different
 * diagnostic because "typo in a path" is not the same problem as "pattern
 * matched nothing".
 */
function isGlobPattern(pattern: string): boolean {
  return /[*?[\]{}()!]/.test(pattern);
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

/** A short single-line quote of a command's output for a diagnostic. */
function preview(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  return trimmed === '' ? 'no output' : trimmed.slice(0, 300);
}

function reservedPath(addon: ResolvedAddon, pattern: string, path: string): BuilderError {
  return new BuilderError(
    'pack.reserved-path',
    `\`file = ${JSON.stringify(pattern)}\` of addon \`${addon.name}\` matches \`${path}\`, ` +
      'which is pack metadata; remove it from resource.toml',
  );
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
