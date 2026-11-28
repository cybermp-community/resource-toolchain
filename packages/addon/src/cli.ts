#!/usr/bin/env node
/**
 * `cybermp-addon` — the author-facing CLI.
 *
 * Two commands, both thin wrappers around the library:
 *
 * - `check [dir]` runs {@link validateAddon} on `dir` (default: the current
 *   directory), prints one line per issue and a summary, and fails the process
 *   when any issue is an error. It is what `prepublishOnly` runs, and it is
 *   deliberately not fail-fast: one run lists everything that is wrong.
 * - `schema` prints the absolute path of the `resource.toml` JSON Schema,
 *   writing it first if the shipped copy is missing.
 *
 * Output contract, because CI and `prepublishOnly` read it:
 *
 * - every issue goes to stderr as `<level> <code> <path>: <message>`, with `.`
 *   for issues about the package as a whole;
 * - the one-line summary goes to stdout, so stderr stays pure diagnostics;
 * - exit 0 clean (warnings allowed), 1 validation errors, 2 usage errors.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Issue } from './paths.js';
import { ensureResourceSchema } from './schema.js';
import { validateAddon, type ValidationResult } from './validate.js';

/** No errors; warnings are reported but never fail a check. */
const EXIT_OK = 0;
/** Validation errors: the addon must not ship in this state. */
const EXIT_INVALID = 1;
/** Bad invocation: unknown command, unknown option, surplus argument. */
const EXIT_USAGE = 2;

/** `path` of an issue that is about the addon package as a whole. */
const ADDON_ROOT = '.';

const USAGE = `cybermp-addon: validate a CyberMP addon before you publish it

Usage:
  cybermp-addon check [dir] [--pack]
  cybermp-addon schema

Commands:
  check [dir]  Validate the addon in <dir> (default: the current directory).
  schema       Print the absolute path of the resource.toml JSON Schema,
               writing the file if it is missing.

Options:
  --pack       Also compare resource.toml with the files \`npm pack\` would ship.
  -h, --help   Show this help.

Exit codes:
  0  no validation errors (warnings do not fail a check)
  1  validation errors
  2  usage error

Every issue is printed on stderr, one per line, as:
  <level> <code> <path>: <message>
where <path> is relative to the addon root, or \`.\` for issues about the
package as a whole. The summary is printed on stdout.
`;

/** Parsed flags; `parseArgs` guarantees the shape because both are booleans. */
interface Flags {
  help?: boolean;
  pack?: boolean;
}

async function main(): Promise<void> {
  const options = readOptions(process.argv.slice(2));
  if (options === undefined) return;

  const { flags, positionals } = options;
  if (flags.help === true) {
    process.stdout.write(USAGE);
    return;
  }

  const [command, ...args] = positionals;
  switch (command) {
    case 'check':
      await runCheck(args, flags.pack === true);
      return;
    case 'schema':
      if (args.length > 0) {
        usageError('`schema` takes no arguments');
        return;
      }
      await runSchema();
      return;
    case undefined:
      usageError('a command is required');
      return;
    default:
      usageError(`unknown command \`${command}\``);
  }
}

/** `check` — validate one addon directory and report every issue. */
async function runCheck(args: string[], pack: boolean): Promise<void> {
  const [dir, ...surplus] = args;
  if (surplus.length > 0) {
    usageError('`check` takes at most one directory');
    return;
  }

  const target = dir ?? process.cwd();
  const result = await validateAddon(resolve(target), { pack });

  for (const issue of result.issues) {
    process.stderr.write(`${formatIssue(issue)}\n`);
  }
  process.stdout.write(`${summary(target, result)}\n`);
  process.exitCode = result.ok ? EXIT_OK : EXIT_INVALID;
}

/** `schema` — hand out a path to the JSON Schema, creating the file if needed. */
async function runSchema(): Promise<void> {
  process.stdout.write(`${await ensureResourceSchema()}\n`);
}

/** The one-line wire format of an issue; `.` stands for the addon root. */
function formatIssue(issue: Issue): string {
  return `${issue.level} ${issue.code} ${issue.path ?? ADDON_ROOT}: ${issue.message}`;
}

/** The one-line stdout summary: where we looked, how much was found. */
function summary(target: string, result: ValidationResult): string {
  const errors = result.issues.filter((issue) => issue.level === 'error').length;
  const warnings = result.issues.length - errors;
  return `checked ${target}: ${plural(errors, 'error')}, ${plural(warnings, 'warning')}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * `parseArgs` in strict mode: an unknown option or a missing value is a usage
 * error, not a crash. `undefined` means the error was already reported.
 */
function readOptions(argv: string[]): { flags: Flags; positionals: string[] } | undefined {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        pack: { type: 'boolean' },
      },
    });
    return { flags: values, positionals };
  } catch (error) {
    usageError(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/** Report a bad invocation on stderr, with the usage block, and set exit 2. */
function usageError(message: string): void {
  process.stderr.write(`cybermp-addon: ${message}\n\n${USAGE}`);
  process.exitCode = EXIT_USAGE;
}

try {
  await main();
} catch (error) {
  // A bug or an unreadable environment, not a verdict on the addon: say so and
  // fail, never exit 0 on an internal error.
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`cybermp-addon: ${detail}\n`);
  process.exitCode = EXIT_INVALID;
}
