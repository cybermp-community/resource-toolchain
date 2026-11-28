/**
 * `resource.toml` — the addon manifest.
 *
 * The known field set is the official CyberMP schema
 * (`schemas.cyber.mp/resource`): `client_script`, `server_script`,
 * `shared_script`, `cef_url`, `file`, `use_game_natives`; the documented
 * optional fields are `hotreload`, `author` and `version`. The legacy `files`
 * alias is rejected. `file` and every `*_script` key accept a single string or
 * an array of strings; the normalizers below always hand back arrays so the
 * rest of the toolchain never branches on the shape.
 *
 * All paths in a manifest are relative to the addon's package root.
 */
import { parse } from 'smol-toml';
import { AddonError } from './errors.js';

export interface ResourceManifest {
  client_script?: string | string[];
  server_script?: string | string[];
  shared_script?: string | string[];
  cef_url?: string;
  file?: string | string[];
  use_game_natives?: boolean;
  hotreload?: boolean;
  author?: string;
  version?: string;
}

/** Keys that name executable scripts, in execution order. */
export const SCRIPT_KEYS = ['client_script', 'server_script', 'shared_script'] as const;

export type ScriptKey = (typeof SCRIPT_KEYS)[number];

/**
 * Parse `resource.toml` text into a manifest.
 *
 * Syntax errors become `manifest.parse`, the legacy `files` key becomes
 * `manifest.legacy-files`, and a `*_script`/`file`/`cef_url` value of the
 * wrong shape becomes `manifest.bad-type`. Unknown keys are not rejected here —
 * the validator decides what a well-formed manifest may contain.
 */
export function parseManifest(text: string): ResourceManifest {
  let table: Record<string, unknown>;
  try {
    table = parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new AddonError('manifest.parse', `invalid TOML: ${detail}`);
  }

  if (Object.hasOwn(table, 'files')) {
    throw new AddonError(
      'manifest.legacy-files',
      '`files` is not supported; use `file` (a path or an array of paths)',
    );
  }

  for (const key of [...SCRIPT_KEYS, 'file'] as const) {
    requireStringOrStringArray(table, key);
  }
  requireString(table, 'cef_url');

  return table as ResourceManifest;
}

/** Script paths for one key, normalized to an array (`[]` when absent). */
export function scriptList(manifest: ResourceManifest, key: ScriptKey): string[] {
  return toList(manifest[key]);
}

/**
 * Source files the addon ships: `file` patterns normalized to an array
 * (`[]` when absent). Scripts and `cef_url` are materialized separately.
 */
export function filePatterns(manifest: ResourceManifest): string[] {
  return toList(manifest.file);
}

/** True when `cef_url` points at a remote page (`http://` or `https://`). */
export function isRemoteCefUrl(url: string): boolean {
  return /^https?:\/\//.test(url);
}

function toList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return typeof value === 'string' ? [value] : [...value];
}

function requireStringOrStringArray(table: Record<string, unknown>, key: string): void {
  const value = table[key];
  if (value === undefined) return;
  if (typeof value === 'string') return;
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) return;
  throw new AddonError(
    'manifest.bad-type',
    `\`${key}\` must be a string or an array of strings, got ${describe(value)}`,
  );
}

function requireString(table: Record<string, unknown>, key: string): void {
  const value = table[key];
  if (value === undefined || typeof value === 'string') return;
  throw new AddonError('manifest.bad-type', `\`${key}\` must be a string, got ${describe(value)}`);
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return 'an array with non-string entries';
  if (value === null) return 'null';
  if (typeof value === 'object') return 'a table';
  return `a ${typeof value}`;
}
