/**
 * Local path addons: register a directory that is already in the project, or
 * snapshot one into it with `--copy`.
 *
 * A path addon is not an installation. Without `--copy` the project only gains
 * a glob in `addons.local` — the directory keeps living where the author put
 * it, and edits are picked up on the next build. The spec's spelling is stored
 * verbatim (`./addons/hud` stays `./addons/hud`), because `cybermp.config.json`
 * is committed and the recorded entry should read exactly like the command that
 * wrote it. `addons.local` is a list of project-relative globs, so a path that
 * leaves the project (`../shared/hud`) cannot be registered that way; it is
 * `add.path-outside`, with `--copy` named as the way to bring it in.
 *
 * `--copy` takes a snapshot into `<root>/addons/<resource>`: sources, tests and
 * build leftovers are part of the addon, but `node_modules` and `.git` are
 * installation state, not content, and are skipped. An existing destination is
 * never overwritten — replacing a directory the user may have edited is
 * `add.exists` rather than a silent merge.
 *
 * Every addon is validated before the config is touched, and a copied tree is
 * validated again in place so a failed copy is removed instead of being left
 * half-registered. The returned addon is `source: 'local'`; the directory hash
 * (`sha256-…` over sorted relative paths and their bytes) is what the lock file
 * records so `cybermp update` can tell a changed local addon.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { cp, mkdir, realpath, rm } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AddonError,
  type AddonPackage,
  readAddonPackage,
  validateAddon,
} from '@cybermp-community/addon';
import { BuilderError, invalidAddonError } from '../../errors.js';
import { INSTALL_RECORD_FILENAME } from '../installRecord.js';
import type { ResolvedAddon } from '../types.js';
import type { PathAddonSpec } from './spec.js';

/** Options for {@link registerPathAddon}. */
export interface PathAddonOptions {
  /** Copy a snapshot into `<root>/addons/<resource>` instead of registering a glob. */
  copy?: boolean;
}

/** A registered path addon plus what the caller needs for config and lock. */
export interface RegisteredPathAddon {
  addon: ResolvedAddon;
  /** `addons.local` entry to record: the spec spelling, or `./addons/<name>`. */
  entry: string;
  /** `sha256-<hex>` hash of the addon directory. */
  integrity: string;
}

/** Directories that are installation state, never addon content. */
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(['node_modules', '.git']);

/**
 * Register the addon at `spec.path` and return it.
 *
 * Errors: the path is missing or not a directory (`add.path`), leaves the
 * project without `--copy` (`add.path-outside`), a copy target already exists
 * (`add.exists`), the copy itself fails (`add.copy`), and a failed validation
 * keeps the validator's own code (`package.*`, `manifest.*`, `path.*`).
 */
export async function registerPathAddon(
  root: string,
  spec: PathAddonSpec,
  options: PathAddonOptions = {},
): Promise<RegisteredPathAddon> {
  const projectRoot = resolve(root);
  const source = resolve(projectRoot, spec.path);

  if (!isDirectory(source)) {
    throw new BuilderError(
      'add.path',
      `\`${spec.path}\` is not a directory${existsSync(source) ? '' : ' (it does not exist)'}`,
    );
  }

  const addonPackage = readPackage(source);
  const kind = addonPackage.build === false ? 'prebuilt' : 'source';
  const validation = await validateAddon(source, { kind });
  if (!validation.ok) {
    throw invalidAddonError(`\`${spec.path}\``, validation.issues);
  }

  if (options.copy === true) {
    return copyPathAddon(projectRoot, source, addonPackage, kind);
  }

  const path = relative(projectRoot, source);
  if (isOutside(path)) {
    throw new BuilderError(
      'add.path-outside',
      `\`${spec.path}\` is outside the project root; \`addons.local\` accepts project-relative ` +
        'globs only — pass --copy to snapshot it into ./addons/',
    );
  }

  return {
    addon: resolved(source, addonPackage, kind),
    entry: entrySpelling(spec.path, path),
    integrity: await hashAddonDirectory(source),
  };
}

/**
 * Copy `source` into `<root>/addons/<resource>` and validate the copy in place.
 *
 * The copy is a snapshot: `node_modules` and `.git` are skipped, an existing
 * target is refused, and a validation failure on the copied tree removes it so
 * a broken addon is never left registered.
 */
async function copyPathAddon(
  projectRoot: string,
  source: string,
  addonPackage: AddonPackage,
  kind: 'source' | 'prebuilt',
): Promise<RegisteredPathAddon> {
  const destination = join(projectRoot, 'addons', addonPackage.resource);

  if (existsSync(destination)) {
    if (await sameDirectory(source, destination)) {
      throw new BuilderError(
        'add.copy',
        `\`${addonPackage.resource}\` is already at \`${destination}\`; it is the source itself`,
      );
    }
    throw new BuilderError(
      'add.exists',
      `\`${destination}\` already exists; remove it before copying this addon over it`,
    );
  }

  try {
    await mkdir(join(projectRoot, 'addons'), { recursive: true });
    await cp(source, destination, {
      recursive: true,
      filter: (from) => !SKIPPED_DIRECTORIES.has(basename(from)),
    });
  } catch (error) {
    await rm(destination, { recursive: true, force: true }).catch(() => undefined);
    throw new BuilderError(
      'add.copy',
      `cannot copy \`${source}\` to \`${destination}\`: ${errorMessage(error)}`,
    );
  }

  const validation = await validateAddon(destination, { kind });
  if (!validation.ok) {
    await rm(destination, { recursive: true, force: true }).catch(() => undefined);
    throw invalidAddonError(`\`${addonPackage.resource}\``, validation.issues);
  }

  return {
    addon: resolved(destination, addonPackage, kind),
    entry: `./addons/${addonPackage.resource}`,
    integrity: await hashAddonDirectory(destination),
  };
}

/**
 * The `sha256-<hex>` identity of a directory: sorted relative paths plus file
 * bytes (and symlink targets), so a renamed file or an edited byte changes the
 * hash and a checkout on another machine does not.
 *
 * A release installation's record (`INSTALL_RECORD_FILENAME`) is builder state,
 * not content: it is skipped, so hashing an installed tree gives the digest the
 * record itself stores. A path addon that happens to carry the file is hashed
 * the same way — the name is reserved for the builder.
 */
export async function hashAddonDirectory(dir: string): Promise<string> {
  const hash = createHash('sha256');
  const root = resolve(dir);

  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );

    for (const entry of entries) {
      const path = join(current, entry.name);
      const relativePath = relative(root, path).split(sep).join('/');

      // Installation state, not content; see the doc comment above.
      if (entry.name === INSTALL_RECORD_FILENAME && entry.isFile()) continue;

      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        hash.update(`dir:${relativePath}\0`);
        walk(path);
        continue;
      }
      if (entry.isSymbolicLink()) {
        hash.update(`link:${relativePath}\0${readlinkSync(path)}\0`);
        continue;
      }
      hash.update(`file:${relativePath}\0`);
      hash.update(readFileSync(path));
      hash.update('\0');
    }
  };

  try {
    walk(root);
  } catch (error) {
    throw new BuilderError('add.hash', `cannot hash \`${root}\`: ${errorMessage(error)}`);
  }
  return `sha256-${hash.digest('hex')}`;
}

/**
 * The `addons.local` spelling of a path addon. An explicit relative spelling is
 * kept as typed; an absolute path or a bare name is rewritten relative to the
 * project root, because the config must stay portable.
 */
function entrySpelling(spec: string, relativePath: string): string {
  if (spec.startsWith('./') || spec.startsWith('.\\')) return spec.replace(/\\/g, '/');
  return `./${relativePath.split(sep).join('/')}`;
}

/** A relative path that escapes the root: `..`, or another drive (absolute). */
function isOutside(relativePath: string): boolean {
  return (
    relativePath === '' ||
    isAbsolute(relativePath) ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`)
  );
}

/** The `AddonPackage` of `dir`, with the addon package's own code preserved. */
function readPackage(dir: string): AddonPackage {
  try {
    return readAddonPackage(dir);
  } catch (error) {
    if (error instanceof AddonError) {
      const prefix = `${error.code}: `;
      const detail = error.message.startsWith(prefix)
        ? error.message.slice(prefix.length)
        : error.message;
      throw new BuilderError(error.code, `\`${dir}\`: ${detail}`);
    }
    throw error;
  }
}

/** The `ResolvedAddon` for a validated local directory. */
function resolved(
  dir: string,
  addonPackage: AddonPackage,
  kind: 'source' | 'prebuilt',
): ResolvedAddon {
  return {
    name: addonPackage.resource,
    dir,
    version: addonPackage.version,
    source: 'local',
    requires: addonPackage.requires,
    kind,
  };
}

/** True when `target` is a directory (a broken symlink is not). */
function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

async function sameDirectory(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([realpath(left), realpath(right)]);
    return a === b;
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
