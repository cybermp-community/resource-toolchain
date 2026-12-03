import { expect, it } from 'vitest';
import type { ResolvedAddon } from '../src/addons/types.js';
import { normalizeFilter, selectAddons, splitFilterList } from '../src/build/filter.js';

function addon(name: string, overrides: Partial<ResolvedAddon> = {}): ResolvedAddon {
  return {
    name,
    dir: `/tmp/${name}`,
    version: '1.0.0',
    source: 'local',
    requires: [],
    kind: 'source',
    ...overrides,
  };
}

it('splits and trims a comma list, keeping empty entries for the CLI', () => {
  expect(splitFilterList('hud, gamemode')).toEqual(['hud', 'gamemode']);
  expect(splitFilterList('hud,,gamemode')).toEqual(['hud', '', 'gamemode']);
});

it('normalises a string or array, dropping empties and duplicates', () => {
  expect(normalizeFilter('hud, hud, gamemode')).toEqual(['hud', 'gamemode']);
  expect(normalizeFilter([' hud ', 'gamemode'])).toEqual(['hud', 'gamemode']);
  expect(normalizeFilter(undefined)).toEqual([]);
});

it('selects the named addons in load order', () => {
  const ordered = [addon('gamemode'), addon('hud')];
  expect(selectAddons(ordered, ordered, 'hud,gamemode').map((a) => a.name)).toEqual([
    'gamemode',
    'hud',
  ]);
  expect(selectAddons(ordered, ordered).map((a) => a.name)).toEqual(['gamemode', 'hud']);
});

it('names every unknown filter entry and keeps the known list in the message', () => {
  const ordered = [addon('gamemode'), addon('hud')];
  expect(() => selectAddons(ordered, ordered, 'ghost,phantom')).toThrowError(
    /build\.unknown-filter/,
  );
  try {
    selectAddons(ordered, ordered, 'ghost,phantom');
  } catch (error) {
    const message = (error as Error).message;
    expect(message).toContain('--filter=ghost,phantom');
    expect(message).toContain('ghost');
    expect(message).toContain('phantom');
    expect(message).toContain('gamemode, hud');
  }
});

it('separates the disabled reason from a typo', () => {
  const all = [addon('gamemode'), addon('hud')];
  const enabled = [addon('gamemode')];
  expect(() => selectAddons(all, enabled, 'hud')).toThrowError(/addons\.disabled/);
  try {
    selectAddons(all, enabled, 'hud');
  } catch (error) {
    expect((error as Error).message).not.toContain('matches no addon');
  }
});
