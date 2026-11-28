/**
 * The JSON Schema of `resource.toml`, and the writer that materializes it.
 *
 * `resource.toml` is TOML, but the contract is expressed as JSON Schema so
 * editors (via Taplo) and documentation can consume one artifact. The shape is
 * the official CyberMP schema (`schemas.cyber.mp/resource`): the same nine
 * keys, `*_script` and `file` accepting a string or an array of strings, and
 * `additionalProperties: true`. The legacy `files` alias is deliberately
 * absent — the parser rejects it (`manifest.legacy-files`).
 *
 * The file is committed under `schema/` and shipped in the tarball, so the
 * `schema` subcommand hands out a real path; `ensureResourceSchema` writes it
 * back only when the copy is missing (a pruned install, a fresh checkout).
 */
import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Absolute path of the shipped schema.
 *
 * Resolved from this module's URL, which is `src/schema.ts` when run from
 * source and `dist/cli.js` (or a shared chunk next to it) after the build — in
 * both cases one directory below the package root.
 */
export const RESOURCE_SCHEMA_PATH = fileURLToPath(
  new URL('../schema/resource-manifest.json', import.meta.url),
);

/** `resource.toml` as JSON Schema. Kept in sync with the committed copy by a test. */
export const resourceManifestSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://schemas.cybermp-community.dev/addon/resource-manifest.json',
  title: 'CyberMP addon resource.toml',
  description:
    "The resource.toml contract of a CyberMP addon: the scripts the game's resource manager loads, " +
    'the CEF page, the files the package ships, and the GameNatives and hotreload switches. ' +
    'Every path is relative to the addon package root and must stay inside it. ' +
    'Mirrors the official schema at schemas.cyber.mp/resource, plus the documented optional ' +
    'fields `author` and `version`; the legacy `files` key is not part of the contract.',
  type: 'object',
  additionalProperties: true,
  $comment:
    'Unknown top-level keys are allowed on purpose: the official schema declares additionalProperties, so an ' +
    'addon may carry fields a newer toolchain adds and an older validator still accepts them. The legacy ' +
    '`files` key is the one exception — the parser rejects it with `manifest.legacy-files`; the field is `file`.',
  properties: {
    client_script: {
      description:
        'Script run in the game client, relative to the package root. One path or a list; a list is loaded in order.',
      $ref: '#/$defs/stringOrStringArray',
    },
    server_script: {
      description:
        'Script run by the CyberMP server, relative to the package root. One path or a list; a list is loaded in order.',
      $ref: '#/$defs/stringOrStringArray',
    },
    shared_script: {
      description:
        'Script loaded on both sides, relative to the package root. Part of the official schema ' +
        'even though the addon guide does not mention it. One path or a list.',
      $ref: '#/$defs/stringOrStringArray',
    },
    cef_url: {
      description:
        'The CEF page: either a page inside the package (checked as a file and copied), or an ' +
        'absolute http(s) URL (not checked, not copied — the server serves it, and watch mode can ' +
        'point it at a dev server).',
      type: 'string',
    },
    file: {
      description:
        'Files the addon ships besides its scripts and CEF page — assets, .lua, .reds, .archive — ' +
        'as a glob or a list of globs, relative to the package root. Every pattern must match at ' +
        'least one file and may not leave the package.',
      $ref: '#/$defs/stringOrStringArray',
    },
    use_game_natives: {
      description: 'Expose the CyberMP GameNatives API to the addon.',
      type: 'boolean',
      default: false,
    },
    hotreload: {
      description: 'Reload the resource when its files change during development.',
      type: 'boolean',
      default: false,
    },
    author: {
      description: 'Metadata only: the addon author, shown by tooling and never interpreted.',
      type: 'string',
    },
    version: {
      description: 'Metadata only: the resource version. The authoritative version is package.json.',
      type: 'string',
    },
  },
  $defs: {
    stringOrStringArray: {
      description: 'One string, or an array of strings.',
      oneOf: [
        { type: 'string' },
        { type: 'array', items: { type: 'string' } },
      ],
    },
  },
} as const;

/** The schema as the file on disk spells it: two-space JSON, trailing newline. */
export function serializeResourceSchema(): string {
  return `${JSON.stringify(resourceManifestSchema, null, 2)}\n`;
}

/**
 * Return `target` after making sure a schema file is there.
 *
 * An existing file is reused untouched: it may be the author's own edited copy
 * or a newer committed one, and silently rewriting it would be a surprise. A
 * missing file (or missing parent directory) is created from
 * {@link resourceManifestSchema}.
 */
export async function ensureResourceSchema(target: string = RESOURCE_SCHEMA_PATH): Promise<string> {
  if (await exists(target)) return target;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, serializeResourceSchema());
  return target;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
