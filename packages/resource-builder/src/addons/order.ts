/**
 * Load order: the sequence addons appear in `server.toml.resources`.
 *
 * The order is a topological sort over the `requires` edges, and it is fully
 * deterministic — `cybermp check` compares the resolved order against the file
 * on disk, so any environmental wobble would flap CI. Ties between addons that
 * are ready at the same time break on their index in `addons.order`, then on
 * the resource name (plain code-unit order, not locale-aware).
 *
 * Disabled addons still take part in validation: a requirement they carry must
 * resolve, and a cycle that runs through them is still a broken graph. They are
 * dropped from the result afterwards, so nothing downstream builds or lists
 * them — which is also why an enabled addon may not require one.
 */
import { BuilderError } from '../errors.js';
import type { ResolvedAddon } from './types.js';

/**
 * Return the addons in load order: a dependency precedes every addon that
 * requires it, independent addons follow `order` and then their names, and
 * disabled addons are removed.
 *
 * Errors: a resource name supplied by two addons is `addon.duplicate-name`
 * (both sources are named), an `addons.order`, `addons.disabled` or
 * `addons.overrides` entry that names no resolved addon is `order.unknown-name`,
 * a requirement that no addon provides is `order.unknown-requires`, an enabled
 * addon requiring a disabled one is `order.disabled-requires`, and a cycle is
 * `order.cycle` with its members in edge order.
 */
export function orderAddons(
  addons: ResolvedAddon[],
  order: string[],
  disabled: string[],
  overrides: readonly string[] = [],
): ResolvedAddon[] {
  const byName = indexByName(addons);
  validateConfigNames(byName, order, disabled, overrides);
  validateRequires(addons, byName);
  validateDependenciesEnabled(addons, disabled);

  const ordered = sortTopologically(addons, byName, order);
  const skipped = new Set(disabled);
  return ordered.filter((addon) => !skipped.has(addon.name));
}

/**
 * Map resource name to addon, rejecting a name that two addons both provide.
 *
 * A collision is never last-one-wins: which addon won would depend on the
 * discovery order of two unrelated sources.
 */
function indexByName(addons: ResolvedAddon[]): Map<string, ResolvedAddon> {
  const byName = new Map<string, ResolvedAddon>();

  for (const addon of addons) {
    const existing = byName.get(addon.name);
    if (existing !== undefined) {
      throw new BuilderError(
        'addon.duplicate-name',
        `resource \`${addon.name}\` is provided by both ${describe(existing)} and ${describe(addon)}`,
      );
    }
    byName.set(addon.name, addon);
  }

  return byName;
}

/** `npm addon at \`/path\`` — enough to tell two same-named addons apart. */
function describe(addon: ResolvedAddon): string {
  return `${addon.source} addon at \`${addon.dir}\``;
}

/**
 * `addons.order`, `addons.disabled` and `addons.overrides` all carry explicit
 * user intent: a name there that nothing resolves is a typo or a leftover after
 * a manual edit, and ignoring it would silently change the order, keep an addon
 * enabled, or validate an override that is never applied.
 */
function validateConfigNames(
  byName: Map<string, ResolvedAddon>,
  order: string[],
  disabled: string[],
  overrides: readonly string[],
): void {
  for (const name of order) {
    if (byName.has(name)) continue;
    throw new BuilderError(
      'order.unknown-name',
      `\`addons.order\` entry \`${name}\` does not name a resolved addon`,
    );
  }

  for (const name of disabled) {
    if (byName.has(name)) continue;
    throw new BuilderError(
      'order.unknown-name',
      `\`addons.disabled\` entry \`${name}\` does not name a resolved addon`,
    );
  }

  for (const name of overrides) {
    if (byName.has(name)) continue;
    throw new BuilderError(
      'order.unknown-name',
      `\`addons.overrides\` entry \`${name}\` does not name a resolved addon`,
    );
  }
}

/**
 * Every `requires` entry must name a resolved addon. Disabled addons count as
 * resolved: they are installed, so a dependency on one is a configuration
 * mistake to report, not an unknown name.
 */
function validateRequires(addons: ResolvedAddon[], byName: Map<string, ResolvedAddon>): void {
  for (const addon of [...addons].sort((left, right) => compareStrings(left.name, right.name))) {
    for (const requirement of addon.requires) {
      if (byName.has(requirement)) continue;
      throw new BuilderError(
        'order.unknown-requires',
        `addon \`${addon.name}\` requires \`${requirement}\`, which is not installed; add it with \`cybermp add ${requirement}\``,
      );
    }
  }
}

/**
 * `requires` is a hard dependency: a disabled addon never reaches
 * `server.toml`, so a list that orders its dependent looks valid but cannot work
 * at runtime. Disabled addons may still require each other or enabled addons —
 * they are not part of the output.
 */
function validateDependenciesEnabled(addons: ResolvedAddon[], disabled: string[]): void {
  const skipped = new Set(disabled);
  const sorted = [...addons].sort((left, right) => compareStrings(left.name, right.name));

  for (const addon of sorted) {
    if (skipped.has(addon.name)) continue;
    for (const requirement of addon.requires) {
      if (!skipped.has(requirement)) continue;
      throw new BuilderError(
        'order.disabled-requires',
        `addon \`${addon.name}\` requires \`${requirement}\`, which is disabled by the \`addons.disabled\` entry \`${requirement}\``,
      );
    }
  }
}

/**
 * Kahn's algorithm over `requires` edges (requirement → dependent).
 *
 * The ready set is kept sorted by the tie-break rule, so the result depends
 * only on the addon set, the configured order and the names — never on the
 * order the addons were discovered in.
 */
function sortTopologically(
  addons: ResolvedAddon[],
  byName: Map<string, ResolvedAddon>,
  order: string[],
): ResolvedAddon[] {
  const compare = tieBreaker(order);
  const incoming = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const name of byName.keys()) {
    incoming.set(name, 0);
  }
  for (const addon of addons) {
    // A repeated `requires` entry is one edge; the validator normally rejects
    // duplicates, but ordering must not depend on that guarantee.
    const requirements = new Set(addon.requires);
    for (const requirement of requirements) {
      const list = dependents.get(requirement);
      if (list === undefined) dependents.set(requirement, [addon.name]);
      else list.push(addon.name);
    }
    incoming.set(addon.name, requirements.size);
  }

  const ready: string[] = [];
  for (const [name, count] of incoming) {
    if (count === 0) ready.push(name);
  }
  ready.sort(compare);

  const ordered: ResolvedAddon[] = [];
  while (ready.length > 0) {
    const name = ready.shift();
    if (name === undefined) break;

    const addon = byName.get(name);
    if (addon !== undefined) ordered.push(addon);

    for (const dependent of dependents.get(name) ?? []) {
      const remaining = (incoming.get(dependent) ?? 0) - 1;
      incoming.set(dependent, remaining);
      if (remaining === 0) {
        ready.push(dependent);
        ready.sort(compare);
      }
    }
  }

  if (ordered.length < byName.size) {
    throw cycleError(incoming, addons);
  }

  return ordered;
}

/**
 * Ready-set comparator: index in `addons.order` first (unlisted addons last),
 * then the resource name.
 */
function tieBreaker(order: string[]): (left: string, right: string) => number {
  const positions = new Map<string, number>();
  order.forEach((name, index) => {
    if (!positions.has(name)) positions.set(name, index);
  });

  const rank = (name: string): number => positions.get(name) ?? Number.POSITIVE_INFINITY;

  return (left, right) => {
    const leftRank = rank(left);
    const rightRank = rank(right);
    if (leftRank !== rightRank) return leftRank < rightRank ? -1 : 1;
    return compareStrings(left, right);
  };
}

/** Code-unit comparison: the same answer on every host and locale. */
function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Report a cycle by printing it as the chain of edges that actually exists:
 * `a -> b -> a` means `a` requires `b`, which requires `a`. Members follow the
 * `requires` direction, not the alphabetical order used to pick which cycle to
 * report, so the arrows never imply an edge the addons do not declare.
 *
 * Only addons left with unresolved requirements can be in or behind a cycle, so
 * the search starts there; the first cycle found in name order is reported.
 */
function cycleError(incoming: Map<string, number>, addons: ResolvedAddon[]): BuilderError {
  const requiresOf = new Map<string, string[]>();
  for (const addon of addons) requiresOf.set(addon.name, addon.requires);

  const stuck = [...incoming.entries()]
    .filter(([, count]) => count > 0)
    .map(([name]) => name)
    .sort(compareStrings);

  const cycle = findCycle(stuck, requiresOf);
  if (cycle === undefined || cycle.length === 0) {
    // Unreachable: Kahn leaves at least one requirement unresolved only when a
    // cycle exists, and the search finds one.
    throw new BuilderError(
      'order.cycle',
      `requires cycle: ${stuck.join(', ')} cannot be ordered`,
    );
  }

  // Each member appears once in the chain; the first is repeated as the closing
  // node so the final arrow is the edge that closes the loop.
  return new BuilderError('order.cycle', `requires cycle: ${[...cycle, cycle[0]].join(' -> ')}`);
}

/**
 * Depth-first search for one cycle among `candidates`. Requirements outside the
 * candidate set are ignored: they already sorted, so they cannot be in a cycle.
 */
function findCycle(
  candidates: string[],
  requiresOf: Map<string, string[]>,
): string[] | undefined {
  const allowed = new Set(candidates);
  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];

  const visit = (name: string): string[] | undefined => {
    state.set(name, 'visiting');
    path.push(name);

    for (const requirement of requiresOf.get(name) ?? []) {
      if (!allowed.has(requirement)) continue;
      const seen = state.get(requirement);
      if (seen === 'visiting') return path.slice(path.indexOf(requirement));
      if (seen === undefined) {
        const cycle = visit(requirement);
        if (cycle !== undefined) return cycle;
      }
    }

    path.pop();
    state.set(name, 'done');
    return undefined;
  };

  for (const name of candidates) {
    if (state.has(name)) continue;
    const cycle = visit(name);
    if (cycle !== undefined) return cycle;
  }

  return undefined;
}
