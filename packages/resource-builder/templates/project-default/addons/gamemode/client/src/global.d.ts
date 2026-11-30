import type { MpClient } from '__CLIENT_TYPES_PACKAGE__';

/**
 * The REDscript example compiled from `assets/reds/TestReds.reds`.
 *
 * The class is absent from a `--no-redscripts` build, so the client treats it
 * as optional and guards the access at runtime.
 */
interface TestReds {
  Hello(): string;
}

declare global {
  const mp: MpClient & { game: { TestReds?: TestReds } };
}
