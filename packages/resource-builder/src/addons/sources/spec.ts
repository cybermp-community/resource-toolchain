/**
 * Addon specs: the one-line forms `cybermp add` accepts, and what each one
 * means.
 *
 * | Input                          | Kind      |
 * | ------------------------------ | --------- |
 * | `@scope/pkg`, `pkg@1.2.0`      | `npm`     |
 * | `gh:owner/repo@v1.2.0`         | `release` |
 * | `gl:group/repo@v1.2.0`         | `release` |
 * | `https://host/addon.zip`       | `url`     |
 * | `./addons/hud`, `../shared`    | `path`    |
 *
 * Parsing is pure apart from the path check, which looks at the filesystem so a
 * bare name that happens to be a directory (`addons/hud`) is still read as a
 * path. That check resolves against the project root when the caller passes
 * one — the directory `registerPathAddon` will use — and never against the
 * process working directory, so `cybermp add addons/hud` behaves the same from
 * any subdirectory. Relative path specs keep the exact spelling the user typed:
 * the project config stores `addons.local` as authored, so normalizing here
 * would make the committed entry differ from the command.
 *
 * Every failure is a `BuilderError` with a `spec.*` code: a bare name that is
 * not a package name (`spec.npm`), a `gh:`/`gl:` spec without `<owner>/<repo>`
 * or with an empty tag (`spec.release`), an `http(s)` URL that is not one
 * (`spec.url`), and an empty spec (`spec.empty`).
 */
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { BuilderError } from '../../errors.js';

/** Release hosts the toolchain knows how to talk to. */
export type ReleaseHost = 'github' | 'gitlab';

/** An npm package, optionally at a range; the package manager pins it. */
export interface NpmAddonSpec {
  kind: 'npm';
  /** Package name, scoped or not: `@scope/pkg` or `pkg`. */
  name: string;
  /** Requested range or version, when the spec carried one. */
  range?: string;
}

/** A release archive on GitHub or GitLab. */
export interface ReleaseAddonSpec {
  kind: 'release';
  host: ReleaseHost;
  /** `owner/repo`; a GitLab subgroup keeps its extra segments. */
  repo: string;
  /** Release tag, or omitted for the repository's latest release. */
  tag?: string;
}

/** A direct link to a release archive. */
export interface UrlAddonSpec {
  kind: 'url';
  url: string;
}

/** A directory in the project, or next to it. */
export interface PathAddonSpec {
  kind: 'path';
  path: string;
}

/** One parsed addon spec. */
export type AddonSpec = NpmAddonSpec | ReleaseAddonSpec | UrlAddonSpec | PathAddonSpec;

/** Options of {@link parseAddonSpec}. */
export interface ParseAddonSpecOptions {
  /** Project root a bare name is checked against; defaults to the process cwd. */
  root?: string;
}

const URL_PATTERN = /^https?:\/\//i;

/** npm names: one lowercase-ish segment, or `@scope/segment`. */
const PACKAGE_NAME_PATTERN = /^(?:@[^/@\s]+\/)?[^/@\s]+$/;

/**
 * A semver range and nothing else.
 *
 * Deliberately narrower than npm's grammar: no `&`, `|`, `%`, quotes or
 * backslashes, because the range is handed to a package manager process and on
 * Windows that means a `cmd.exe` command line. Everything a real range needs —
 * `^ ~ * x X - . + < > =` and spaces — is allowed.
 */
const RANGE_PATTERN = /^[A-Za-z0-9.+~^*<>=| -]+$/;

/**
 * Parse an addon spec.
 *
 * Prefixes and URLs are recognized first, then a filesystem path (explicit `./`,
 * `../`, an absolute path, or a name that exists as a directory), and anything
 * else must be an npm package name. `options.root` is the project root the
 * existence check resolves against; without it the process working directory is
 * used, which is only correct for callers that have no project (the tests).
 *
 * Errors: `spec.empty`, `spec.release`, `spec.url`, `spec.npm`.
 */
export function parseAddonSpec(input: string, options: ParseAddonSpecOptions = {}): AddonSpec {
  const value = input.trim();
  if (value === '') {
    throw new BuilderError('spec.empty', 'an addon spec is required');
  }

  if (value.startsWith('gh:')) return parseRelease('github', value.slice('gh:'.length), value);
  if (value.startsWith('gl:')) return parseRelease('gitlab', value.slice('gl:'.length), value);
  if (URL_PATTERN.test(value)) return parseUrl(value);
  if (looksLikePath(value, options.root)) return { kind: 'path', path: value };

  return parseNpm(value);
}

/**
 * `owner/repo[@tag]`. The tag is split at the last `@`, so a tag may itself
 * contain one; `.git` is dropped because the API names the repository, not the
 * clone URL.
 */
function parseRelease(host: ReleaseHost, rest: string, original: string): ReleaseAddonSpec {
  const separator = rest.lastIndexOf('@');
  const repoPart = separator === -1 ? rest : rest.slice(0, separator);
  const tag = separator === -1 ? undefined : rest.slice(separator + 1);

  if (tag === '') {
    throw new BuilderError(
      'spec.release',
      `\`${original}\` has an empty tag; drop the \`@\` to follow the latest release`,
    );
  }

  const repo = repoPart.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  const segments = repo.split('/');
  if (
    segments.length < 2 ||
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..' || /\s/.test(segment),
    )
  ) {
    const prefix = host === 'github' ? 'gh' : 'gl';
    throw new BuilderError(
      'spec.release',
      `\`${original}\` must name a repository as \`${prefix}:<owner>/<repo>[@<tag>]\``,
    );
  }

  return tag === undefined ? { kind: 'release', host, repo } : { kind: 'release', host, repo, tag };
}

/** A direct archive URL; the download step rejects a non-archive target. */
function parseUrl(value: string): UrlAddonSpec {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new BuilderError(
      'spec.url',
      `\`${value}\` is not a valid URL: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BuilderError('spec.url', `\`${value}\` must be an http(s) URL`);
  }
  return { kind: 'url', url: value };
}

/**
 * True for the spellings that can only be a path. A bare relative name that
 * exists under `root` is a path too, which keeps `cybermp add addons/hud`
 * working without a `./` prefix from any working directory; the exception is a
 * scoped npm name, whose `@` cannot start a path segment.
 */
function looksLikePath(value: string, root: string | undefined): boolean {
  if (value.startsWith('./') || value.startsWith('../')) return true;
  if (value.startsWith('.\\') || value.startsWith('..\\')) return true;
  if (isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value)) return true;
  if (value.startsWith('@')) return false;
  return existsSync(resolve(root ?? process.cwd(), value));
}

/**
 * `name[@range]`. A scoped name starts with `@`, so the range separator is the
 * next `@`, never the first character.
 */
function parseNpm(value: string): NpmAddonSpec {
  const separator = value.indexOf('@', 1);
  const name = separator === -1 ? value : value.slice(0, separator);
  const range = separator === -1 ? undefined : value.slice(separator + 1);

  if (!PACKAGE_NAME_PATTERN.test(name) || name.includes('\\')) {
    throw new BuilderError(
      'spec.npm',
      `\`${value}\` is not an addon spec: expected an npm package, ` +
        '`gh:<owner>/<repo>[@<tag>]`, `gl:<group>/<repo>[@<tag>]`, an http(s) URL or a path',
    );
  }
  if (range === '') {
    throw new BuilderError('spec.npm', `\`${value}\` has an empty version range`);
  }
  if (range !== undefined && !RANGE_PATTERN.test(range)) {
    // The range reaches the package manager as an argv entry, and on Windows it
    // is pasted into a `cmd.exe` command line where `&`, `|`, `%` and friends
    // are syntax. A semver range never needs them, so refuse the shape outright
    // instead of escaping per platform.
    throw new BuilderError(
      'spec.npm',
      `\`${range}\` is not a version range: use semver (\`^1.2.0\`, \`~1.2\`, \`1.x\`, \`>=1 <2\`)`,
    );
  }

  return range === undefined ? { kind: 'npm', name } : { kind: 'npm', name, range };
}
