/**
 * Type-package pins — `templates/types.json` and the rules for choosing one
 * (spec §11.1).
 *
 * Every typed realm (client, server, browser) needs a package that declares its
 * `mp` global. The toolchain ships two independent sets of those packages:
 *
 * - `community` — the community rewrite, the default for the ecosystem;
 * - `official` — the vendor packages, same API surface, different versions.
 *
 * The sets are independent releases, so a version number means nothing across
 * them; only `tsc` decides whether a package is usable. `templates/types.json`
 * is the typecheck gate's output (`scripts/types-smoke.mjs`): it carries both
 * sets and a `blocked` table for community packages the gate proved broken.
 *
 * The default is therefore "community where it passes, official for a realm the
 * gate blocked", and `--types` pins one set for everything:
 *
 * - `community` refuses a blocked realm (`types.blocked`) instead of silently
 *   substituting another package — the caller asked for that set;
 * - `official` uses the official set for every realm;
 * - `none` installs no type package and leaves the scaffold's `mp` global
 *   declared as `unknown`.
 *
 * Errors, all `BuilderError` with a stable code: `types.file` when the table
 * cannot be read or lacks a set, `types.missing` when a set pins no version for
 * a realm, `types.blocked` when the community set is asked for a blocked realm.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuilderError } from '../errors.js';

/** Realms that run against an `mp` global and therefore need a type package. */
export const TYPED_REALMS = ['client', 'server', 'browser'] as const;

/** One realm with an `mp` global (`shared` is plain TypeScript). */
export type TypedRealm = (typeof TYPED_REALMS)[number];

/** One published set of type packages. */
export type TypeSet = 'community' | 'official';

/**
 * Which type packages to pin.
 *
 * `none` installs no package at all: the scaffold declares the `mp` global as
 * `unknown` so an addon that does not need the API still typechecks.
 */
export type TypesMode = TypeSet | 'none';

/** Every mode `--types` accepts, in the order the CLI lists them. */
export const TYPES_MODES: readonly TypesMode[] = ['community', 'official', 'none'];

/** Package scope of each set. */
const PREFIXES: Record<TypeSet, string> = {
  community: '@cybermp-community/',
  official: '@cybermp/',
};

/** The parsed table: both sets plus the gate's blocker notes. */
export interface TypeTable {
  community: Readonly<Record<string, string>>;
  official: Readonly<Record<string, string>>;
  /** Community package suffix → why the gate could not accept it. */
  blocked: Readonly<Record<string, string>>;
}

/** One resolved type package. */
export interface TypePin {
  realm: TypedRealm;
  /** Package name, e.g. `@cybermp/client-types`. */
  name: string;
  /** Version without a range operator, e.g. `2.7.1`. */
  version: string;
  /** The set the pin came from. */
  set: TypeSet;
}

/** Pins of the realms a caller asked for. */
export type TypePins = ReadonlyMap<TypedRealm, TypePin>;

/**
 * Resolve one pin per requested realm.
 *
 * `mode` selects a set; `none` pins nothing and returns an empty map. Without a
 * mode a realm uses the community set unless the gate recorded it as blocked,
 * in which case the official set stands in.
 *
 * Errors: `types.file`, `types.missing`, `types.blocked`.
 */
export function resolveTypePins(
  realms: readonly TypedRealm[],
  mode?: TypesMode,
): TypePins {
  if (mode === 'none') return new Map();
  const table = readTypeTable();
  const pins = new Map<TypedRealm, TypePin>();
  for (const realm of realms) pins.set(realm, resolveTypePin(table, realm, mode));
  return pins;
}

/**
 * The pin for `realm`, or a `types.missing` error when the caller asked for it
 * without going through {@link resolveTypePins}.
 */
export function requireTypePin(pins: TypePins, realm: TypedRealm): TypePin {
  const pin = pins.get(realm);
  if (pin === undefined) {
    throw new BuilderError('types.missing', `no type package requested for realm \`${realm}\``);
  }
  return pin;
}

/** Read `templates/types.json` from this package. */
export function readTypeTable(): TypeTable {
  const file = join(packageRoot(), 'templates', 'types.json');
  return parseTypeTable(file, readText(file));
}

/**
 * The package directory, found by walking up from this module to the nearest
 * `package.json`.
 *
 * Works both from `src/` in the repository and from the bundled `dist/cli.js`,
 * where `templates/` sits one level above the bundle. Templates and pins are
 * always read from here, never from the project being scaffolded.
 */
export function packageRoot(): string {
  const start = dirname(fileURLToPath(import.meta.url));
  let dir = start;

  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new BuilderError('types.file', `cannot find the package root above \`${start}\``);
    }
    dir = parent;
  }
}

/** Resolve one realm against an already-parsed table. */
function resolveTypePin(table: TypeTable, realm: TypedRealm, mode?: TypeSet): TypePin {
  const suffix = `${realm}-types`;
  const blocker = table.blocked[suffix];

  if (mode === 'official' || (mode === undefined && blocker !== undefined)) {
    return pinFrom(table, realm, 'official', mode === undefined ? 'default' : mode);
  }
  if (blocker !== undefined) {
    throw new BuilderError(
      'types.blocked',
      `\`${suffix}\` ${table.community[suffix]} is blocked for \`--types=community\`: ${blocker}; ` +
        'pass `--types=official` to use the official package',
    );
  }
  return pinFrom(table, realm, 'community', mode ?? 'default');
}

/** Build one pin from `set`, or fail with `types.missing`. */
function pinFrom(
  table: TypeTable,
  realm: TypedRealm,
  set: TypeSet,
  requested: TypeSet | 'default',
): TypePin {
  const suffix = `${realm}-types`;
  const version = table[set][suffix];
  if (version === undefined) {
    const how = requested === 'default' ? 'default' : `--types=${requested}`;
    throw new BuilderError(
      'types.missing',
      `\`templates/types.json\` pins no \`${suffix}\` version in the \`${set}\` set (${how})`,
    );
  }
  return { realm, name: `${PREFIXES[set]}${suffix}`, version, set };
}

/** Turn the file text into a validated table. */
function parseTypeTable(file: string, text: string): TypeTable {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new BuilderError('types.file', `cannot read \`${file}\`: ${errorMessage(error)}`);
  }

  const table = document as { community?: unknown; official?: unknown; blocked?: unknown } | null;
  return {
    community: setOf(table?.community, file, 'community'),
    official: setOf(table?.official, file, 'official'),
    blocked: setOf(table?.blocked ?? {}, file, 'blocked'),
  };
}

/** One version table of the file; every entry must be a non-empty string. */
function setOf(value: unknown, file: string, name: string): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BuilderError('types.file', `\`${file}\` needs a \`${name}\` object`);
  }

  const entries: Record<string, string> = {};
  for (const [key, version] of Object.entries(value as Record<string, unknown>)) {
    if (typeof version !== 'string' || version === '') {
      throw new BuilderError(
        'types.file',
        `\`${file}\` has no string version for \`${name}.${key}\``,
      );
    }
    entries[key] = version;
  }
  return entries;
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    throw new BuilderError('types.file', `cannot read \`${file}\`: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
