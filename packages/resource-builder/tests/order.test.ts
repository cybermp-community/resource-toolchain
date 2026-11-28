import { describe, expect, it } from 'vitest';
import { orderAddons } from '../src/addons/order.js';
import type { ResolvedAddon } from '../src/addons/types.js';

function addon(name: string, overrides: Partial<ResolvedAddon> = {}): ResolvedAddon {
  return {
    name,
    dir: `/addons/${name}`,
    version: '1.0.0',
    source: 'local',
    requires: [],
    kind: 'source',
    ...overrides,
  };
}

/** Run `call` and return the message of the error it throws. */
function errorText(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the call to throw');
}

const hud = (overrides: Partial<ResolvedAddon> = {}) => addon('hud', overrides);
const economy = () => addon('economy');
const zeta = () => addon('zeta');
const alpha = () => addon('alpha');
const a = (overrides: Partial<ResolvedAddon> = {}) => addon('a', overrides);
const b = (overrides: Partial<ResolvedAddon> = {}) => addon('b', overrides);

describe('orderAddons', () => {
  it('places a dependency before its dependent', () => {
    const out = orderAddons([hud({ requires: ['economy'] }), economy()], [], []);
    expect(out.map((x) => x.name)).toEqual(['economy', 'hud']);
  });

  it('uses config order for independent addons', () => {
    const out = orderAddons([zeta(), alpha()], ['zeta'], []);
    expect(out.map((x) => x.name)).toEqual(['zeta', 'alpha']);
  });

  it('falls back to lexicographic order', () => {
    expect(orderAddons([zeta(), alpha()], [], []).map((x) => x.name)).toEqual(['alpha', 'zeta']);
  });

  it('reports a cycle with its members', () => {
    expect(() => orderAddons([a({ requires: ['b'] }), b({ requires: ['a'] })], [], []))
      .toThrowError(/order\.cycle.*a.*b/);
  });

  it('reports an unknown requirement', () => {
    expect(() => orderAddons([hud({ requires: ['ghost'] })], [], []))
      .toThrowError(/order\.unknown-requires.*ghost/);
  });

  it('reports duplicate resource names with both sources', () => {
    const run = () =>
      orderAddons(
        [
          hud({ source: 'npm', dir: '/node_modules/hud' }),
          hud({ source: 'local', dir: '/addons/hud' }),
        ],
        [],
        [],
      );

    expect(run).toThrowError(/addon\.duplicate-name/);
    const message = errorText(run);
    expect(message).toContain('npm addon at `/node_modules/hud`');
    expect(message).toContain('local addon at `/addons/hud`');
  });

  it('drops disabled addons but still validates their requires', () => {
    expect(orderAddons([hud({ requires: ['economy'] }), economy()], [], ['hud']).map((x) => x.name))
      .toEqual(['economy']);
  });

  it('rejects an enabled addon that requires a disabled one', () => {
    const run = () => orderAddons([hud({ requires: ['economy'] }), economy()], [], ['economy']);

    expect(run).toThrowError(/order\.disabled-requires/);
    const message = errorText(run);
    expect(message).toContain('addon `hud`');
    expect(message).toContain('requires `economy`');
    expect(message).toContain('`addons.disabled` entry `economy`');
  });

  it('rejects an addons.order entry that names no addon', () => {
    const run = () => orderAddons([zeta()], ['ghost'], []);

    expect(run).toThrowError(/order\.unknown-name.*ghost/);
    expect(errorText(run)).toContain('`addons.order` entry `ghost`');
  });

  it('rejects an addons.disabled entry that names no addon', () => {
    const run = () => orderAddons([zeta()], [], ['ghost']);

    expect(run).toThrowError(/order\.unknown-name.*ghost/);
    expect(errorText(run)).toContain('`addons.disabled` entry `ghost`');
  });

  it('prints a cycle in the order its edges form', () => {
    const run = () =>
      orderAddons(
        [
          addon('alpha', { requires: ['zulu'] }),
          addon('zulu', { requires: ['mike'] }),
          addon('mike', { requires: ['alpha'] }),
        ],
        [],
        [],
      );

    expect(run).toThrowError(/order\.cycle/);
    // Alphabetical would read `alpha -> mike -> zulu`; the declared edges are
    // alpha requires zulu requires mike requires alpha.
    expect(errorText(run)).toContain('requires cycle: alpha -> zulu -> mike -> alpha');
  });
});
