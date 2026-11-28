/**
 * Installed npm addon discovery: walk the project's `dependencies` transitively
 * and keep every package that carries a `cybermp` marker.
 *
 * Discovery starts from the project root's `package.json` `dependencies`. Each
 * dependency name is looked up by probing `node_modules/<name>/package.json`
 * from the depending package's directory upwards, stopping at the project root:
 * nested and hoisted layouts inside the project both work, but an installation
 * above the project root is deliberately out of scope. The probe reads the file
 * path directly, so a package's `exports` map cannot hide its own
 * `package.json`. A declared dependency that is not installed inside the
 * project is an error rather than a silently missing addon, because the project
 * asked for it.
 *
 * Packages without a marker are traversed but not returned: they are ordinary
 * libraries an addon depends on. A `cybermp` field that is not an object
 * (`false`, a string, an array) is metadata, not a marker: it is ignored rather
 * than read as a broken addon, so a package may carry the key for its own
 * purposes. Addons are keyed by real path, so one package
 * reached through several dependency paths (or a symlink) appears once, and the
 * visited set makes a dependency cycle terminate.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AddonError, readAddonPackage } from '@cybermp-community/addon';
import { BuilderError } from '../errors.js';
import type { ResolvedAddon } from './types.js';

/**
 * Resolve every installed npm addon reachable from `root`.
 *
 * The result is sorted by real path for a deterministic order independent of the
 * dependency declaration order, and every addon is `source: 'npm'` and
 * `kind: 'prebuilt'`: installed packages ship the files to copy.
 *
 * Errors: a declared dependency that is not installed at or below the project
 * root is `npm.missing-dependency`; a `package.json` that exists but cannot be
 * read or parsed is `npm.bad-package`; a malformed `cybermp` marker rethrows the
 * addon package's error (`package.bad-json`, `package.bad-resource-name`, …)
 * with the package directory named in the message.
 */
export async function resolveNpmAddons(root: string): Promise<ResolvedAddon[]> {
  const projectRoot = realpathSync(resolve(root));
  const addons = new Map<string, ResolvedAddon>();
  const visited = new Set<string>([projectRoot]);
  const pending: string[] = [projectRoot];

  for (let from = pending.pop(); from !== undefined; from = pending.pop()) {
    for (const name of readDependencies(from)) {
      const dir = resolveDependency(projectRoot, from, name);
      if (visited.has(dir)) continue;
      visited.add(dir);

      const manifest = readManifest(dir);
      if (isRecord(manifest['cybermp'])) {
        const addon = readAddon(dir);
        addons.set(dir, {
          name: addon.resource,
          packageName: addon.name,
          dir,
          version: addon.version,
          source: 'npm',
          requires: addon.requires,
          kind: 'prebuilt',
        });
      }
      pending.push(dir);
    }
  }

  return [...addons.values()].sort((left, right) =>
    left.dir < right.dir ? -1 : left.dir > right.dir ? 1 : 0,
  );
}

/**
 * `dependencies` keys declared by the package at `dir`, sorted so discovery
 * order does not depend on how the manifest happens to be written. A missing
 * `package.json` or `dependencies` field declares nothing.
 */
function readDependencies(dir: string): string[] {
  const manifest = readManifest(dir);
  const dependencies = manifest['dependencies'];
  if (dependencies === undefined) return [];
  if (!isRecord(dependencies)) {
    throw new BuilderError(
      'npm.bad-package',
      `\`dependencies\` in \`${join(dir, 'package.json')}\` must be an object`,
    );
  }
  return Object.keys(dependencies).sort();
}

/**
 * Resolve `name` from `from` within the project: probe
 * `<ancestor>/node_modules/<name>/package.json` for `from` and each ancestor up
 * to and including the project root, first hit wins. Beyond the root the walk
 * stops, so a package installed only above the project cannot satisfy the
 * dependency. The probe deliberately ignores `exports` — an addon that hides
 * `package.json` from it is still an installed addon, and `exports` describes
 * entry points, not the package root.
 */
function resolveDependency(projectRoot: string, from: string, name: string): string {
  const probe = join('node_modules', ...name.split('/'), 'package.json');

  for (let dir = resolve(from); isInside(projectRoot, dir); dir = dirname(dir)) {
    const manifest = join(dir, probe);
    try {
      if (statSync(manifest, { throwIfNoEntry: false })?.isFile() === true) {
        return realpathSync(dirname(manifest));
      }
    } catch (error) {
      throw new BuilderError(
        'npm.bad-package',
        `cannot inspect \`${manifest}\`: ${errorMessage(error)}`,
      );
    }
    // The project root is the last directory whose `node_modules` is in scope.
    if (dir === projectRoot) break;
  }

  const declaredBy = join(from, 'package.json');
  throw new BuilderError(
    'npm.missing-dependency',
    `cannot resolve \`${name}\` declared by \`${declaredBy}\`: ` +
      'not found in the project\'s node_modules directories',
  );
}

/**
 * True when `target` is `root` or a descendant of it. `path.relative` returns
 * an absolute path for a different Windows drive, hence both checks.
 */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

/** Raw `package.json` of the package at `dir`, or `{}` when it has none. */
function readManifest(dir: string): Record<string, unknown> {
  const file = join(dir, 'package.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return {};
    throw new BuilderError('npm.bad-package', `cannot read \`${file}\`: ${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BuilderError(
      'npm.bad-package',
      `invalid JSON in \`${file}\`: ${errorMessage(error)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new BuilderError('npm.bad-package', `\`${file}\` must contain a JSON object`);
  }
  return parsed;
}

function readAddon(dir: string) {
  try {
    return readAddonPackage(dir);
  } catch (error) {
    if (error instanceof AddonError) {
      // Same treatment as local discovery: keep the addon code, name the package.
      const prefix = `${error.code}: `;
      const detail = error.message.startsWith(prefix)
        ? error.message.slice(prefix.length)
        : error.message;
      throw new AddonError(error.code, `in \`${dir}\`: ${detail}`);
    }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
