/**
 * `cybermp pack` — turn one resolved source addon into a staged prebuilt
 * package directory, optionally verified as an npm archive.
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
 *    sources and data assets included), the addon's `README`/`LICENSE` files
 *    and its `types/` directory when present (they belong to the registry page,
 *    not the resource), then {@link buildLocalAddon} writes
 *    `client.js`, `server.js` and the built `browser/` directory into the same
 *    directory. Its `browser/` subtree is skipped when copying because the
 *    build supplies it, exactly as materialization treats a source addon;
 * 3. a distribution `package.json` is written at the package root: the addon's
 *    own name/version/description/license/repository (each omitted when the
 *    addon declares none), `type:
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
 *    claims to be complete but is not. Without `--tarball` the directory is
 *    staged only; the report says so, because npm's inclusion rules were not
 *    checked;
 * 6. only then is a dedicated `.cybermp-pack.json` marker written and the
 *    staging directory moved to `<workDir>/pack/<name>` (or the `--out`
 *    directory). The marker records a sha256 inventory of every generated file
 *    — the distribution `package.json` and, with `--tarball`, the archive
 *    included, but never the marker itself. A previous output at the
 *    destination is renamed aside, not deleted; it is restored if the swap
 *    fails and removed only after the new package is in place.
 *
 * A destination may only be replaced when it carries the marker with a
 * supported `format`, the same `addon` name, and a directory that still
 * matches the recorded inventory exactly: an added, modified or missing file
 * (or a non-regular entry) refuses the pack before anything moves, so unknown
 * files are preserved. A format-1 marker is refused as legacy because it never
 * recorded its contents. The project root, the source addon, its realm
 * directories, any parent of the source addon, and any path that resolves to
 * one of them through a symlink are refused. The destination itself may not be
 * a symlink, so a destructive move never follows one. No recursive removal of
 * a destination is performed.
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
 * `pack.legacy-output` (format-1 output with no recorded inventory),
 * `pack.ownership` (a marked destination whose contents no longer match its
 * inventory), `pack.types-entry` (a `types/` directory without
 * `types/index.d.ts`), `pack.move`, `pack.tarball`, plus `manifest.*` from the manifest
 * parser, `build.*` from the local build, the validator's own codes on a
 * rejected package, and `pm.missing` / `pm.failed` from `--tarball`.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import {
  copyFile,
  cp,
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
const PACK_FORMAT = 3;

/** `package.json` is distribution metadata, never shippable addon content. */
const PACKAGE_JSON = 'package.json';

/**
 * Documentation a published package carries outside the resource itself.
 *
 * The registry page renders the package README and shows the license, and neither
 * comes from `resource.toml`, so `pack` copies them from the addon root when they
 * exist: `README.md`, any `README.<locale>.md`, and `LICENSE`/`LICENSE.md`. They
 * are ordinary package files, not addon content: the server never reads them.
 */
const README_PATTERN = /^README(\.[A-Za-z0-9_-]+)*\.md$/;
const LICENSE_FILENAMES: readonly string[] = ['LICENSE', 'LICENSE.md'];

/**
 * TypeScript declarations a consumer imports by package name.
 *
 * The directory is the addon author's hand-written contract for what the addon
 * exposes at runtime (REDscript classes, wrapped natives), not something the
 * toolchain generates. `types/index.d.ts` is the entry the distribution
 * `package.json` points at; a `types/` directory without it is refused rather
 * than shipped as a package that silently has no types.
 */
const TYPES_DIR = 'types';
const TYPES_ENTRY = 'types/index.d.ts';

/** The documentation files at the addon root, sorted, regular files only. */
function documentationFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => {
      if (!README_PATTERN.test(name) && !LICENSE_FILENAMES.includes(name)) return false;
      try {
        return lstatSync(join(dir, name)).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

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
   * `staged` when the directory was assembled but the package manager's
   * inclusion rules were not checked; `verified` when `--tarball` produced and
   * checked the archive. Only a verified artifact is safe to publish.
   */
  publication: 'staged' | 'verified';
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

  const target = await assertDestinationSafe(config, addon, destination);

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
      return { dir: destination, files, packageJson, publication: 'staged' };
    }

    let tarball: string | undefined;
    if (options.tarball === true) {
      progress?.stage(`packing ${addon.name}: tarball`);
      const name = await packTarball(staging, stagingRoot, config, packageJson, files, options);
      tarball = join(destination, name);
    }

    // The marker records a sha256 inventory of everything this pack generated
    // (the distribution `package.json` and the verified tarball included) so
    // the next pack can prove the directory still holds exactly that output.
    // It is written only after every check has passed and is never part of its
    // own inventory: a partial or rejected stage must not claim ownership.
    const inventory = await fileInventory(staging);
    await writeMarker(staging, addon, inventory, target);
    // Recheck immediately before the move: another pack (or anything else)
    // may have changed the destination while this one was assembling.
    if ((await assertDestinationSafe(config, addon, destination)) !== target) {
      throw new BuilderError('pack.bad-out', `\`${destination}\` changed location while packing`);
    }
    await publish(staging, target, addon);

    const report: PackReport = {
      dir: destination,
      files,
      packageJson,
      publication: tarball === undefined ? 'staged' : 'verified',
    };
    if (tarball !== undefined) report.tarball = tarball;
    if (report.publication === 'verified') {
      progress?.done(`packed ${addon.name} into ${destination}`);
    } else {
      progress?.done(`staged ${addon.name} into ${destination} (not verified for publication)`);
    }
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

  for (const name of documentationFiles(addon.dir)) {
    await copyFile(join(addon.dir, name), join(staging, name));
  }

  const typesDir = join(addon.dir, TYPES_DIR);
  if (existsSync(typesDir)) {
    if (!existsSync(join(addon.dir, TYPES_ENTRY))) {
      throw new BuilderError(
        'pack.types-entry',
        `addon \`${addon.name}\` has a \`${TYPES_DIR}/\` directory without \`${TYPES_ENTRY}\``,
      );
    }
    await cp(typesDir, join(staging, TYPES_DIR), { recursive: true });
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
    ...(root.license === undefined ? {} : { license: root.license }),
    ...(root.repository === undefined ? {} : { repository: root.repository }),
    ...(files.includes(TYPES_ENTRY)
      ? {
          types: `./${TYPES_ENTRY}`,
          exports: {
            '.': { types: `./${TYPES_ENTRY}` },
            './package.json': './package.json',
          },
        }
      : {}),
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
  /** The declared `license`, when it is a non-empty string. */
  license?: string;
  /**
   * The declared `repository`, when it names a location.
   *
   * npm compares `repository.url` with the repository the provenance bundle was
   * built from and rejects the upload when they disagree, so an addon published
   * with provenance has to carry it — and an addon that declares none gets none,
   * rather than a guessed URL.
   */
  repository?: string | { type?: string; url: string; directory?: string };
}

/**
 * A repository declaration worth publishing: a non-empty string, or an object
 * with a non-empty `url` (the field npm validates), keeping `type` and
 * `directory` when they are strings.
 */
function repositoryField(value: unknown): RootManifest['repository'] | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (!isRecord(value)) return undefined;
  const url = value['url'];
  if (typeof url !== 'string' || url.trim() === '') return undefined;
  const type = value['type'];
  const directory = value['directory'];
  return {
    ...(typeof type === 'string' && type.trim() !== '' ? { type } : {}),
    url,
    ...(typeof directory === 'string' && directory.trim() !== '' ? { directory } : {}),
  };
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
  const license = manifest['license'];
  const repository = repositoryField(manifest['repository']);
  return {
    name: typeof name === 'string' && name.trim() !== '' ? name : addon.name,
    ...(typeof description === 'string' && description.trim() !== ''
      ? { description }
      : {}),
    ...(typeof license === 'string' && license.trim() !== '' ? { license } : {}),
    ...(repository === undefined ? {} : { repository }),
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

/**
 * The marker that proves a destination is previous pack output.
 *
 * `files` is the generated inventory: every regular file this pack wrote,
 * package-relative and `/`-separated, with its sha256. It includes the
 * distribution `package.json` and, when `--tarball` ran, the archive. The
 * marker itself is never listed: it is state, not generated content, and a
 * self-referential hash cannot be verified.
 */
interface PackMarker {
  format: number;
  addon: string;
  version: string;
  /** Canonical destination this output was written to; absent before format 3. */
  out?: string;
  /** Present for format {@link PACK_FORMAT}; absent in legacy formats. */
  files?: Record<string, string>;
}

/** Write the marker (with its inventory) after validation; it is not published. */
async function writeMarker(
  staging: string,
  addon: ResolvedAddon,
  files: Record<string, string>,
  destination: string,
): Promise<void> {
  const marker: PackMarker = {
    format: PACK_FORMAT,
    addon: addon.name,
    version: addon.version,
    out: destination,
    files: sortRecord(files),
  };
  await writeFile(join(staging, PACK_MARKER), `${JSON.stringify(marker, null, 2)}\n`, { flag: 'wx' });
}

/**
 * Read the ownership marker of `dir`, or `undefined` when it is missing,
 * malformed, or reached through anything but a real directory and regular file.
 *
 * A legacy format-1 marker is returned without `files` so the caller can refuse
 * it with an explanation instead of treating it as a hand-managed directory.
 * A format-2 marker with an invalid inventory is unreadable: it cannot prove
 * ownership, so it must not authorize a replacement.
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
    if (
      typeof format !== 'number' ||
      !Number.isInteger(format) ||
      typeof addon !== 'string' ||
      addon === '' ||
      typeof version !== 'string'
    ) {
      return undefined;
    }
    if (version === '') return undefined;
    if (format !== PACK_FORMAT) return { format, addon, version };
    const out = parsed['out'];
    const files = parsed['files'];
    if (typeof out !== 'string' || out === '' || !isInventory(files)) return undefined;
    return { format, addon, version, out, files };
  } catch {
    return undefined;
  }
}

/** Every regular file under `root`, `/`-separated, without the marker. */
async function fileInventory(root: string): Promise<Record<string, string>> {
  const { files, unexpected } = await scanTree(root);
  const unsupported = [...unexpected, ...Object.keys(files).filter((path) => !isInventoryPath(path))];
  const detail = inventoryDetail('unexpected', unsupported);
  if (detail !== undefined) {
    throw new BuilderError('pack.ownership', `cannot record ownership of the staged output (${detail})`);
  }
  return files;
}

/** A directory scan: generated-file hashes plus entries pack could not own. */
interface TreeScan {
  /** Relative path -> sha256 for every regular file except the marker. */
  files: Record<string, string>;
  /** Entries that are not regular files (a symlink, socket, …). */
  unexpected: string[];
}

/**
 * Hash every regular file under `root` and record non-file entries.
 *
 * The walk never follows a symlink: `Dirent.isDirectory()` is false for one, so
 * it is recorded as unexpected rather than letting a checked directory point
 * somewhere else. The marker is excluded from both files and extras because it
 * is the record being compared, not generated content.
 */
async function scanTree(root: string): Promise<TreeScan> {
  const files: Record<string, string> = Object.create(null);
  const unexpected: string[] = [];

  const walk = async (prefix: string): Promise<void> => {
    const absolute = prefix === '' ? root : join(root, ...prefix.split('/'));
    const entries = await readdir(absolute, { withFileTypes: true });
    entries.sort((left, right) => compareStrings(left.name, right.name));
    for (const entry of entries) {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(path);
      } else if (path === PACK_MARKER) {
        continue;
      } else if (entry.isFile()) {
        files[path] = await sha256File(join(root, ...path.split('/')));
      } else {
        unexpected.push(path);
      }
    }
  };

  await walk('');
  return { files, unexpected };
}

/** sha256 of one file, lower-case hex: the inventory's unit of ownership. */
async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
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
 * Ownership is the marker plus the exact generated inventory it recorded, not
 * the presence of a `package.json`: any directory can have one, and a marker
 * copied from another pack names files that are not here. A destination that
 * resolves to the project root, the source addon, one of its realm directories,
 * or any parent of the source addon is refused through both its lexical path
 * and its real path, so a symlink alias cannot defeat the check. The destination
 * itself may not be a symlink.
 */
async function assertDestinationSafe(
  config: ProjectConfig,
  addon: ResolvedAddon,
  destination: string,
): Promise<string> {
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

  await assertOwnership(target, destination, addon.name, targetCanon);
  return targetCanon;
}

/**
 * Refuse `dir` unless it is this addon's pack output and still holds exactly
 * the files the marker recorded.
 *
 * Format 1 recorded no inventory; it cannot prove ownership of the directory's
 * contents, so it gets its own actionable refusal instead of a generic
 * "not pack output". A destination with added, modified or missing files — or
 * with an entry that is not a regular file — is refused before anything is
 * moved, which preserves every byte someone may have put there.
 */
async function assertOwnership(
  dir: string,
  display: string,
  addonName: string,
  expectedOut: string,
): Promise<void> {
  const marker = readPackMarker(dir);
  if (marker === undefined) {
    throw new BuilderError(
      'pack.out-exists',
      `\`${display}\` exists but is not previous pack output (no readable ` +
        `${PACK_MARKER} marker); move it or pass another --out`,
    );
  }
  if (marker.format < PACK_FORMAT) {
    const gap = marker.format === 2
      ? 'which recorded its files but not the destination it belongs to'
      : 'which did not record the files it generated';
    throw new BuilderError(
      'pack.legacy-output',
      `\`${display}\` is pack output in format ${marker.format}, ${gap}, so this builder ` +
        'cannot prove it owns the directory; move or remove it (or pass another --out) ' +
        'and pack again',
    );
  }
  if (marker.format !== PACK_FORMAT) {
    throw new BuilderError(
      'pack.out-exists',
      `\`${display}\` is pack output in format ${marker.format}; ` +
        `this builder replaces format ${PACK_FORMAT} only`,
    );
  }
  if (marker.addon !== addonName) {
    throw new BuilderError(
      'pack.out-exists',
      `\`${display}\` is pack output of addon \`${marker.addon}\`, not \`${addonName}\`; ` +
        'pass another --out',
    );
  }
  if (marker.out !== expectedOut) {
    throw new BuilderError(
      'pack.ownership',
      `\`${display}\` contains a marker copied from \`${marker.out ?? 'another location'}\`; ` +
        'this builder replaces only output written to the same destination. Move it or pass ' +
        'another --out',
    );
  }

  const recorded = marker.files ?? {};
  const scan = await scanTree(dir);
  const missing: string[] = [];
  const modified: string[] = [];
  for (const [path, hash] of Object.entries(recorded)) {
    const actual = scan.files[path];
    if (actual === undefined) missing.push(path);
    else if (actual !== hash) modified.push(path);
  }
  const added = Object.keys(scan.files).filter((path) => !Object.hasOwn(recorded, path));
  const details = [
    inventoryDetail('added', added),
    inventoryDetail('modified', modified),
    inventoryDetail('missing', missing),
    inventoryDetail('unexpected', scan.unexpected),
  ].filter((detail): detail is string => detail !== undefined);

  if (details.length === 0) return;

  throw new BuilderError(
    'pack.ownership',
    `\`${display}\` is previous pack output of addon \`${addonName}\`, but its contents no longer ` +
      `match the recorded inventory (${details.join('; ')}); this builder will not replace ` +
      'files it cannot prove it generated. Move it or pass another --out',
  );
}

/** `label a, b, c` for an ownership diagnostic, bounded for a huge directory. */
function inventoryDetail(label: string, paths: readonly string[]): string | undefined {
  if (paths.length === 0) return undefined;
  const sorted = [...paths].sort(compareStrings);
  const shown = sorted.slice(0, 8).join(', ');
  const rest = sorted.length - 8;
  return rest > 0 ? `${label} ${shown}, … (+${rest} more)` : `${label} ${shown}`;
}

/**
 * Move the assembled tree into place without deleting the previous output
 * first.
 *
 * An existing destination is renamed to a unique sibling and its marker and
 * recorded inventory are checked again at that new path: if a concurrent writer
 * replaced or edited it between the guard and this rename, the directory is
 * restored and the pack fails instead of deleting something it cannot prove it
 * generated. The backup is removed only after the new tree is in place; if the
 * swap or a restore fails, the backup is kept and its path is reported.
 */
async function publish(staging: string, destination: string, addon: ResolvedAddon): Promise<void> {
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
    try {
      await assertOwnership(backup, backup, addon.name, destination);
    } catch (error) {
      const detail = errorDetail(error);
      const restored = await restore(backup, destination);
      if (!restored) {
        throw new BuilderError(
          'pack.ownership',
          `\`${destination}\` changed while packing (${detail}); its previous contents are ` +
            `kept at \`${backup}\``,
        );
      }
      throw new BuilderError(
        'pack.ownership',
        `\`${destination}\` changed while packing (${detail}); it was left untouched`,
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

/** A marker inventory: non-empty package-relative paths and 64-char hashes. */
function isInventory(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  for (const [path, hash] of Object.entries(value)) {
    if (!isInventoryPath(path)) return false;
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return false;
  }
  return true;
}

/** A path a marker may record: relative, `/`-separated, not the marker itself. */
function isInventoryPath(path: string): boolean {
  if (path === '' || path === PACK_MARKER || path.startsWith('/') || path.includes('\\')) {
    return false;
  }
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** A copy of `record` with code-unit-sorted keys, so the marker is stable. */
function sortRecord(record: Record<string, string>): Record<string, string> {
  const sorted: Record<string, string> = Object.create(null);
  for (const path of Object.keys(record).sort(compareStrings)) {
    const hash = record[path];
    if (hash !== undefined) sorted[path] = hash;
  }
  return sorted;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A {@link BuilderError}'s message without the `code: ` prefix. */
function errorDetail(error: unknown): string {
  if (error instanceof BuilderError) {
    return error.message.slice(error.code.length + 2);
  }
  return errorMessage(error);
}
