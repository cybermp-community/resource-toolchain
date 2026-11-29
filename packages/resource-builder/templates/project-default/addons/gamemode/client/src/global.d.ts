import type { MpClient } from '__CLIENT_TYPES_PACKAGE__';

/** The REDscript example compiled from `assets/reds/TestReds.reds`. */
interface TestReds {
  Hello(): string;
}

declare global {
  const mp: MpClient & { game: { TestReds: TestReds } };
}
