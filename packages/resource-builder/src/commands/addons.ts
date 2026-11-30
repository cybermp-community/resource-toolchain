/**
 * The addon management commands: `add`, `remove`, `list`, `install`, `update`.
 *
 * They are the only code that writes `cybermp.config.json` and
 * `cybermp.lock.json` on the user's behalf, and they write each of them through
 * its documented surface: the `addons` keys of the config (via
 * {@link writeAddonConfig}) and the closed entry shape of the lock (via
 * {@link writeLock}). Nothing here re-serializes the rest of a project's
 * configuration.
 *
 * Source-specific work lives beside this module: `addons/sources/path.ts`
 * registers or snapshots local directories, `addons/sources/npm.ts` drives the
 * project's package manager and rolls a failed install back, and
 * `addons/sources/release.ts` downloads and verifies release archives. This
 * module decides what a successful install *means*: the order entry, the lock
 * entry, and what survives a failure.
 *
 * Failures never leave a half-installed addon: an npm install that fails
 * validation is removed by the package manager, a release that fails validation
 * is deleted from the work directory and never written to the lock, and a
 * copied local addon is removed if the copy does not validate.
 */
import { existsSync, globSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AddonError,
  type AddonPackage,
  readAddonPackage,
} from '@cybermp-community/addon';
import { readLock, writeLock, type LockEntry, type LockSource } from '../addons/lock.js';
import { resolveLocalAddons } from '../addons/local.js';
import { orderAddons } from '../addons/order.js';
import { verifyReleaseInstall } from '../addons/release.js';
import {
  addNpmAddon,
  detectPackageManager,
  rootDependencyFlags,
  runPackageManager,
  type PackageManager,
} from '../addons/sources/npm.js';
import { hashAddonDirectory, registerPathAddon } from '../addons/sources/path.js';
import { installRelease } from '../addons/sources/release.js';
import { parseAddonSpec, type AddonSpec } from '../addons/sources/spec.js';
import type { AddonSource, ResolvedAddon } from '../addons/types.js';
import {
  loadConfig,
  writeAddonConfig,
  type AddonConfigEdit,
  type ProjectConfig,
} from '../config.js';
import { BuilderError } from '../errors.js';
import { resolveNpmAddonsChecked } from '../project.js';

/** Options of {@link addAddon}, mirroring the `add` flags. */
export interface AddAddonOptions {
  /** Insert the addon first in `addons.order`. */
  first?: boolean;
  /** Insert the addon directly before this `addons.order` name. */
  before?: string;
  /** Insert the addon directly after this `addons.order` name. */
  after?: string;
  /** Release asset name or glob, required when a release ships several archives. */
  asset?: string;
  /** Snapshot a local path into `<root>/addons/<resource>` instead of registering it. */
  copy?: boolean;
  /** Package manager override for npm specs. */
  pm?: PackageManager;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
  /** Release API root override (a local server in tests). */
  apiBase?: string;
}

/** A removed addon, for the CLI's one-line report. */
export interface RemovedAddon {
  name: string;
  source: LockSource | 'npm' | 'local';
}

/** One row of {@link listAddons}. */
export interface AddonListing {
  name: string;
  version: string;
  source: AddonSource;
  /** 1-based position in the resolved load order; absent for a disabled addon. */
  order?: number;
}

/** Options of {@link installProject}. */
export interface InstallOptions {
  /** Package manager override. */
  pm?: PackageManager;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
}

/** What {@link installProject} did. */
export interface InstallReport {
  /** Package manager that would run (or ran) the dependency install. */
  packageManager: PackageManager;
  /** False when the project has no `package.json` and the package manager was skipped. */
  ranPackageManager: boolean;
  /** Release addons that were missing and restored from the lock. */
  restored: string[];
}

/** Options of {@link updateAddon}. */
export interface UpdateOptions {
  /** Release API root override (a local server in tests). */
  apiBase?: string;
}

/** What {@link updateAddon} did to one addon. */
export interface UpdateResult {
  name: string;
  /** `resolved` before the update. */
  from: string;
  /** `resolved` after the update. */
  to: string;
  /** False when the entry was pinned or already at the resolved version. */
  changed: boolean;
  /** True when the lock entry now pins a tag. */
  pinned: boolean;
}

/**
 * Install one addon from any source and record it in the project.
 *
 * - a path is validated and registered in `addons.local` (or snapshotted with
 *   `copy`), and gets a `path` lock entry with the directory hash;
 * - an npm package is installed with the project's package manager;
 * - a release or direct URL goes through `installRelease`, is validated in
 *   place, and gets a `release` lock entry with its URL, integrity and tag.
 *
 * The resource name is appended to `addons.order` unless it is already there;
 * `first`/`before`/`after` reposition it. Nothing is recorded until the addon
 * has validated.
 *
 * Errors keep the source's own codes (`spec.*`, `add.*`, `pm.*`, `npm.*`,
 * `release.*`) and validation failures keep the validator's code
 * (`package.missing-marker`, `manifest.*`, `path.*`, …).
 */
export async function addAddon(
  root: string,
  spec: string,
  options: AddAddonOptions = {},
): Promise<ResolvedAddon> {
  const config = await loadConfig(root);
  const parsed = parseAddonSpec(spec, { root: config.root });
  rejectMisplacedFlags(parsed, options);
  rejectPlacement(config.addons.order, options);

  let addon: ResolvedAddon;
  let localEntry: string | undefined;
  let lockEntry: LockEntry | undefined;

  switch (parsed.kind) {
    case 'path': {
      const registered = await registerPathAddon(config.root, parsed, {
        copy: options.copy === true,
      });
      addon = registered.addon;
      localEntry = registered.entry;
      lockEntry = {
        source: 'path',
        resolved: addon.version,
        path: registered.entry,
        integrity: registered.integrity,
      };
      break;
    }
    case 'npm': {
      addon = await addNpmAddon(config.root, parsed, {
        pm: options.pm,
        verbose: options.verbose,
      });
      break;
    }
    case 'release':
    case 'url': {
      const installed = await installRelease(parsed, {
        root: config.root,
        workDir: config.workDir,
        asset: options.asset,
        apiBase: options.apiBase,
        // Validate while the archive is staged, before it replaces an existing
        // install: a rejected addon never destroys the previous one.
        validate: true,
      });

      addon = {
        name: installed.name,
        dir: installed.dir,
        version: installed.version,
        source: 'release',
        requires: installed.requires,
        kind: 'prebuilt',
      };
      lockEntry = {
        source: 'release',
        resolved: installed.version,
        integrity: installed.integrity,
        url: installed.url,
      };
      if (installed.tag !== undefined) lockEntry.tag = installed.tag;
      if (installed.pinned !== undefined) lockEntry.pinned = installed.pinned;
      break;
    }
  }

  const edit: AddonConfigEdit = { order: insertOrder(config.addons.order, addon.name, options) };
  if (localEntry !== undefined) {
    edit.local = withEntry(config.addons.local, localEntry);
  }
  writeAddonConfig(config.root, edit);

  if (lockEntry !== undefined) {
    const lock = readLock(config.root);
    lock.addons[addon.name] = lockEntry;
    writeLock(config.root, lock);
  }

  return addon;
}

/**
 * Remove an addon by resource name or by npm package name.
 *
 * A lock entry (release or path) is deleted; an npm dependency is removed with
 * the package manager; a local addon that `cybermp create addon` registered is
 * dropped from `addons.local` and its directory deleted once no remaining glob
 * matches it. The resource name is dropped from `addons.order` and
 * `addons.disabled`, and a path entry that was registered in `addons.local` is
 * dropped from it — a broad glob that still matches the directory is left
 * alone, because it also covers other addons.
 *
 * Errors: `remove.not-found` when the lock, the project's `dependencies` and
 * `addons.local` all lack the name; `remove.outside-root` when a matched local
 * entry resolves outside the project; `pm.*` when the package manager fails.
 */
export async function removeAddon(
  root: string,
  nameOrPackage: string,
  options: { pm?: PackageManager; verbose?: boolean } = {},
): Promise<RemovedAddon> {
  const config = await loadConfig(root);
  const lock = readLock(config.root);

  let removed: RemovedAddon;
  let localEntry: string | undefined;
  let dependencyName: string | undefined;
  let localDir: string | undefined;

  const entry = lock.addons[nameOrPackage];
  if (entry !== undefined) {
    delete lock.addons[nameOrPackage];
    localEntry = entry.source === 'path' ? entry.path : undefined;
    writeLock(config.root, lock);
    removed = { name: nameOrPackage, source: entry.source };
  } else {
    const packageName = npmPackageFor(config.root, nameOrPackage);
    if (packageName !== undefined) {
      const pm = detectPackageManager(config.root, options.pm);
      const resourceName = installedResourceName(config.root, packageName);
      await runPackageManager(config.root, pm, ['remove', packageName, ...rootDependencyFlags(pm)], {
        verbose: options.verbose,
      });
      dependencyName = packageName;
      removed = { name: resourceName ?? nameOrPackage, source: 'npm' };
    } else {
      // `create addon` registers `./addons/<name>` in `addons.local` and writes
      // no lock entry: without this branch the addon could only be removed by
      // hand-editing the config.
      const local = localAddonFor(config.root, config.addons.local, nameOrPackage);
      if (local === undefined) {
        throw new BuilderError(
          'remove.not-found',
          `\`${nameOrPackage}\` is not a lock entry, a dependency or an \`addons.local\` addon of this project`,
        );
      }
      const realLocal = realDirectory(local.dir);
      if (realLocal === undefined || !isInside(config.root, realLocal)) {
        throw new BuilderError(
          'remove.outside-root',
          `the \`addons.local\` entry \`${local.entry}\` resolves outside the project root`,
        );
      }
      localEntry = local.entry;
      localDir = local.dir;
      removed = { name: nameOrPackage, source: 'local' };
    }
  }

  const names = new Set(
    [nameOrPackage, removed.name, dependencyName].filter(
      (name): name is string => name !== undefined,
    ),
  );
  const edit: AddonConfigEdit = {};
  const order = config.addons.order.filter((name) => !names.has(name));
  if (order.length !== config.addons.order.length) edit.order = order;
  const disabled = config.addons.disabled.filter((name) => !names.has(name));
  if (disabled.length !== config.addons.disabled.length) edit.disabled = disabled;
  let remainingLocal: string[] | undefined;
  if (localEntry !== undefined) {
    remainingLocal = config.addons.local.filter((pattern) => pattern !== localEntry);
    if (remainingLocal.length !== config.addons.local.length) edit.local = remainingLocal;
  }
  if (Object.keys(edit).length > 0) writeAddonConfig(config.root, edit);

  // Delete the directory only when the config no longer references it: a broad
  // glob such as `addons/*` still installs it, and deleting a directory the
  // config names would leave the project resolving an addon from nothing.
  if (localDir !== undefined && !isReferenced(config.root, remainingLocal ?? [], localDir)) {
    await rm(localDir, { recursive: true, force: true });
  }

  return removed;
}

/**
 * Resolve every installed addon with its load-order position.
 *
 * Local and npm addons are resolved the way a build resolves them — through
 * {@link resolveNpmAddonsChecked}, so a missing npm dependency fails with the
 * same `cybermp install` hint here as it does from `build`; release addons come
 * from the lock (their installed directory supplies the version and
 * requirements when it is still present). A stale
 * `addons.order`/`disabled`/`overrides` entry is ignored here instead of
 * failing the listing — `cybermp check` is the command that reports it.
 */
export async function listAddons(root: string): Promise<AddonListing[]> {
  const config = await loadConfig(root);
  const local = await resolveLocalAddons(config.root, config.addons.local);
  const npm = await resolveNpmAddonsChecked(config.root);
  const release = await releaseAddons(config);
  const addons = [...local, ...npm, ...release];

  const known = new Set(addons.map((addon) => addon.name));
  const order = config.addons.order.filter((name) => known.has(name));
  const disabled = config.addons.disabled.filter((name) => known.has(name));
  const ordered = orderAddons(addons, order, disabled);

  const position = new Map(ordered.map((addon, index) => [addon.name, index + 1]));
  const rows: AddonListing[] = ordered.map((addon) => ({
    name: addon.name,
    version: addon.version,
    source: addon.source,
    order: position.get(addon.name),
  }));

  for (const addon of addons
    .filter((candidate) => !position.has(candidate.name))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
    rows.push({ name: addon.name, version: addon.version, source: addon.source });
  }

  return rows;
}

/**
 * Install the project's dependencies and restore missing release addons.
 *
 * `<pm> install` restores npm addons from the package manager lockfile (and is
 * skipped when the project has no `package.json`). Every
 * `release` lock entry whose installation under `<workDir>/addons/` is gone or
 * no longer verifies — no install record, another archive, or files that changed
 * after installation — is downloaded again from the URL the lock recorded and
 * checked against the recorded integrity; a mismatch is `lock.integrity` and the
 * downloaded addon is removed. A `path` entry whose directory no longer exists is
 * `lock.path-missing` (re-add it, or remove it from the lock).
 */
export async function installProject(
  root: string,
  options: InstallOptions = {},
): Promise<InstallReport> {
  const config = await loadConfig(root);
  const pm = detectPackageManager(config.root, options.pm);
  // A project with only local addons has no `package.json`; running the package
  // manager there would fail on the missing manifest for nothing to install.
  const ranPackageManager = existsSync(join(config.root, 'package.json'));
  if (ranPackageManager) {
    await runPackageManager(config.root, pm, ['install'], { verbose: options.verbose });
  }

  const lock = readLock(config.root);
  const restored: string[] = [];

  for (const name of Object.keys(lock.addons).sort()) {
    const entry = lock.addons[name];
    if (entry === undefined || entry.source !== 'release') continue;

    const dir = join(config.workDir, 'addons', name);
    if (await verifiesReleaseInstall(name, dir, entry, config.workDir)) continue;
    if (entry.url === undefined) {
      throw new BuilderError(
        'lock.incomplete',
        `the release lock entry \`${name}\` has no \`url\`; re-add it with \`cybermp add\``,
      );
    }
    if (entry.integrity === undefined) {
      throw new BuilderError(
        'lock.incomplete',
        `the release lock entry \`${name}\` has no \`integrity\`; re-add it with \`cybermp add\` ` +
          'so the restored archive can be verified',
      );
    }

    const installed = await installRelease(parseAddonSpec(entry.url), {
      root: config.root,
      workDir: config.workDir,
    });
    if (installed.integrity !== entry.integrity) {
      await rm(installed.dir, { recursive: true, force: true }).catch(() => undefined);
      throw new BuilderError(
        'lock.integrity',
        `\`${name}\` from \`${entry.url}\` has ${installed.integrity}, but cybermp.lock.json ` +
          `records ${entry.integrity}; the release changed — run \`cybermp update ${name}\` ` +
          'once you trust it',
      );
    }
    restored.push(name);
  }

  for (const [name, entry] of Object.entries(lock.addons)) {
    if (entry.source !== 'path' || entry.path === undefined) continue;
    if (existsSync(resolve(config.root, entry.path))) continue;
    throw new BuilderError(
      'lock.path-missing',
      `the path addon \`${name}\` is missing at \`${entry.path}\`; restore the directory or remove the lock entry`,
    );
  }

  return { packageManager: pm, ranPackageManager, restored };
}

/**
 * True when the release installation at `dir` verifies against `entry`.
 *
 * `install` is the repair command the build's release-state errors name, so it
 * replaces an installation whose files no longer hash to its record instead of
 * leaving content nobody verified in place. Any failure — gone, no record,
 * another archive, changed files — means "install it from the lock below".
 */
async function verifiesReleaseInstall(
  name: string,
  dir: string,
  entry: LockEntry,
  workDir: string,
): Promise<boolean> {
  try {
    await verifyReleaseInstall(name, dir, entry, workDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Re-resolve addons from their source and rewrite the lock.
 *
 * Releases follow their source: an unpinned entry re-resolves the latest
 * release (or re-downloads a direct URL, whose content may move), `--to`
 * installs and pins that tag, and a pinned entry stays put without `--to`.
 * Path entries recompute their directory hash and version. With no name every
 * lock entry is updated.
 *
 * Errors: `update.unknown-addon` for a name the lock does not hold,
 * `update.unsupported` for `--to` on a source whose repository cannot be
 * derived, `lock.incomplete`/`lock.path-missing` for a broken entry, and the
 * release/validator codes for a failed install.
 */
export async function updateAddon(
  root: string,
  name?: string,
  to?: string,
  options: UpdateOptions = {},
): Promise<UpdateResult[]> {
  const config = await loadConfig(root);
  const lock = readLock(config.root);

  const names = name === undefined ? Object.keys(lock.addons).sort() : [name];
  if (names.length === 0) return [];

  const results: UpdateResult[] = [];

  for (const key of names) {
    const entry = lock.addons[key];
    if (entry === undefined) {
      throw new BuilderError(
        'update.unknown-addon',
        `\`${key}\` has no \`cybermp.lock.json\` entry; npm addons are updated by the ` +
          'package manager, and a new addon is installed with `cybermp add`',
      );
    }
    results.push(await updateEntry(config, key, entry, to, options));
  }

  writeLock(config.root, lock);
  return results;
}

/** Update one lock entry in place and report the change. */
async function updateEntry(
  config: ProjectConfig,
  name: string,
  entry: LockEntry,
  to: string | undefined,
  options: UpdateOptions,
): Promise<UpdateResult> {
  const from = entry.resolved;

  if (entry.source === 'path') {
    return updatePathEntry(config, name, entry, from, to);
  }

  if (entry.source !== 'release') {
    throw new BuilderError(
      'update.unsupported',
      `\`${name}\` is an \`${entry.source}\` entry; only release and path entries are updated here`,
    );
  }

  if (to === undefined && entry.pinned === true) {
    return { name, from, to: from, changed: false, pinned: true };
  }

  const installed = await installRelease(releaseSpecFor(entry, name, to), {
    root: config.root,
    workDir: config.workDir,
    apiBase: options.apiBase,
    // Same rule as `add`: the staged tree is validated before the update
    // replaces the working installation.
    validate: true,
  });

  const changed =
    from !== installed.version ||
    entry.integrity !== installed.integrity ||
    entry.url !== installed.url ||
    entry.tag !== installed.tag ||
    (entry.pinned === true) !== (installed.pinned === true);

  entry.resolved = installed.version;
  entry.integrity = installed.integrity;
  entry.url = installed.url;
  if (installed.tag !== undefined) entry.tag = installed.tag;
  else delete entry.tag;
  entry.pinned = installed.pinned === true;

  return { name, from, to: entry.resolved, changed, pinned: entry.pinned };
}

/** Recompute the hash and version of a local path entry. */
async function updatePathEntry(
  config: ProjectConfig,
  name: string,
  entry: LockEntry,
  from: string,
  to: string | undefined,
): Promise<UpdateResult> {
  if (to !== undefined) {
    throw new BuilderError(
      'update.unsupported',
      `\`${name}\` is a local path addon; check out the tag in its own repository and rerun ` +
        '`cybermp update` instead of passing --to',
    );
  }
  if (entry.path === undefined) {
    throw new BuilderError(
      'lock.incomplete',
      `the path lock entry \`${name}\` has no \`path\`; re-add it with \`cybermp add\``,
    );
  }

  const dir = resolve(config.root, entry.path);
  if (!existsSync(dir)) {
    throw new BuilderError(
      'lock.path-missing',
      `the path addon \`${name}\` is missing at \`${entry.path}\`; restore the directory`,
    );
  }

  let addonPackage: AddonPackage;
  try {
    addonPackage = readAddonPackage(dir);
  } catch (error) {
    if (error instanceof AddonError) {
      // `AddonError.message` already carries `<code>: `; the builder error adds
      // it again, so print the detail without its own prefix.
      const prefix = `${error.code}: `;
      const detail = error.message.startsWith(prefix)
        ? error.message.slice(prefix.length)
        : error.message;
      throw new BuilderError(error.code, `\`${entry.path}\`: ${detail}`);
    }
    throw error;
  }

  const integrity = await hashAddonDirectory(dir);
  const changed = from !== addonPackage.version || entry.integrity !== integrity;
  entry.resolved = addonPackage.version;
  entry.integrity = integrity;

  return { name, from, to: entry.resolved, changed, pinned: false };
}

/**
 * The spec to install for a release lock entry.
 *
 * `--to` needs the repository: it is derived from a GitHub/GitLab asset URL
 * (`owner/repo` in the path), because the lock intentionally stores only the
 * asset URL. Without `--to`, a repository URL re-resolves the latest release;
 * any other URL is re-downloaded as-is, which is the only "latest" a direct
 * link can have.
 */
function releaseSpecFor(entry: LockEntry, name: string, to: string | undefined): AddonSpec {
  const repository = entry.url === undefined ? undefined : repositoryFromUrl(entry.url);

  if (repository !== undefined) {
    return to === undefined
      ? { kind: 'release', host: repository.host, repo: repository.repo }
      : { kind: 'release', host: repository.host, repo: repository.repo, tag: to };
  }

  if (to !== undefined) {
    throw new BuilderError(
      'update.unsupported',
      `cannot resolve the repository of \`${name}\` from \`${entry.url ?? 'the lock'}\`; ` +
        `pin the tag explicitly with \`cybermp add gh:<owner>/<repo>@${to}\``,
    );
  }
  if (entry.url === undefined) {
    throw new BuilderError(
      'lock.incomplete',
      `the release lock entry \`${name}\` has no \`url\`; re-add it with \`cybermp add\``,
    );
  }
  return parseAddonSpec(entry.url);
}

/**
 * `owner/repo` (and host) encoded in a release asset URL. GitHub puts it in
 * `/owner/repo/releases/…`, GitLab in `/group/repo/-/releases/…` or in the API
 * project path; anything else has no derivable repository.
 */
function repositoryFromUrl(url: string): { host: 'github' | 'gitlab'; repo: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const segments = parsed.pathname.split('/').filter((segment) => segment !== '');

  if (parsed.hostname === 'api.github.com') {
    if (segments[0] !== 'repos' || segments.length < 3) return undefined;
    return { host: 'github', repo: `${segments[1]}/${segments[2]}` };
  }
  if (parsed.hostname === 'github.com') {
    if (segments.length < 3 || segments[2] !== 'releases') return undefined;
    return { host: 'github', repo: `${segments[0]}/${segments[1]}` };
  }

  const gitlabHost = process.env.GITLAB_HOST || 'gitlab.com';
  if (parsed.hostname !== gitlabHost) return undefined;

  if (segments[0] === 'api' && segments[1] === 'v4' && segments[2] === 'projects') {
    const project = segments[3];
    if (project === undefined) return undefined;
    return { host: 'gitlab', repo: decodeURIComponent(project) };
  }
  const releases = segments.indexOf('-');
  if (releases < 2 || segments[releases + 1] !== 'releases') return undefined;
  return { host: 'gitlab', repo: segments.slice(0, releases).join('/') };
}

/** Release lock entries as resolved addons, for {@link listAddons}. */
async function releaseAddons(config: ProjectConfig): Promise<ResolvedAddon[]> {
  const lock = readLock(config.root);
  const addons: ResolvedAddon[] = [];

  for (const [name, entry] of Object.entries(lock.addons)) {
    if (entry.source !== 'release') continue;
    const dir = join(config.workDir, 'addons', name);
    let installed: AddonPackage | undefined;
    try {
      installed = readAddonPackage(dir);
    } catch {
      installed = undefined;
    }

    addons.push({
      name,
      dir,
      version: installed?.version ?? entry.resolved,
      source: 'release',
      requires: installed?.requires ?? [],
      kind: 'prebuilt',
    });
  }

  return addons;
}

/** True when `--copy`/`--asset` was passed for a source that cannot use it. */
function rejectMisplacedFlags(spec: AddonSpec, options: AddAddonOptions): void {
  if (options.copy === true && spec.kind !== 'path') {
    throw new BuilderError('add.options', '--copy applies to a local path spec only');
  }
  if (
    options.asset !== undefined &&
    spec.kind !== 'release' &&
    spec.kind !== 'url'
  ) {
    throw new BuilderError('add.options', '--asset applies to a release or URL spec only');
  }
}

/**
 * Reject an ambiguous or dangling order placement before anything is installed,
 * so a bad flag cannot leave an addon installed and then fail on the ordering.
 */
function rejectPlacement(order: string[], options: AddAddonOptions): void {
  const placements = [
    options.first === true,
    options.before !== undefined,
    options.after !== undefined,
  ].filter(Boolean).length;
  if (placements > 1) {
    throw new BuilderError('add.options', '--first, --before and --after are mutually exclusive');
  }

  const anchor = options.before ?? options.after;
  if (anchor !== undefined && !order.includes(anchor)) {
    throw new BuilderError(
      'add.order-name',
      `\`${anchor}\` is not in \`addons.order\`; pass an existing resource name`,
    );
  }
}

/**
 * `order` with `name` inserted once. Without a placement flag an already listed
 * name keeps its position (re-adding must not reshuffle the project); with one,
 * the name moves to the requested spot.
 */
function insertOrder(order: string[], name: string, options: AddAddonOptions): string[] {
  const rest = order.filter((entry) => entry !== name);

  if (options.first === true) return [name, ...rest];
  if (options.before === undefined && options.after === undefined) {
    // Re-adding an addon keeps its position; only a placement flag moves it.
    return order.includes(name) ? order : [...order, name];
  }

  const anchor = options.before ?? options.after;
  if (anchor === undefined) return [...rest, name];
  const index = rest.indexOf(anchor);
  if (index === -1) {
    throw new BuilderError(
      'add.order-name',
      `\`${anchor}\` is not in \`addons.order\`; pass an existing resource name`,
    );
  }

  const at = options.before !== undefined ? index : index + 1;
  return [...rest.slice(0, at), name, ...rest.slice(at)];
}

/** `entries` with `entry` appended once, preserving the authored order. */
function withEntry(entries: string[], entry: string): string[] {
  return entries.includes(entry) ? entries : [...entries, entry];
}

/**
 * The root `package.json` `dependencies`, or `{}` when the project has none.
 * A malformed manifest is `remove.manifest`: the name being removed cannot be
 * classified without it.
 */
function projectDependencies(root: string): Record<string, unknown> {
  const file = join(root, 'package.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return {};
    throw new BuilderError('remove.manifest', `cannot read \`${file}\`: ${errorMessage(error)}`);
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new BuilderError(
      'remove.manifest',
      `invalid JSON in \`${file}\`: ${errorMessage(error)}`,
    );
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new BuilderError('remove.manifest', `\`${file}\` must contain a JSON object`);
  }
  const dependencies = (manifest as Record<string, unknown>)['dependencies'];
  if (dependencies === undefined) return {};
  if (typeof dependencies !== 'object' || dependencies === null || Array.isArray(dependencies)) {
    throw new BuilderError('remove.manifest', `\`dependencies\` in \`${file}\` must be an object`);
  }
  return dependencies as Record<string, unknown>;
}

/**
 * The npm package to remove for `nameOrPackage`.
 *
 * A declared package name is used as-is; a resource name is mapped to the
 * package whose installed `package.json` marker names it. The scan reads
 * `node_modules` directly instead of resolving the whole dependency graph, so
 * one unrelated missing dependency cannot stop `remove` from cleaning up the
 * name it was asked to remove.
 */
function npmPackageFor(root: string, nameOrPackage: string): string | undefined {
  const dependencies = projectDependencies(root);
  if (dependencies[nameOrPackage] !== undefined) return nameOrPackage;

  for (const packageName of Object.keys(dependencies)) {
    if (installedResourceName(root, packageName) === nameOrPackage) return packageName;
  }
  return undefined;
}

/** Resource name of the installed package `packageName`, from its own marker. */
function installedResourceName(root: string, packageName: string): string | undefined {
  const dir = join(root, 'node_modules', ...packageName.split('/'));
  try {
    return readAddonPackage(dir).resource;
  } catch {
    return undefined;
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * A literal `addons.local` entry whose addon marker names `name`.
 *
 * Only a literal path is a candidate: a glob (`addons/*`) describes a set of
 * addons and removing it would take the others with it, so a project that
 * registers an addon only through a glob is not removable by name. The entry
 * `cybermp create addon` writes is literal, which is the case this handles.
 */
function localAddonFor(
  root: string,
  patterns: readonly string[],
  name: string,
): { entry: string; dir: string } | undefined {
  for (const entry of patterns) {
    if (/[*?[\]{}()!]/.test(entry)) continue;
    const dir = resolve(root, entry);
    if (!isDirectory(dir)) continue;
    try {
      if (readAddonPackage(dir).resource === name) return { entry, dir };
    } catch {
      continue;
    }
  }
  return undefined;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Real path of `path`, or `undefined` when it cannot be resolved. */
function realDirectory(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * True when one of `patterns` still resolves to `dir`.
 *
 * A glob the platform refuses counts as a reference: refusing to delete is the
 * safe answer when the config cannot be evaluated.
 */
function isReferenced(root: string, patterns: readonly string[], dir: string): boolean {
  if (patterns.length === 0) return false;
  const target = realDirectory(dir);
  if (target === undefined) return false;

  let matches: string[];
  try {
    matches = globSync([...patterns], { cwd: root });
  } catch {
    return true;
  }
  return matches.some((match) => realDirectory(resolve(root, match)) === target);
}

/** True when `target` is `root` or a descendant of it. */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
