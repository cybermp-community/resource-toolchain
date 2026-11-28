/**
 * `@cybermp-community/addon` — the addon contract (resource.toml types, the
 * `cybermp` package marker, validator and the `cybermp-addon` CLI).
 *
 * The public surface is re-exported below, so the CLI, the builder and the
 * whole-project check all talk to one module: read a package, parse a manifest,
 * check its paths, inspect the tarball, and validate it all at once with
 * `validateAddon`.
 */
export { AddonError } from './errors.js';

export {
  SCRIPT_KEYS,
  filePatterns,
  isRemoteCefUrl,
  parseManifest,
  scriptList,
} from './manifest.js';
export type { ResourceManifest, ScriptKey } from './manifest.js';

export {
  RESERVED_RESOURCE_NAMES,
  RESOURCE_NAME_PATTERN,
  isValidResourceName,
  readAddonPackage,
} from './package.js';
export type {
  AddonPackage,
  BrowserBuildConfig,
  BuildConfig,
  BundleBuildConfig,
  CybermpPackageMarker,
} from './package.js';

export {
  FILE_PATTERN_EMPTY,
  FILE_PATTERN_NOT_FILE,
  PATH_BAD_PATTERN,
  PATH_MISSING,
  PATH_OUTSIDE_PACKAGE,
  checkManifestPaths,
} from './paths.js';
export type { Issue } from './paths.js';

export { listPackedFiles } from './pack.js';

export {
  ADDON_EMPTY,
  BUILD_ENTRY_MISSING,
  BUILD_SHARED_UNSUPPORTED,
  MANIFEST_BAD_TYPE,
  MANIFEST_MISSING,
  PACK_MISSING_FILE,
  REDSCRIPTS_CACHE_PRESENT,
  SHARED_SCRIPT_UNSUPPORTED,
  hasUnsupportedSharedScript,
  validateAddon,
} from './validate.js';
export type { ValidateOptions, ValidationResult } from './validate.js';
