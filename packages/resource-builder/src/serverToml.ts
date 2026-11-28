/**
 * `server.toml` — the resource list editor (spec §9.5).
 *
 * `server.toml` is hand-edited and decides what the server loads, so the
 * builder never re-serializes it: it locates the top-level `resources` array in
 * the text, remembers its exact character span and replaces only that span with
 * a freshly formatted multiline array. Comments, other keys, tables and line
 * endings outside the span survive byte-for-byte. A missing key is inserted
 * before the first table, where it stays top-level.
 *
 * The array is located with a small TOML-aware scanner (strings and comments
 * are skipped, so a `]` inside a quoted name or a comment does not end it) and
 * validated by parsing only the span with `smol-toml`; the rest of the file is
 * never parsed, so an unrelated table the builder does not understand cannot
 * block the edit.
 */
import { parse } from 'smol-toml';
import { BuilderError } from './errors.js';

/** A parsed `resources` list together with the span of its array in the text. */
export interface ResourceList {
  /** Resource names, in load order. */
  names: string[];
  /** Offset of the opening `[` of the array. */
  start: number;
  /** Offset just past the closing `]` of the array. */
  end: number;
}

interface Span {
  start: number;
  end: number;
}

interface TopLevelScan {
  /** The `resources` array, when the key is present before the first table. */
  array?: Span;
  /** Offset of the line that opens the first `[table]`, when there is one. */
  firstTable?: number;
}

const KEY = 'resources';

/**
 * Read the top-level `resources` array of `server.toml`.
 *
 * Throws `serverToml.missing-resources` when the key is absent (or only
 * appears after the first table, where TOML would not read it as top-level),
 * `serverToml.invalid` when it is not an array of strings, and
 * `serverToml.parse` when the array itself is not valid TOML.
 */
export function readResourceList(text: string): ResourceList {
  const { array } = scanTopLevel(text);
  if (array === undefined) {
    throw new BuilderError(
      'serverToml.missing-resources',
      `missing top-level \`${KEY}\` key in server.toml`,
    );
  }

  return { names: parseNames(text, array), start: array.start, end: array.end };
}

/**
 * Replace the top-level `resources` array with `names`.
 *
 * Only the array span changes; everything else in the file is returned
 * untouched. With no key, the list is inserted before the first table (or
 * appended when the file has none), using the file's own line ending.
 */
export function writeResourceList(text: string, names: string[]): string {
  const { array, firstTable } = scanTopLevel(text);
  const eol = lineEnding(text);

  if (array === undefined) {
    const block = `${KEY} = ${formatArray(names, eol, '')}${eol}`;
    if (firstTable === undefined) return appendBlock(text, block, eol);

    const at = insertionOffset(text, firstTable);
    return `${text.slice(0, at)}${block}${eol}${text.slice(at)}`;
  }

  // Validate the value being replaced, so a hand-broken array is reported with
  // the same error it would raise when read instead of being silently dropped.
  parseNames(text, array);

  const indent = lineIndent(text, array.start);
  return text.slice(0, array.start) + formatArray(names, eol, indent) + text.slice(array.end);
}

/**
 * Walk the top level of the document once, stopping at the first table header.
 *
 * The scanner understands comments and all four TOML string forms, so
 * `resources =` inside a comment or a multiline string is not mistaken for the
 * key. Both key spellings are accepted — `resources` and a quoted
 * `"resources"`/`'resources'` — because TOML treats them as the same key; the
 * key text is never rewritten, only the array span is. Brace depth ignores keys
 * inside a multiline inline table (`x = { ... }`), and the scan stops at the
 * first `[table]`, where TOML stops reading top-level keys.
 */
function scanTopLevel(text: string): TopLevelScan {
  let lineStart = 0;
  let atLineStart = true;
  let braceDepth = 0;

  for (let i = 0; i < text.length; ) {
    const ch = text.charAt(i);

    if (ch === '\n') {
      i += 1;
      lineStart = i;
      atLineStart = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      const newline = text.indexOf('\n', i);
      if (newline < 0) break;
      i = newline;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      atLineStart = false;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      i += 1;
      atLineStart = false;
      continue;
    }
    if (braceDepth === 0 && atLineStart && ch === '[') return { firstTable: lineStart };
    if (ch === '"' || ch === "'") {
      // A quoted key is only a key at the start of a top-level line; anywhere
      // else the string is part of a value and is skipped whole.
      if (braceDepth === 0 && atLineStart) {
        const quoted = readQuotedKey(text, i);
        if (quoted !== undefined && quoted.key === KEY) {
          const equals = skipBlanks(text, quoted.end);
          if (text.charAt(equals) === '=') return { array: readArrayValue(text, equals) };
        }
      }
      i = skipString(text, i);
      atLineStart = false;
      continue;
    }
    if (braceDepth === 0 && atLineStart && isBareKeyChar(ch)) {
      let keyEnd = i;
      while (keyEnd < text.length && isBareKeyChar(text.charAt(keyEnd))) keyEnd += 1;

      const equals = skipBlanks(text, keyEnd);
      if (text.slice(i, keyEnd) === KEY && text.charAt(equals) === '=') {
        return { array: readArrayValue(text, equals) };
      }

      i = keyEnd;
      atLineStart = false;
      continue;
    }

    atLineStart = false;
    i += 1;
  }

  return {};
}

function isBareKeyChar(ch: string): boolean {
  return /[A-Za-z0-9_-]/.test(ch);
}

/**
 * Read a single-line quoted key at `start`, if there is one.
 *
 * Returns the raw inner text (no unescaping) and the offset just past the
 * closing quote; `undefined` for a multiline string, an unterminated quote or a
 * quoted value. A quoted key is only meaningful at the start of a top-level
 * line, which is where the scanner calls this.
 */
function readQuotedKey(text: string, start: number): { key: string; end: number } | undefined {
  const quote = text.charAt(start);
  if (text.startsWith(quote.repeat(3), start)) return undefined;

  let key = '';
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '\n') return undefined;
    if (ch === '\\' && quote === '"') {
      key += ch + text.charAt(i + 1);
      i += 1;
      continue;
    }
    if (ch === quote) return { key, end: i + 1 };
    key += ch;
  }

  return undefined;
}

function skipBlanks(text: string, start: number): number {
  let i = start;
  while (text.charAt(i) === ' ' || text.charAt(i) === '\t') i += 1;
  return i;
}

/** Span of the array that follows the `=` at `equals`; not an array is invalid. */
function readArrayValue(text: string, equals: number): Span {
  const start = skipTrivia(text, equals + 1);
  if (text.charAt(start) !== '[') {
    throw new BuilderError(
      'serverToml.invalid',
      `\`${KEY}\` must be an array of strings in server.toml`,
    );
  }

  return { start, end: findArrayEnd(text, start) };
}

/**
 * Offset just past the `]` that closes the array opened at `start`.
 *
 * Bracket depth is tracked outside strings and comments, so names such as
 * `"a]b"` and comments such as `# see [docs]` cannot terminate the array early.
 */
function findArrayEnd(text: string, start: number): number {
  let depth = 0;

  for (let i = start; i < text.length; ) {
    const ch = text.charAt(i);

    if (ch === '"' || ch === "'") {
      i = skipString(text, i);
      continue;
    }
    if (ch === '#') {
      const newline = text.indexOf('\n', i);
      if (newline < 0) break;
      i = newline;
      continue;
    }
    if (ch === '[') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    i += 1;
  }

  throw new BuilderError(
    'serverToml.parse',
    `unterminated \`${KEY}\` array in server.toml`,
  );
}

/** Offset just past the string that opens at `start`; handles `"""`/`'''`. */
function skipString(text: string, start: number): number {
  const quote = text.charAt(start);
  const triple = text.startsWith(quote.repeat(3), start);
  const delimiter = triple ? quote.repeat(3) : quote;

  for (let i = start + delimiter.length; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '\\' && quote === '"') {
      i += 1;
      continue;
    }
    if (text.startsWith(delimiter, i)) return i + delimiter.length;
    // An unterminated single-line string ends at the newline; the caller keeps
    // scanning from there and the TOML parse reports the real error.
    if (!triple && ch === '\n') return i;
  }

  return text.length;
}

/** Skip whitespace and comments between a key's `=` and its value. */
function skipTrivia(text: string, start: number): number {
  let i = start;

  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      const newline = text.indexOf('\n', i);
      if (newline < 0) return text.length;
      i = newline;
      continue;
    }
    break;
  }

  return i;
}

/** Parse and validate the array slice in a synthetic single-key document. */
function parseNames(text: string, span: Span): string[] {
  const source = `${KEY} = ${text.slice(span.start, span.end)}`;

  let value: unknown;
  try {
    value = (parse(source) as Record<string, unknown>)[KEY];
  } catch (error) {
    throw new BuilderError(
      'serverToml.parse',
      `invalid \`${KEY}\` array in server.toml: ${errorMessage(error)}`,
    );
  }

  if (!Array.isArray(value)) {
    throw new BuilderError(
      'serverToml.invalid',
      `\`${KEY}\` must be an array of strings in server.toml`,
    );
  }

  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new BuilderError(
        'serverToml.invalid',
        `\`${KEY}[${index}]\` must be a string, got ${describe(entry)}`,
      );
    }
    return entry;
  });
}

/** The file's line ending; CRLF wins when the file uses it anywhere. */
function lineEnding(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function formatArray(names: readonly string[], eol: string, indent: string): string {
  if (names.length === 0) return '[]';

  const itemIndent = `${indent}  `;
  const items = names.map((name) => `${itemIndent}${quote(name)},`);
  return `[${eol}${items.join(eol)}${eol}${indent}]`;
}

/** Space between the start of the key's line and the array. */
function lineIndent(text: string, offset: number): string {
  const line = text.slice(lineStartOf(text, offset), offset);
  const match = /^[ \t]*/.exec(line);
  return match === null ? '' : match[0];
}

function lineStartOf(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

/**
 * Where a missing key is inserted: the first table's line, moved up over the
 * comment lines directly above it so a comment stays attached to its table.
 */
function insertionOffset(text: string, tableStart: number): number {
  let offset = lineStartOf(text, tableStart);

  while (offset > 0) {
    const previous = lineStartOf(text, offset - 1);
    const line = text.slice(previous, offset).replace(/\r?\n$/, '');
    if (!line.trimStart().startsWith('#')) break;
    offset = previous;
  }

  return offset;
}

/** Append the block, keeping one blank line between it and the existing text. */
function appendBlock(text: string, block: string, eol: string): string {
  if (text === '') return block;
  if (text.endsWith(eol + eol)) return text + block;
  if (text.endsWith('\n') || text.endsWith('\r')) return text + eol + block;
  return text + eol + eol + block;
}

const ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  '"': '\\"',
  '\b': '\\b',
  '\t': '\\t',
  '\n': '\\n',
  '\f': '\\f',
  '\r': '\\r',
};

/** Quote a name as a TOML basic string. */
function quote(value: string): string {
  let out = '"';

  for (const ch of value) {
    const escaped = ESCAPES[ch];
    if (escaped !== undefined) {
      out += escaped;
      continue;
    }

    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, '0')}` : ch;
  }

  return `${out}"`;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return `a string (${JSON.stringify(value)})`;
  return `a ${typeof value}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
