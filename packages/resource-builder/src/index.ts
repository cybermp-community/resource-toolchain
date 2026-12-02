/**
 * `@cybermp-community/resource-builder` — project config, project resolution,
 * builds and the `cybermp` CLI.
 *
 * The public surface is re-exported here so the CLI and library consumers share
 * one module.
 */

export { assertRealmPackages, collectLayoutIssues, LAYOUT_LEGACY } from './addons/layout.js';
export { resolveLocalAddons } from './addons/local.js';
export type { AddonLock, LockEntry, LockSource } from './addons/lock.js';
export { LOCK_FILENAME, LOCK_VERSION, readLock, writeLock } from './addons/lock.js';
export type { Overrides } from './addons/materialize.js';
export {
  cleanOwnedDirs,
  MANIFEST_FILENAME,
  materializeAddon,
  REGISTRY_FILENAME,
} from './addons/materialize.js';
export { orderAddons } from './addons/order.js';
export type { InstalledRelease, ReleaseInstallOptions } from './addons/sources/release.js';
export { installRelease } from './addons/sources/release.js';
export type {
  AddonSpec,
  NpmAddonSpec,
  ParseAddonSpecOptions,
  PathAddonSpec,
  ReleaseAddonSpec,
  ReleaseHost,
  UrlAddonSpec,
} from './addons/sources/spec.js';
export { parseAddonSpec } from './addons/sources/spec.js';
export type { AddonKind, AddonSource, ResolvedAddon } from './addons/types.js';
export type { BrowserBuildOptions } from './build/browser.js';
export { runBrowserBuild } from './build/browser.js';
export type { BuildOptions, BuildReport } from './build/index.js';
export { buildProject } from './build/index.js';
export { buildLocalAddon } from './build/local.js';
export type { WatchHandle, WatchOptions } from './build/watch/index.js';
export { watchProject } from './build/watch/index.js';
export type { CheckOptions, CheckResult } from './check.js';
export { checkProject } from './check.js';
export type {
  AddAddonOptions,
  AddonListing,
  InstallOptions,
  InstallReport,
  RemovedAddon,
  UpdateOptions,
  UpdateResult,
} from './commands/addons.js';
export {
  addAddon,
  installProject,
  listAddons,
  removeAddon,
  updateAddon,
} from './commands/addons.js';
export type { InitOptions, InitReport } from './commands/init.js';
export { initNextSteps, initPackageManager, initProject } from './commands/init.js';
export type { PackOptions, PackReport } from './commands/pack.js';
export { packAddon } from './commands/pack.js';
export type { AddonRealm, CreateAddonOptions } from './commands/create.js';
export {
  ADDON_REALMS,
  addonPackageName,
  createAddon,
  realmPackageName,
} from './commands/create.js';
export type { AddonConfigEdit, AddonOverride, ProjectConfig } from './config.js';
export { CONFIG_FILENAME, loadConfig, loadConfigSync, writeAddonConfig } from './config.js';
export { BuilderError } from './errors.js';
export type {
  ProgressBytes,
  ProgressMode,
  ProgressReporter,
  ProgressUpdate,
} from './progress.js';
export { createProgress, isProgressMode, PROGRESS_MODES } from './progress.js';
export type { ResolvedProject } from './project.js';
export { resolveProject } from './project.js';
export type { BuildRedscriptsOptions, RedscriptSource } from './redscripts/build.js';
export {
  buildRedscripts,
  collectRedscripts,
  LOG_FILENAME,
  REDSCRIPTS_FILENAME,
} from './redscripts/build.js';
export type { CompilerOptions, CompilerPlatform } from './redscripts/compiler.js';
export { resolveCompiler } from './redscripts/compiler.js';
export type { DownloadOptions, ServerPlatform } from './server/download.js';
export {
  downloadServer,
  hostPlatform,
  readInstalledVersion,
  SERVER_BINARY,
  SERVER_BINARY_WIN,
  serverDir,
  VERSION_MARKER,
} from './server/download.js';
export type { RunOptions } from './server/run.js';
export { runServer } from './server/run.js';
export type { BrowserFlavor } from './scaffold/browser.js';
export { BROWSER_FLAVORS, renderBrowserFlavor } from './scaffold/browser.js';
export { renderTemplate, renderTree } from './scaffold/render.js';
export type { TypePin, TypePins, TypeTable, TypedRealm, TypesMode } from './scaffold/types.js';
export { resolveTypePins, TYPED_REALMS, TYPES_MODES } from './scaffold/types.js';
export type { ResourceList } from './serverToml.js';
export { readResourceList, writeResourceList } from './serverToml.js';
