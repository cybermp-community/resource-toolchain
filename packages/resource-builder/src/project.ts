/**
 * Project resolution: configuration plus every addon the project pulls in, in
 * the order they load.
 *
 * The three sources are composed here and nowhere else: local directories from
 * `addons.local`, npm dependencies of the project, and the installations
 * `cybermp.lock.json` pins as releases. `build` and `check` both call
 * {@link resolveProject}, so a build and a check of one tree cannot disagree
 * about what the project contains.
 *
 * npm addons are resolved through {@link resolveNpmAddonsChecked}: a missing
 * dependency is a state error with a `cybermp install` hint, exactly as the
 * build's stage 0 promises. A name that both npm and the lock provide is
 * refused by `orderAddons` (`addon.duplicate-name`), never resolved twice.
 */

import { resolveLocalAddons } from './addons/local.js';
import { resolveNpmAddons } from './addons/npm.js';
import { orderAddons } from './addons/order.js';
import { resolveReleaseAddons } from './addons/release.js';
import type { ResolvedAddon } from './addons/types.js';
import type { ProjectConfig } from './config.js';
import { loadConfig } from './config.js';
import { BuilderError } from './errors.js';

export interface ResolvedProject {
  /** Validated project configuration; every path is absolute. */
  config: ProjectConfig;
  /** Every resolved addon, disabled ones included, in discovery order. */
  addons: ResolvedAddon[];
  /**
   * The enabled addons in load order — dependencies before their dependents,
   * ties broken by `addons.order` then resource name. This is the order the
   * `resources` array of `server.toml` must follow.
   */
  ordered: ResolvedAddon[];
}

/**
 * Read `<root>/cybermp.config.json` and resolve every source of addons.
 *
 * The globs come from the config and are expanded relative to the real project
 * root, so a project relocated on disk keeps working. Resolution also orders
 * the addons: a duplicate resource name, an `addons.order` or `addons.disabled`
 * entry that names nothing, an unknown or disabled requirement, or a `requires`
 * cycle fails the whole project rather than being reported later by the build.
 *
 * Errors: `config.*` while the config is read, `addons.*` from local
 * resolution, `npm.missing-dependency` (with an install hint) when a declared
 * dependency is not installed, the release verifier's codes when a locked
 * installation is missing, unverifiable or outside the work directory, and
 * `addon.*` from ordering.
 */
export async function resolveProject(root: string): Promise<ResolvedProject> {
  const config = await loadConfig(root);
  const local = await resolveLocalAddons(config.root, config.addons.local);
  const npm = await resolveNpmAddonsChecked(config.root);
  const release = await resolveReleaseAddons(config.root, config.workDir);
  const addons = [...local, ...npm, ...release];
  const ordered = orderAddons(
    addons,
    config.addons.order,
    config.addons.disabled,
    Object.keys(config.addons.overrides),
  );

  return { config, addons, ordered };
}

/**
 * Resolve npm addons, turning a missing dependency into an actionable error.
 *
 * `resolveNpmAddons` reports a missing dependency as `npm.missing-dependency`;
 * the project adds the `cybermp install` hint the build's stage 0 promises, so
 * the message alone tells the user how to recover. Exported because
 * `listAddons` must resolve the same way a build does: a listing that skips the
 * hint would tell the user what is installed but not how to fix it.
 */
export async function resolveNpmAddonsChecked(root: string): Promise<ResolvedAddon[]> {
  try {
    return await resolveNpmAddons(root);
  } catch (error) {
    if (error instanceof BuilderError && error.code === 'npm.missing-dependency') {
      throw new BuilderError(
        error.code,
        `${detailOf(error)} — run \`cybermp install\` to install the project's dependencies`,
      );
    }
    throw error;
  }
}

/** The message of a `BuilderError` without its `<code>: ` prefix. */
function detailOf(error: BuilderError): string {
  const prefix = `${error.code}: `;
  return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
}
