/**
 * Layout validation for source addons.
 *
 * A source addon is not a single npm package any more: its root `package.json`
 * carries the `cybermp` marker, and every realm it ships — `client`, `server`,
 * `shared`, `browser` — is a workspace package of its own. The realm set is the
 * union of the realms declared in `cybermp.build` and the realm directories
 * that exist, so a client-only addon needs no `server/` and a directory that
 * exists without a build key is still a package.
 *
 * `collectLayoutIssues` reports the legacy single-package layout as
 * `layout.legacy` issues for `cybermp check`; `assertRealmPackages` turns the
 * same findings into a build failure before the pipeline touches the resources
 * directory. Prebuilt addons (`kind === 'prebuilt'`, npm/release packages and
 * local `build: false` packages) ship files rather than realm sources and are
 * never checked.
 *
 * The manifests are small, so they are read synchronously: this check runs once
 * per addon before any build work and never holds the event loop long enough to
 * matter.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { type Issue, readAddonPackage } from '@cybermp-community/addon';
import { BuilderError } from '../errors.js';
import { ADDON_REALMS, type AddonRealm, type ResolvedAddon } from './types.js';

/** Every issue this module reports. */
export const LAYOUT_LEGACY = 'layout.legacy';

/** What the author can do about any layout finding. */
const CREATE_HINT =
  'every realm of a source addon is its own package — recreate the addon with ' +
  '`cybermp create addon <name>`, or add a `package.json` with a non-empty ' +
  '`name` to each realm directory';

/** One layout finding, before it becomes an issue. */
interface Finding {
  /** Addon-relative path the finding is about. */
  path: string;
  message: string;
}

/**
 * Report every way `addon` departs from the realm-package layout.
 *
 * Empty for a prebuilt addon and for a valid source addon. All missing realm
 * manifests are reported in one finding, so a partial migration names every
 * absent package instead of one per run (`layout.legacy`). A manifest that
 * exists but is unusable, a declared client/server entry outside its realm and
 * a shared package without `main`/`types` are separate findings with their own
 * `path`.
 */
export function collectLayoutIssues(addon: ResolvedAddon): Issue[] {
  if (addon.kind !== 'source') return [];

  const addonPackage = readAddonPackage(addon.dir);
  // `build: false` is the prebuilt marker; resolution already maps it to
  // `kind: 'prebuilt'`, but a caller that built the value by hand must not make
  // this check demand realm packages for a copy.
  if (addonPackage.build === false) return [];

  const build = isRecord(addonPackage.build) ? addonPackage.build : {};
  const declared = ADDON_REALMS.filter((realm) => Object.hasOwn(build, realm));
  const existing = ADDON_REALMS.filter((realm) => isDirectory(join(addon.dir, realm)));
  const realms = ADDON_REALMS.filter(
    (realm) => declared.includes(realm) || existing.includes(realm),
  );

  const findings: Finding[] = [];
  const missingManifests: string[] = [];
  const manifests = new Map<AddonRealm, Record<string, unknown>>();

  for (const realm of realms) {
    const realmDir = join(addon.dir, realm);
    const relativePath = `${realm}/package.json`;

    if (!isDirectory(realmDir)) {
      missingManifests.push(relativePath);
      continue;
    }

    const manifestPath = join(realmDir, 'package.json');
    if (!existsSync(manifestPath)) {
      missingManifests.push(relativePath);
      continue;
    }

    let document: unknown;
    try {
      document = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      findings.push({
        path: relativePath,
        message:
          `\`${relativePath}\` is not valid JSON: ${errorMessage(error)}; ` +
          `every realm of a source addon needs a readable package — ${CREATE_HINT}`,
      });
      continue;
    }

    if (!isRecord(document) || !nonEmptyString(document['name'])) {
      findings.push({
        path: relativePath,
        message:
          `\`${relativePath}\` has no non-empty \`name\`; a realm package is a ` +
          `workspace member and needs one — ${CREATE_HINT}`,
      });
      continue;
    }

    manifests.set(realm, document);
  }

  if (missingManifests.length > 0) {
    findings.unshift({
      path: missingManifests.length === 1 ? missingManifests[0]! : 'package.json',
      message:
        `\`${addon.name}\` is missing realm package manifests: ` +
        `${missingManifests.map((path) => `\`${path}\``).join(', ')}; ${CREATE_HINT}`,
    });
  }

  for (const side of ['client', 'server'] as const) {
    const entry = entryOf(build[side]);
    if (entry === undefined) continue;

    const realmDir = join(addon.dir, side);
    if (isInside(realmDir, resolve(addon.dir, entry))) continue;

    findings.push({
      path: entry,
      message:
        `\`cybermp.build.${side}.entry\` is \`${entry}\`, which resolves outside ` +
        `\`${side}/\`; a declared ${side} entry must live inside its realm package ` +
        `— move it under \`${side}/\`, or recreate the addon with ` +
        '`cybermp create addon <name>`',
    });
  }

  const shared = manifests.get('shared');
  if (shared !== undefined) {
    const sharedDir = join(addon.dir, 'shared');
    const absent = (['main', 'types'] as const).filter(
      (field) => !isTypeScriptEntry(shared[field], sharedDir),
    );
    if (absent.length > 0) {
      findings.push({
        path: 'shared/package.json',
        message:
          '`shared/package.json` must declare ' +
          `${absent.map((field) => `\`${field}\``).join(' and ')} pointing at its ` +
          '`.ts` entry (for example `./src/index.ts`); add the field or recreate ' +
          'the addon with `cybermp create addon <name>`',
      });
    }
  }

  return findings.map((finding) => layoutIssue(finding));
}

/**
 * Refuse a source addon that still uses the legacy single-package layout.
 *
 * The build calls this for every source addon it is about to build, before the
 * cleanup stage and before any file is written, so a rejected project is left
 * exactly as it was. The message names every finding `check` would report.
 *
 * Errors: `layout.legacy`.
 */
export function assertRealmPackages(addon: ResolvedAddon): void {
  const issues = collectLayoutIssues(addon);
  if (issues.length === 0) return;

  throw new BuilderError(
    LAYOUT_LEGACY,
    issues.map((issue) => issue.message).join('; '),
  );
}

/** The one issue shape this module produces. */
function layoutIssue(finding: Finding): Issue {
  return {
    code: LAYOUT_LEGACY,
    level: 'error',
    message: finding.message,
    path: finding.path,
  };
}

/** A declared bundle entry, or `undefined` when the field is absent. */
function entryOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const entry = value['entry'];
  return typeof entry === 'string' && entry.trim() !== '' ? entry : undefined;
}

/**
 * True when `value` names a TypeScript source file inside `realmDir`.
 *
 * The entry need not exist yet — a realm package may be scaffolded before its
 * program is written — but it must be a `.ts` source, not a declaration file or
 * a path that leaves the realm.
 */
function isTypeScriptEntry(value: unknown, realmDir: string): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (!value.endsWith('.ts') || value.endsWith('.d.ts')) return false;
  return isInside(realmDir, resolve(realmDir, value));
}

/** True when `target` is `root` or a descendant of it. */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`));
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
