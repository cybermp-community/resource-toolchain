/**
 * Shared realm-layout fixtures.
 *
 * A source addon is a root package holding the `cybermp` marker plus one
 * package per realm (`client`, `server`, `shared`, `browser`). Tests that need
 * a valid source addon on disk use {@link writeAddon}; tests whose fixture
 * predates the split use {@link ensureRealmPackages} on their writable copy to
 * add the missing realm manifests in one place instead of repeating the shape
 * in every suite.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ResolvedAddon } from '../../src/addons/types.js';

/** The directories a realm package may live in. */
export const REALM_DIRS = ['client', 'server', 'shared', 'browser'] as const;

/** One realm directory name. */
export type RealmDir = (typeof REALM_DIRS)[number];

/** Options of {@link ensureRealmPackages}. */
export interface RealmPackagesOptions {
  /**
   * Realms to give a package. Default: every realm directory that already
   * exists, so an old single-package fixture is migrated without inventing a
   * realm it never had.
   */
  realms?: readonly RealmDir[];
  /** Package-name prefix. Default: the addon directory's basename. */
  prefix?: string;
  /** Replace an existing realm manifest. Default: leave it alone. */
  overwrite?: boolean;
}

/**
 * Add `<realm>/package.json` to a source addon's realm directories.
 *
 * The generated manifests are minimal on purpose: a `name` for every realm,
 * plus `main`/`types` for a shared package, which are the fields layout
 * validation reads. A browser package gets no `scripts.build` — a static page
 * that is copied as-is is valid.
 */
export function ensureRealmPackages(addonDir: string, options: RealmPackagesOptions = {}): void {
  const prefix = options.prefix ?? basename(addonDir);
  const realms = options.realms ?? REALM_DIRS.filter((realm) => existsSync(join(addonDir, realm)));

  for (const realm of realms) {
    const realmDir = join(addonDir, realm);
    mkdirSync(realmDir, { recursive: true });

    const file = join(realmDir, 'package.json');
    if (!options.overwrite && existsSync(file)) continue;

    const manifest: Record<string, unknown> = {
      name: `${prefix}-${realm}`,
      version: '0.0.0',
      private: true,
    };
    if (realm === 'shared') {
      manifest['main'] = './src/index.ts';
      manifest['types'] = './src/index.ts';
    }
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  }
}

/**
 * Migrate every addon under `<projectRoot>/<addonsDir>` that has realm
 * directories. A symlinked addon (the `alias-hud` fixture) is migrated once,
 * through its real path.
 */
export function ensureProjectRealmPackages(projectRoot: string, addonsDir = 'addons'): void {
  const root = join(projectRoot, addonsDir);
  if (!existsSync(root)) return;

  const seen = new Set<string>();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    let dir: string;
    try {
      dir = realpathSync(path);
    } catch {
      continue;
    }
    if (!statSync(dir).isDirectory() || seen.has(dir)) continue;
    seen.add(dir);
    ensureRealmPackages(dir);
  }
}

/** A file tree written under an addon root; object values become JSON. */
export type FixtureFiles = Record<string, string | object>;

/** Options of {@link writeAddon}. */
export interface AddonFixtureOptions {
  /** Addon root, usually a fresh temp directory. */
  dir: string;
  /** Resource name and directory name. Default: the directory's basename. */
  name?: string;
  /** Root package name. Default: `@fixture/<name>`. */
  packageName?: string;
  /** Root package version. Default: `0.1.0`. */
  version?: string;
  /** Required resource names. */
  requires?: string[];
  /** `cybermp.build`; `false` marks the addon prebuilt. */
  build?: Record<string, unknown> | false;
  /** Files to write before realm manifests. */
  files?: FixtureFiles;
  /** Realm manifests to write. Default: none, which leaves the legacy shape. */
  realms?: readonly RealmDir[];
  /** Prefix for the generated realm package names. */
  prefix?: string;
  /** Where the addon was resolved from. Default: `local`. */
  source?: ResolvedAddon['source'];
}

/**
 * Write a source (or prebuilt) addon to disk and return its resolved form.
 *
 * The root `package.json` carries the marker; realm manifests are only written
 * for the realms named in `realms`, so a test can build a legacy or partial
 * layout on purpose.
 */
export function writeAddon(options: AddonFixtureOptions): ResolvedAddon {
  const name = options.name ?? basename(options.dir);
  const version = options.version ?? '0.1.0';
  const marker: Record<string, unknown> = { resource: name };
  if (options.requires !== undefined) marker['requires'] = options.requires;
  if (options.build !== undefined) marker['build'] = options.build;

  writeFile(join(options.dir, 'package.json'), {
    name: options.packageName ?? `@fixture/${name}`,
    version,
    private: true,
    cybermp: marker,
  });

  for (const [relative, content] of Object.entries(options.files ?? {})) {
    writeFile(join(options.dir, relative), content);
  }

  if (options.realms !== undefined && options.realms.length > 0) {
    ensureRealmPackages(options.dir, { realms: options.realms, prefix: options.prefix });
  }

  return {
    name,
    dir: options.dir,
    version,
    source: options.source ?? 'local',
    requires: options.requires ?? [],
    kind: options.build === false ? 'prebuilt' : 'source',
  };
}

function writeFile(path: string, content: string | object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
}
