import type { MpClient } from '__CLIENT_TYPES_PACKAGE__';
import type { TestReds } from '__GAMEMODE_SHARED_PACKAGE__';

/**
 * Realm typing: the client side of `mp`.
 *
 * Each realm declares its own `mp`, because one program cannot hold two
 * declarations of the global. `game` is where the REDscript classes land: the
 * example class is compiled from `assets/reds/TestReds.reds`, and its
 * declaration lives in the `shared` realm (`shared/src/reds.ts`), so one shape
 * types this client and every project that installs the addon.
 *
 * The class is absent from a `--no-redscripts` build, so the client treats it
 * as optional and guards the access at runtime. `MpClient['game'] & …` adds the
 * class to the natives instead of replacing them.
 */
declare global {
  const mp: MpClient & { game: MpClient['game'] & { TestReds?: TestReds } };
}
