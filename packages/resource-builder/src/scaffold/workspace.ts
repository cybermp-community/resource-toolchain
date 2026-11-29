/**
 * Workspace globs for realm packages.
 *
 * A realm package (`addons/<name>/client`, `/server`, `/browser`, `/shared`) is
 * a workspace member, so a realm's `workspace:*` dependency only resolves when
 * the project's workspace file names it. `init` and `create addon` call
 * {@link ensureWorkspacePatterns} to add the globs a hand-edited project may
 * lack, without touching the rest of the file:
 *
 * - pnpm reads `pnpm-workspace.yaml`, a hand-written YAML file with comments
 *   and build settings, so the editor works on the text — it appends missing
 *   entries at the end of the `packages:` sequence and preserves the file's
 *   line endings and indentation rather than re-serializing it;
 * - npm, yarn and bun read `package.json#workspaces`, so only that key is
 *   merged and the rest of the manifest (including `private: true`) is
 *   preserved as parsed JSON.
 *
 * Errors, all `BuilderError` with a stable code: `workspace.read` when a file
 * exists but cannot be read, `workspace.parse` for malformed `package.json`,
 * `workspace.bad-type` when `workspaces` is neither a string array nor an
 * object with one, and `workspace.write` when the atomic replace fails.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PackageManager } from '../addons/sources/npm.js';
import { BuilderError } from '../errors.js';

/** The workspace globs every realm-package project needs. */
export const WORKSPACE_PATTERNS: readonly string[] = [
  'addons/*',
  'addons/*/browser',
  'addons/*/client',
  'addons/*/server',
  'addons/*/shared',
];

/** The pnpm workspace file, relative to the project root. */
const PNPM_WORKSPACE_FILENAME = 'pnpm-workspace.yaml';

/** Indentation used for a new `packages:` sequence with no entries to copy. */
const DEFAULT_INDENT = '  ';

/**
 * Append the patterns `text` lacks to the `packages:` sequence of a
 * `pnpm-workspace.yaml`.
 *
 * The sequence ends at the next top-level key or EOF, and the new entries are
 * inserted right after its last entry, keeping any comments and blank lines
 * that follow. A flow sequence (`packages: ["addons/*"]`) is parsed and kept —
 * extra globs the project listed are never dropped — and rendered as a block
 * list so the missing entries can be appended. When the file has no
 * `packages:` key the sequence is created at the top, because pnpm ignores
 * globs written after another top-level key. The text is returned unchanged
 * when every pattern is already listed, and an input pattern that already
 * appears is not duplicated.
 */
export function addPatternsToPnpmWorkspace(
  text: string,
  patterns: readonly string[],
): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);

  const header = findPackagesHeader(lines);
  if (header === -1) {
    const block = manifestBlock(patterns, DEFAULT_INDENT);
    if (text === '') return `${block.join(eol)}${eol}`;
    return [...block, '', ...lines].join(eol);
  }

  const inline = headerValue(lines[header] ?? '');
  if (inline.startsWith('[')) {
    return appendToFlowSequence(lines, header, patterns, eol);
  }
  if (inline !== '' && !inline.startsWith('#')) {
    throw new BuilderError(
      'workspace.bad-type',
      `\`packages:\` in pnpm-workspace.yaml has the inline value ${JSON.stringify(inline)}; only a block or flow sequence can be extended`,
    );
  }

  const { entries, last: lastEntry, indent } = scanPackages(lines, header);

  const missing = unique(patterns).filter((pattern) => !entries.includes(pattern));
  if (missing.length === 0) return text;

  const entryIndent = indent ?? DEFAULT_INDENT;
  const added = missing.map((pattern) => `${entryIndent}- "${pattern}"`);
  lines.splice(lastEntry + 1, 0, ...added);
  return lines.join(eol);
}

/** The `packages:` header of a line: the key, any spacing before the colon, the colon. */
const PACKAGES_HEADER = /^(packages\s*:)/;

/** The one match both the header lookup and its value slice come from. */
function packagesHeaderMatch(line: string): RegExpExecArray | null {
  return PACKAGES_HEADER.exec(line);
}

/** Index of the `packages:` header line, or `-1`. */
function findPackagesHeader(lines: readonly string[]): number {
  return lines.findIndex((line) => packagesHeaderMatch(line) !== null);
}

/** The value after the `packages:` header, trimmed (`''` for a bare header). */
function headerValue(line: string): string {
  const match = packagesHeaderMatch(line);
  return match === null ? '' : line.slice(match[0].length).trim();
}

/**
 * Merge the missing patterns into a flow sequence (`packages: ["a", "b"]`),
 * single-line or spread over several lines.
 *
 * Every scalar already listed is kept: a glob such as `my-plugin/*` is the
 * project's own workspace membership, not a pattern this builder owns, so
 * dropping it would silently break that member. The sequence is rendered as a
 * block list with the existing entries first, which appends entries without
 * having to preserve YAML flow quoting. A trailing comment on the header line
 * survives. An empty `[]` yields the same block the previous inline rewrite
 * produced.
 */
function appendToFlowSequence(
  lines: string[],
  header: number,
  patterns: readonly string[],
  eol: string,
): string {
  const { entries, comment, end } = readFlow(lines, header);
  const missing = unique(patterns).filter((pattern) => !entries.includes(pattern));
  if (missing.length === 0) return lines.join(eol);

  const block = [...entries, ...missing].map(
    (pattern) => `${DEFAULT_INDENT}- "${pattern}"`,
  );
  // Keep the header as written (`packages :` included) and its comment.
  const headerMatch = packagesHeaderMatch(lines[header] ?? '');
  const key = headerMatch === null ? 'packages:' : headerMatch[0];
  lines.splice(header, end - header + 1, `${key}${comment}`, ...block);
  return lines.join(eol);
}

/** Gather a flow sequence that starts on the header line, ending at its `]`. */
function readFlow(
  lines: readonly string[],
  header: number,
): { entries: string[]; comment: string; end: number } {
  const headerLine = lines[header] ?? '';
  let flow = headerLine.slice(headerLine.indexOf(':') + 1);
  let end = header;
  while (!hasUnquotedClose(flow) && end + 1 < lines.length) {
    end += 1;
    flow += `\n${lines[end] ?? ''}`;
  }
  return { ...parseFlowSequence(flow), end };
}

/**
 * Read the scalars of a flow sequence, quote-aware so a `,` or `]` inside a
 * quoted glob does not split or close it. Returns the trailing comment with
 * its leading space, ready to append to a `packages:` header.
 */
function parseFlowSequence(source: string): { entries: string[]; comment: string } {
  let index = source.indexOf('[') + 1;
  let quote: string | undefined;
  let current = '';
  const entries: string[] = [];
  let closedAt = -1;

  while (index < source.length) {
    const character = source[index] ?? '';
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      current += character;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      index += 1;
      continue;
    }
    if (character === ']') {
      const value = current.trim();
      if (value !== '') entries.push(unquote(value));
      closedAt = index;
      break;
    }
    if (character === ',') {
      const value = current.trim();
      if (value !== '') entries.push(unquote(value));
      current = '';
      index += 1;
      continue;
    }
    current += character;
    index += 1;
  }

  if (closedAt === -1) {
    throw new BuilderError(
      'workspace.bad-type',
      '`packages:` in pnpm-workspace.yaml starts a flow sequence that is never closed',
    );
  }

  const trailing = source.slice(closedAt + 1).trim();
  return { entries, comment: trailing.startsWith('#') ? ` ${trailing}` : '' };
}

/** Whether `source` contains a `]` outside quotes after its opening `[`. */
function hasUnquotedClose(source: string): boolean {
  let quote: string | undefined;
  let opened = false;

  for (const character of source) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '[') opened = true;
    else if (character === ']' && opened) return true;
  }

  return false;
}

/** The globs already listed under a `packages:` header, block or flow. */
function pnpmPackageEntries(text: string): string[] {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const header = findPackagesHeader(lines);
  if (header === -1) return [];

  const inline = headerValue(lines[header] ?? '');
  if (inline.startsWith('[')) return readFlow(lines, header).entries;
  return scanPackages(lines, header).entries;
}

/** Walk the indented sequence after `packages:`, stopping at the next key. */
function scanPackages(
  lines: readonly string[],
  header: number,
): { entries: string[]; last: number; indent: string | undefined } {
  const entries: string[] = [];
  let last = header;
  let indent: string | undefined;
  let index = header + 1;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (trimmed === '') {
      index += 1;
      continue;
    }
    if (!/^\s/.test(line)) break;
    if (trimmed.startsWith('-')) {
      indent ??= line.slice(0, line.length - line.trimStart().length);
      last = index;
      entries.push(entryScalar(trimmed.slice(1)));
    }
    index += 1;
  }

  return { entries, last, indent };
}

/**
 * Add every {@link WORKSPACE_PATTERNS} glob `root` lacks to the workspace file
 * `pm` uses, and return the patterns that were added (empty when the project
 * already lists them all).
 *
 * A pnpm project without `pnpm-workspace.yaml` gets one; npm, yarn and bun
 * merge into `package.json#workspaces`, creating the array when absent and
 * preserving the object form (`{ "packages": [...] }`) yarn accepts. Files are
 * written atomically, and only when something changed.
 */
export async function ensureWorkspacePatterns(
  root: string,
  pm: PackageManager,
): Promise<string[]> {
  if (pm === 'pnpm') return ensurePnpmWorkspace(root);
  return ensureManifestWorkspaces(root);
}

function ensurePnpmWorkspace(root: string): string[] {
  const file = join(root, PNPM_WORKSPACE_FILENAME);
  const text = readFileOrUndefined(file);
  const existing = text === undefined ? [] : pnpmPackageEntries(text);
  const missing = WORKSPACE_PATTERNS.filter((pattern) => !existing.includes(pattern));
  if (missing.length === 0) return [];

  const updated =
    text === undefined
      ? `${manifestBlock(WORKSPACE_PATTERNS, DEFAULT_INDENT).join('\n')}\n`
      : addPatternsToPnpmWorkspace(text, WORKSPACE_PATTERNS);
  writeAtomically(file, updated);
  return [...missing];
}

function ensureManifestWorkspaces(root: string): string[] {
  const file = join(root, 'package.json');
  const text = readFileOrUndefined(file);
  if (text === undefined) {
    throw new BuilderError(
      'workspace.read',
      `cannot read \`${file}\`: the project has no package.json to add workspaces to`,
    );
  }

  const manifest = parseManifest(text, file);
  const workspaces = workspacesOf(manifest, file);
  const missing = WORKSPACE_PATTERNS.filter((pattern) => !workspaces.entries.includes(pattern));
  if (missing.length === 0) return [];

  workspaces.assign([...workspaces.entries, ...missing]);

  writeAtomically(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return [...missing];
}

/** Where a manifest's workspace globs live, plus how to write them back. */
interface WorkspaceList {
  entries: string[];
  assign: (entries: string[]) => void;
}

/**
 * The `workspaces` field: a string array for npm and bun, or — for yarn — an
 * object whose `packages` array is the same list. A field of any other shape
 * is refused instead of replaced, because it may be hand-edited state this
 * version does not understand.
 */
function workspacesOf(manifest: Record<string, unknown>, file: string): WorkspaceList {
  const value = manifest.workspaces;

  if (value === undefined) {
    return {
      entries: [],
      assign: (entries) => {
        manifest.workspaces = entries;
      },
    };
  }
  if (Array.isArray(value)) {
    const entries = stringList(value, file);
    return {
      entries,
      assign: (next) => {
        manifest.workspaces = next;
      },
    };
  }
  if (typeof value === 'object' && value !== null) {
    const table = value as Record<string, unknown>;
    const packages = table['packages'];
    return {
      entries: packages === undefined ? [] : stringList(packages, file),
      assign: (next) => {
        table['packages'] = next;
      },
    };
  }
  throw new BuilderError(
    'workspace.bad-type',
    `\`workspaces\` in \`${file}\` must be an array of globs or an object with a \`packages\` array`,
  );
}

function stringList(value: unknown, file: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new BuilderError(
      'workspace.bad-type',
      `\`workspaces\` in \`${file}\` must contain strings only`,
    );
  }
  return [...(value as string[])];
}

function parseManifest(text: string, file: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BuilderError(
      'workspace.parse',
      `invalid JSON in \`${file}\`: ${errorMessage(error)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new BuilderError('workspace.parse', `\`${file}\` must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function readFileOrUndefined(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw new BuilderError('workspace.read', `cannot read \`${file}\`: ${errorMessage(error)}`);
  }
}

/** The `packages:` block, one indented entry per pattern. */
function manifestBlock(patterns: readonly string[], indent: string): string[] {
  return ['packages:', ...unique(patterns).map((pattern) => `${indent}- "${pattern}"`)];
}

/** `- "addons/*"` → `addons/*`; unquoted or single-quoted entries too. */
function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'") && last === first) return value.slice(1, -1);
  }
  return value;
}

/**
 * The scalar of one block entry, without a trailing `# …` comment.
 *
 * YAML starts a comment at ` #`, so `- "addons/*" # core workspace` lists
 * `addons/*`; keeping the comment in the value would make the pattern look
 * absent and append it a second time. Only the comparison uses this — the
 * original line, comment included, is never rewritten.
 */
function entryScalar(raw: string): string {
  const value = raw.trim();
  const comment = value.indexOf(' #');
  return unquote(comment === -1 ? value : value.slice(0, comment).trim());
}

function unique(patterns: readonly string[]): string[] {
  return [...new Set(patterns)];
}

function writeAtomically(file: string, text: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new BuilderError('workspace.write', `cannot write \`${file}\`: ${errorMessage(error)}`);
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
