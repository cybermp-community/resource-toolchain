/**
 * Template rendering — turn a template tree into text, then optionally write
 * that text to a project directory.
 *
 * A template is a directory of plain text files inside this package
 * (`templates/<name>/**`). {@link renderTree} reads every regular file and
 * replaces each `__PLACEHOLDER__` token with the caller's value;
 * {@link renderTemplate} writes the result under `destDir` at the same relative
 * path. Two naming rules keep the tree portable:
 *
 * - a file or directory whose name starts with `_` is rendered with a leading
 *   dot (`_gitignore` → `.gitignore`), because `npm pack` rewrites a real
 *   `.gitignore` in a tarball and the template must ship exactly what it
 *   renders;
 * - entries are visited in sorted order, so a render that fails half-way leaves
 *   the same partial tree on every platform, and the map iterates in that order.
 *
 * Only regular files and directories are supported. A symlink would let a
 * template read outside the package, so it is refused instead of followed.
 *
 * Errors: `init.template-missing` for an unreadable source directory,
 * `init.template-invalid` for an unexpected entry or a token no value fills,
 * and `init.write` when the destination cannot be written.
 */
import type { Dirent } from 'node:fs';
import {
  mkdir,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BuilderError } from '../errors.js';

/** Tokens are `__UPPER_SNAKE__`; everything else is template text. */
const PLACEHOLDER = /__[A-Z][A-Z0-9_]*__/g;

/**
 * Render `srcDir` into memory, keyed by rendered relative path.
 *
 * `vars` is keyed by the bare token name (`PROJECT_NAME` for
 * `__PROJECT_NAME__`); a token without a value is an error rather than a
 * literal left in the generated project, because a placeholder that reaches a
 * user is a broken scaffold.
 *
 * Keys use `/` separators and already carry the `_name` → `.name` rule, so a
 * caller can write the map to disk directly. Entries are inserted in sorted
 * traversal order.
 */
export async function renderTree(
  srcDir: string,
  vars: Record<string, string>,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  await collect(srcDir, '', '', vars, files);
  return files;
}

/**
 * Render `srcDir` into `destDir`, replacing `__NAME__` with `vars.NAME`.
 *
 * Files that already exist under `destDir` are overwritten — `init` refuses a
 * non-empty target on its own, and `--force` means "render over it".
 */
export async function renderTemplate(
  srcDir: string,
  destDir: string,
  vars: Record<string, string>,
): Promise<void> {
  await mkdir(destDir, { recursive: true }).catch((error: unknown) => {
    throw writeError(destDir, error);
  });

  const files = await renderTree(srcDir, vars);

  for (const [relative, text] of files) {
    const to = join(destDir, relative);
    await mkdir(dirname(to), { recursive: true }).catch((error: unknown) => {
      throw writeError(to, error);
    });
    await writeFile(to, text).catch((error: unknown) => {
      throw writeError(to, error);
    });
  }
}

/**
 * Render one directory, then recurse into it.
 *
 * `path` is the source-relative name used in errors; `out` is the rendered
 * destination-relative name used as the map key.
 */
async function collect(
  srcDir: string,
  path: string,
  out: string,
  vars: Record<string, string>,
  files: Map<string, string>,
): Promise<void> {
  for (const entry of await entries(srcDir, path)) {
    const childPath = path === '' ? entry.name : `${path}/${entry.name}`;
    const childOut = out === '' ? renderedName(entry.name) : `${out}/${renderedName(entry.name)}`;

    if (entry.isSymbolicLink()) {
      throw new BuilderError(
        'init.template-invalid',
        `template entry \`${childPath}\` is a symbolic link; templates ship real files only`,
      );
    }

    if (entry.isDirectory()) {
      await collect(join(srcDir, entry.name), childPath, childOut, vars, files);
      continue;
    }

    if (!entry.isFile()) {
      throw new BuilderError(
        'init.template-invalid',
        `template entry \`${childPath}\` is not a regular file`,
      );
    }

    let text: string;
    try {
      text = await readFile(join(srcDir, entry.name), 'utf8');
    } catch (error) {
      throw new BuilderError(
        'init.template-missing',
        `cannot read template file \`${childPath}\`: ${errorMessage(error)}`,
      );
    }

    files.set(childOut, substitute(text, vars, childPath));
  }
}

/** `srcDir`'s entries, sorted by name; a missing directory is `init.template-missing`. */
async function entries(srcDir: string, relative: string): Promise<Dirent[]> {
  try {
    const found = await readdir(srcDir, { withFileTypes: true });
    return found.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  } catch (error) {
    throw new BuilderError(
      'init.template-missing',
      `cannot read template directory \`${relative === '' ? srcDir : relative}\`: ${errorMessage(error)}`,
    );
  }
}

/** `_gitignore` → `.gitignore`; every other name is kept as written. */
function renderedName(name: string): string {
  return name.startsWith('_') ? `.${name.slice(1)}` : name;
}

/** Replace every provided token; a token left behind fails the render. */
function substitute(text: string, vars: Record<string, string>, path: string): string {
  let rendered = text;
  for (const [name, value] of Object.entries(vars)) {
    rendered = rendered.split(`__${name}__`).join(value);
  }

  const missing = [...new Set(rendered.match(PLACEHOLDER) ?? [])];
  if (missing.length > 0) {
    throw new BuilderError(
      'init.template-invalid',
      `template file \`${path}\` has no value for ${missing.join(', ')}`,
    );
  }
  return rendered;
}

function writeError(path: string, error: unknown): BuilderError {
  return new BuilderError('init.write', `cannot write \`${path}\`: ${errorMessage(error)}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
