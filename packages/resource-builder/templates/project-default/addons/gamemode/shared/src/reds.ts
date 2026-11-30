/**
 * Types for the game classes this addon compiles from REDscript.
 *
 * `assets/reds/TestReds.reds` ships no TypeScript definitions of its own: this
 * is the declaration the author writes by hand. It is plain `.ts` with nothing
 * but types on purpose — one file serves the client here and every project that
 * installs the addon, because `types:emit` publishes it with the package.
 *
 * Two rules make it reusable:
 *
 * - no `.d.ts`: declaration emit does not copy `.d.ts` inputs, so a re-export of
 *   one would leave a module the package does not contain;
 * - no engine types (`@cybermp/*-types`): the official and community sets are
 *   different packages, so a declaration importing one cannot compile against
 *   the other.
 */
export interface TestReds {
  /** `public static func Hello() -> String` in `assets/reds/TestReds.reds`. */
  Hello(): string;
}
