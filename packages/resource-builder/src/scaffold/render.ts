/**
 * `renderTemplate` — copy a template tree into a project directory, filling in
 * its placeholders.
 *
 * A template is a directory of plain text files inside this package
 * (`templates/<name>/**`). Every regular file is read, each `__PLACEHOLDER__`
 * token is replaced with the caller's value and the result is written under
 * `destDir` at the same relative path. Two naming rules keep the tree portable:
 *
 * - a file or directory whose name starts with `_` is written with a leading
 *   dot (`_gitignore` → `.gitignore`), because `npm pack` rewrites a real
 *   `.gitignore` in a tarball and the template must ship exactly what it
 *   renders;
 * - entries are visited in sorted order, so a render that fails half-way leaves
 *   the same partial tree on every platform.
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
 * Render `srcDir` into `destDir`, replacing `__NAME__` with `vars.NAME`.
 *
 * `vars` is keyed by the bare token name (`PROJECT_NAME` for
 * `__PROJECT_NAME__`); a token without a value is an error rather than a
 * literal left in the generated project, because a placeholder that reaches a
 * user is a broken scaffold.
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

  await walk(srcDir, destDir, '', vars);
}

/** Render one directory, then recurse into it. `relative` is the report path. */
async function walk(
  srcDir: string,
  destDir: string,
  relative: string,
  vars: Record<string, string>,
): Promise<void> {
  for (const entry of await entries(srcDir, relative)) {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
    const from = join(srcDir, entry.name);
    const to = join(destDir, renderedName(entry.name));

    if (entry.isSymbolicLink()) {
      throw new BuilderError(
        'init.template-invalid',
        `template entry \`${path}\` is a symbolic link; templates ship real files only`,
      );
    }

    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true }).catch((error: unknown) => {
        throw writeError(to, error);
      });
      await walk(from, to, path, vars);
      continue;
    }

    if (!entry.isFile()) {
      throw new BuilderError(
        'init.template-invalid',
        `template entry \`${path}\` is not a regular file`,
      );
    }

    let text: string;
    try {
      text = await readFile(from, 'utf8');
    } catch (error) {
      throw new BuilderError(
        'init.template-missing',
        `cannot read template file \`${path}\`: ${errorMessage(error)}`,
      );
    }

    const rendered = substitute(text, vars, path);
    await mkdir(dirname(to), { recursive: true }).catch((error: unknown) => {
      throw writeError(to, error);
    });
    await writeFile(to, rendered).catch((error: unknown) => {
      throw writeError(to, error);
    });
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
