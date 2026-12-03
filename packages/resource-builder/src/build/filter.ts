/**
 * Filter lists: which resolved addons a run acts on.
 *
 * `--filter` names one addon or a comma-separated list of them. The split is
 * kept separate from normalization because the two callers need different
 * strictness: the CLI splits the argument and rejects an empty entry (a typo
 * such as `hud,,gamemode`), while the library treats the list as a set — it
 * trims, drops empties and duplicates, and selects in load order.
 *
 * Selection is shared by the one-shot build and watch mode so both refuse the
 * same names with the same `build.unknown-filter` message. A name that belongs
 * to no resolved addon is a typo; a name that resolves but is disabled is a
 * config mistake, and the message distinguishes the two rather than calling
 * both unknown.
 */
import type { ResolvedAddon } from '../addons/types.js';
import { BuilderError } from '../errors.js';

/**
 * Split a comma-separated filter argument into entries, trimming each one.
 *
 * Empty entries are kept so the caller can reject them: `hud,,gamemode` is a
 * typo in the invocation, not a request to build the addons around it.
 */
export function splitFilterList(value: string): string[] {
  return value.split(',').map((entry) => entry.trim());
}

/**
 * Normalize a filter to resource names: split a comma string, trim every entry,
 * drop empties and duplicates, and keep the first-seen order.
 *
 * The result is a library-level set, so `undefined` and an empty list both mean
 * "no filter" — the caller decides whether an empty entry is an invocation
 * error before it gets here.
 */
export function normalizeFilter(input?: string | string[]): string[] {
  const entries =
    input === undefined ? [] : typeof input === 'string' ? splitFilterList(input) : input;
  const seen = new Set<string>();
  const names: string[] = [];

  for (const entry of entries) {
    const name = entry.trim();
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }

  return names;
}

/**
 * Select the addons a filter names, in `ordered` order.
 *
 * `addons` is every resolved addon (disabled ones included) and `ordered` is
 * the enabled subset in load order; without a filter the whole enabled list is
 * selected. A name present in `addons` but not in `ordered` is disabled, and a
 * name present in neither is unknown.
 *
 * Errors: `build.unknown-filter` naming every unknown entry, and separately
 * every disabled one under `addons.disabled`, alongside the known resources.
 * A message about disabled addons alone never says `matches no addon` — the
 * name is right, only the config keeps it out of the build.
 */
export function selectAddons(
  addons: readonly ResolvedAddon[],
  ordered: readonly ResolvedAddon[],
  filter?: string | string[],
): ResolvedAddon[] {
  const names = normalizeFilter(filter);
  if (names.length === 0) return [...ordered];

  const enabled = new Set(ordered.map((addon) => addon.name));
  const resolved = new Set(addons.map((addon) => addon.name));
  const wanted = new Set(names);
  const selected = ordered.filter((addon) => wanted.has(addon.name));

  const unknown = names.filter((name) => !resolved.has(name));
  const disabled = names.filter((name) => resolved.has(name) && !enabled.has(name));
  if (unknown.length === 0 && disabled.length === 0) return selected;

  throw new BuilderError(
    'build.unknown-filter',
    `${describeFilter(filter)} ${describeRefusal(unknown, disabled, ordered)}`,
  );
}

/** The filter as the user wrote it, for the `--filter=` part of a message. */
function describeFilter(filter: string | string[] | undefined): string {
  const value = Array.isArray(filter) ? filter.join(',') : (filter ?? '');
  return `\`--filter=${value}\``;
}

/** The reason(s) a filter was refused, then the known resources. */
function describeRefusal(
  unknown: string[],
  disabled: string[],
  ordered: readonly ResolvedAddon[],
): string {
  const reasons: string[] = [];

  if (unknown.length > 0) {
    reasons.push(`matches no addon: ${unknown.join(', ')}`);
  }

  if (disabled.length > 0) {
    const one = disabled.length === 1;
    reasons.push(
      `names ${one ? 'an addon' : 'addons'} disabled by an \`addons.disabled\` entry: ` +
        `${disabled.join(', ')}; remove ${one ? 'it' : 'them'} from that list to build`,
    );
  }

  reasons.push(`known resources: ${listNames(ordered)}`);
  return reasons.join('; ');
}

/** The known resource names, for a message that makes a typo obvious. */
function listNames(addons: readonly ResolvedAddon[]): string {
  return addons.length === 0 ? '(none)' : addons.map((addon) => addon.name).join(', ');
}
