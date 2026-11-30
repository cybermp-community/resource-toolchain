/**
 * The resolved form of an addon — one entry per addon the project loads,
 * whatever its source.
 *
 * Discovery reads each source (a local directory now, npm packages and release
 * archives later) and normalizes it to this shape, so ordering, materialization
 * and building never need to know where an addon came from.
 */

/** Where an addon was found. */
export type AddonSource = 'local' | 'npm' | 'release' | 'builtin';

/** Every realm directory a source addon may ship, in layout-check order. */
export const ADDON_REALMS = ['client', 'server', 'shared', 'browser'] as const;

/** One realm directory of a source addon. */
export type AddonRealm = (typeof ADDON_REALMS)[number];

/**
 * How an addon is installed: `source` addons are built from their sources,
 * `prebuilt` addons are copied as they are.
 */
export type AddonKind = 'source' | 'prebuilt';

export interface ResolvedAddon {
  /**
   * Resource name — the directory under the resources dir, and the name used by
   * `addons.order`, `addons.disabled` and `requires`. It is deliberately not the
   * npm package name: one npm package may ship a differently named resource.
   */
  name: string;
  /**
   * npm package name, for addons installed from npm. Undefined for local
   * addons. The lock file records it so an entry can be updated or removed even
   * when the package name and the resource name differ.
   */
  packageName?: string;
  /** Absolute real path of the addon root (the directory holding `package.json`). */
  dir: string;
  /** Package version, or `0.0.0` when the package does not declare one. */
  version: string;
  /** Where the addon was found. */
  source: AddonSource;
  /** Resource names that must load before this addon. */
  requires: string[];
  /** `prebuilt` exactly when the addon's `cybermp.build` is `false`. */
  kind: AddonKind;
  /**
   * `sha256-<hex>` digest of the archive the addon was installed from, for
   * `release` addons — the same value `cybermp.lock.json` records. Undefined for
   * every other source, whose identity comes from the package manager's
   * lockfile or from the project tree itself.
   */
  integrity?: string;
  /**
   * The lock entry's `resolved` value for `release` addons: the release the
   * project pinned. It is not `version` — a lock entry records the tag
   * (`v1.2.0`), while `version` is the version the installed package declares
   * (`1.2.0`).
   */
  resolved?: string;
}
