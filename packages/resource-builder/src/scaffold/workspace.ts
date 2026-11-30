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
 * object with one, `workspace.unsupported` when the pnpm `packages:` sequence
 * holds an entry shape the editor cannot extend safely, and `workspace.write`
 * when the atomic replace fails.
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

/**
 * A workspace-file edit computed but not yet written.
 *
 * `create addon` plans the edit before it writes the addon tree, so a
 * `pnpm-workspace.yaml` this version cannot extend is refused while the
 * project is still untouched; {@link applyWorkspaceUpdate} writes the planned
 * text after the tree exists.
 */
export interface WorkspaceUpdate {
  /** Absolute path of the file to replace. */
  readonly file: string;
  /** Complete new contents of the file. */
  readonly text: string;
  /** Patterns the edit adds, in append order. */
  readonly added: string[];
}

/** Indentation used for a new `packages:` sequence with no entries to copy. */
const DEFAULT_INDENT = '  ';

/**
 * Append the patterns `text` lacks to the `packages:` sequence of a
 * `pnpm-workspace.yaml`.
 *
 * The sequence ends at the next top-level key or EOF, and the new entries are
 * inserted right after its last entry, keeping any comments and blank lines
 * that follow. Both an indented and an indentless block sequence (`- "x"` at
 * column 0) are extended in the style their first entry uses. A flow sequence
 * (`packages: ["addons/*"]`) is parsed and kept —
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
  const added = missing.map((pattern) => `${entryIndent}- ${JSON.stringify(pattern)}`);
  lines.splice(lastEntry + 1, 0, ...added);
  return lines.join(eol);
}

/** The `packages:` header of a line: the key, any spacing before the colon, the colon. */
const PACKAGES_HEADER = /^(?:packages|"packages"|'packages')[ \t]*:/;
const SIMPLE_TOP_LEVEL_KEY = /^[\w.-]+[ \t]*:(?:[ \t]|$)/;

/** The one match both the header lookup and its value slice come from. */
function packagesHeaderMatch(line: string): RegExpExecArray | null {
  return PACKAGES_HEADER.exec(line);
}

/** Index of the `packages:` header line, or `-1`. */
function findPackagesHeader(lines: readonly string[]): number {
  let header = -1;
  let hasKey = false;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (packagesHeaderMatch(line) !== null) {
      if (header !== -1) throw unsupportedWorkspaceLine(line);
      header = index;
      hasKey = true;
    } else if (SIMPLE_TOP_LEVEL_KEY.test(line)) {
      hasKey = true;
    } else if (!hasKey || !/^(?:[ \t]|-(?:[ \t]|$)|[\]}](?:[ \t]|$))/.test(line)) {
      // An explicitly marked document, a complex key, or an entirely indented
      // mapping is outside this editor's subset. Do not prepend a new document
      // or accidentally add a duplicate key.
      throw unsupportedWorkspaceLine(line);
    }
  }
  return header;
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
    (pattern) => `${DEFAULT_INDENT}- ${JSON.stringify(pattern)}`,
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
      if (character === '\n' || (quote === '"' && character === '\\')) {
        throw unsupportedWorkspaceLine(source);
      }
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
    if (character === '#') throw unsupportedWorkspaceLine(source);
    if (character === ']') {
      const value = current.trim();
      if (value !== '') entries.push(scalarEntry(value));
      closedAt = index;
      break;
    }
    if (character === ',') {
      const value = current.trim();
      if (value !== '') entries.push(scalarEntry(value));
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
  if (trailing !== '' && !trailing.startsWith('#')) throw unsupportedWorkspaceLine(trailing);
  return { entries, comment: trailing === '' ? '' : ` ${trailing}` };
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

/** Walk the sequence after `packages:`, stopping at the next key. */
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
    if (trimmed.startsWith('#')) {
      index += 1;
      continue;
    }
    const leading = indentationOf(line);

    if (indent === undefined) {
      // pnpm accepts an indentless sequence (`packages:` then `- "addons/*"`
      // at column 0) as well as an indented one. The first entry fixes the
      // style every appended entry has to copy; treating an unindented `-` as
      // "not part of the sequence" used to insert indented entries above it
      // and leave a file pnpm refuses to parse.
      if (/^-(?:\s|$)/.test(trimmed)) {
        indent = leading;
        last = index;
        entries.push(blockEntry(trimmed));
        index += 1;
        continue;
      }
      if (leading !== '') throw unsupportedWorkspaceLine(line);
      break;
    }

    if (leading.length < indent.length) {
      // A `-` at another depth means the sequence nesting changed; the
      // scalar-only editor cannot follow that safely.
      if (trimmed.startsWith('-')) throw unsupportedEntry(trimmed);
      break;
    }
    if (leading.length > indent.length) {
      // A deeper line after an entry is a multi-line scalar or nested
      // structure, neither of which this editor can extend.
      throw unsupportedEntry(trimmed);
    }
    if (!/^-(?:\s|$)/.test(trimmed)) {
      if (leading !== '') throw unsupportedWorkspaceLine(line);
      break;
    }
    last = index;
    entries.push(blockEntry(trimmed));
    index += 1;
  }

  return { entries, last, indent };
}

/** The leading whitespace of `line`, refusing YAML's forbidden tab indent. */
function indentationOf(line: string): string {
  const leading = line.slice(0, line.length - line.trimStart().length);
  if (leading.includes('\t')) {
    throw new BuilderError(
      'workspace.unsupported',
      '`packages:` in pnpm-workspace.yaml is tab-indented; only space indentation can be extended',
    );
  }
  return leading;
}

/** The scalar of one `- …` entry, validated before anything is appended. */
function blockEntry(trimmed: string): string {
  return scalarEntry(entryWithoutComment(trimmed.slice(1)));
}

/**
 * Refuse a sequence item that is not a plain scalar.
 *
 * A mapping (`key: value`), nested sequence (`[a]`), flow mapping (`{a: b}`),
 * block scalar (`|`, `>`) or anchored/aliased/tagged item is not a glob this
 * editor can compare or rewrite as one quoted block entry; appending next to it
 * would either mis-parse the file or silently drop the project's membership.
 * The check is quote-aware: `"*"` is a glob, `*alias` is not.
 */
function scalarEntry(value: string): string {
  const trimmed = value.trim();
  const quoted = /^["']/.test(trimmed);
  if (quoted && !/^(?:"[^"\n]*"|'(?:[^'\n]|'')*')$/.test(trimmed)) {
    throw unsupportedEntry(trimmed);
  }
  const collection = !quoted && /^[|>&*!?{\[]/.test(trimmed);
  const mapping = !quoted && /:(?:\s|$)/.test(trimmed);
  if (trimmed === '' || trimmed.includes('\n') || collection || mapping) {
    throw unsupportedEntry(trimmed);
  }
  return trimmed.startsWith("'") ? unquote(trimmed).replace(/''/g, "'") : unquote(trimmed);
}

function unsupportedWorkspaceLine(line: string): BuilderError {
  return new BuilderError(
    'workspace.unsupported',
    `cannot safely extend pnpm-workspace.yaml near ${JSON.stringify(line)}; refusing to rewrite the file`,
  );
}

function unsupportedEntry(value: string): BuilderError {
  return new BuilderError(
    'workspace.unsupported',
    `\`packages:\` in pnpm-workspace.yaml has the sequence entry ${JSON.stringify(value)}, ` +
      'which is not a plain glob; refusing to rewrite the file',
  );
}

/**
 * Compute the workspace-file edit `pm` needs for `root`, without writing it.
 *
 * Returns `undefined` when the project already lists every
 * {@link WORKSPACE_PATTERNS} glob. Throws before touching the file — and so
 * before a caller's addon tree is written — when the file exists but cannot be
 * extended (`workspace.read`, `workspace.bad-type`, `workspace.unsupported`).
 *
 * `create addon` plans the edit first, writes the addon tree, then calls
 * {@link applyWorkspaceUpdate}; {@link ensureWorkspacePatterns} does both.
 */
export function planWorkspacePatterns(
  root: string,
  pm: PackageManager,
): WorkspaceUpdate | undefined {
  return pm === 'pnpm' ? planPnpmWorkspace(root) : planManifestWorkspaces(root);
}

/** Write a planned edit and return the patterns it added. */
export function applyWorkspaceUpdate(update: WorkspaceUpdate): string[] {
  writeAtomically(update.file, update.text);
  return [...update.added];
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
  const update = planWorkspacePatterns(root, pm);
  return update === undefined ? [] : applyWorkspaceUpdate(update);
}

function planPnpmWorkspace(root: string): WorkspaceUpdate | undefined {
  const file = join(root, PNPM_WORKSPACE_FILENAME);
  const text = readFileOrUndefined(file);
  const existing = text === undefined ? [] : pnpmPackageEntries(text);
  const missing = WORKSPACE_PATTERNS.filter((pattern) => !existing.includes(pattern));
  if (missing.length === 0) return undefined;

  const updated =
    text === undefined
      ? `${manifestBlock(WORKSPACE_PATTERNS, DEFAULT_INDENT).join('\n')}\n`
      : addPatternsToPnpmWorkspace(text, WORKSPACE_PATTERNS);
  return { file, text: updated, added: [...missing] };
}

function planManifestWorkspaces(root: string): WorkspaceUpdate | undefined {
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
  if (missing.length === 0) return undefined;

  workspaces.assign([...workspaces.entries, ...missing]);

  return {
    file,
    text: `${JSON.stringify(manifest, null, 2)}\n`,
    added: [...missing],
  };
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
 * One block entry's value without a trailing `# …` comment.
 *
 * YAML starts a comment at ` #`, so `- "addons/*" # core workspace` lists
 * `addons/*`; keeping the comment in the value would make the pattern look
 * absent and append it a second time. Only the comparison uses this — the
 * original line, comment included, is never rewritten.
 */
function entryWithoutComment(raw: string): string {
  const value = raw.trim();
  const quoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?=[ \t]*(?:#|$))/.exec(value);
  if (quoted !== null) return quoted[0];
  return value.replace(/[ \t]+#.*$/, '').trim();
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
