/**
 * The single error type of the toolchain.
 *
 * Every failure carries a stable, machine-readable `code` of the shape
 * `area.reason` (for example `manifest.bad-type`); the message is formatted as
 * `<code>: <human message>` so callers can match codes with a regex and still
 * print something readable.
 */
export class AddonError extends Error {
  /** Stable code, e.g. `manifest.parse`. Never localized. */
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'AddonError';
    this.code = code;
  }
}
