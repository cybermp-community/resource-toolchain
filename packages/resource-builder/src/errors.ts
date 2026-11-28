/**
 * The builder's error type.
 *
 * Same contract as `AddonError` in `@cybermp-community/addon`: a stable,
 * machine-readable `code` of the shape `area.reason` (for example
 * `config.unknown-key`) and a message formatted as `<code>: <human message>`,
 * so callers can match codes with a regex and still print something readable.
 */
export class BuilderError extends Error {
  /** Stable code, e.g. `config.parse`. Never localized. */
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'BuilderError';
    this.code = code;
  }
}

/**
 * The subset of the addon validator's `Issue` this module needs. Declared
 * structurally so the builder does not depend on the addon package here.
 */
export interface AddonIssueLike {
  code: string;
  level: string;
  message: string;
}

/**
 * Turn a failed `validateAddon` pass into a {@link BuilderError}.
 *
 * The first error's code is kept as the builder error's code, so an install
 * that fails because the package has no marker still reports
 * `package.missing-marker` — the code the author's own `cybermp-addon check`
 * printed — and every other error is appended to the message so one command
 * run names every reason.
 */
export function invalidAddonError(label: string, issues: readonly AddonIssueLike[]): BuilderError {
  const errors = issues.filter((issue) => issue.level === 'error');
  const [first] = errors;
  const detail = errors.map((issue) => `${issue.code}: ${issue.message}`).join('; ');
  return new BuilderError(
    first?.code ?? 'addon.invalid',
    `${label} is not a valid addon${detail === '' ? '' : `: ${detail}`}`,
  );
}
