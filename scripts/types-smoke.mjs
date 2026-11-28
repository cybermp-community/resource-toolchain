#!/usr/bin/env node
/**
 * Type-package smoke gate (spec §11.1).
 *
 * `templates/types.json` carries both published sets of type packages —
 * `community` and `official` — plus a `blocked` table naming community packages
 * the gate proved unusable. This script is what fills that table: for every pin
 * it builds the smallest addon `cybermp create addon` would produce, installs
 * exactly the pinned version and runs `tsc --noEmit` on it. The table must agree
 * with the result:
 *
 * - every pin that is not marked blocked passes;
 * - every pin that is marked blocked fails, so a fixed package gets unblocked
 *   instead of staying quarantined forever;
 * - every realm resolves on the default settings, i.e. a blocked community pin
 *   has an official pin standing in for it.
 *
 * A `blocked` entry is a community package and never an official one: the block
 * is a property of the community release the gate tested, and `--types=official`
 * exists precisely to escape it.
 *
 * It talks to the npm registry on purpose: it is the CI gate, not a unit test.
 * Only `--offline` skips the registry checks. Without that flag an install that
 * cannot reach the registry is a failure (exit 1) whose message carries the
 * registry error, so CI cannot silently skip the gate; locally, pass
 * `--offline` when the registry is known to be unreachable.
 *
 * Usage: `node scripts/types-smoke.mjs [--keep] [--offline] [--realm=<name>]`
 *
 * Exit codes: `0` every pin agreed with the table (or `--offline` skipped it),
 * `1` a pin disagreed or the registry could not be reached, `2` the script
 * could not run (no npm, no TypeScript, a bad table, a bad argument).
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Realms with a type package, and the global each one declares. */
const REALMS = {
  client: { global: 'MpClient' },
  server: { global: 'MpServer' },
  browser: { global: 'MpBrowser' },
};

/** Package scope of each published set. */
const PREFIXES = {
  community: '@cybermp-community/',
  official: '@cybermp/',
};

/** The two sets the table must carry. */
const SETS = ['community', 'official'];

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TYPES_FILE = join(REPO_ROOT, 'packages', 'resource-builder', 'templates', 'types.json');
const IS_WINDOWS = process.platform === 'win32';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(
    'usage: node scripts/types-smoke.mjs [--keep] [--offline] [--realm=<name>]\n',
  );
  process.exit(0);
}
const KEEP = argv.includes('--keep');
const OFFLINE = argv.includes('--offline');
const requested = argv
  .filter((arg) => arg.startsWith('--realm='))
  .map((arg) => arg.slice('--realm='.length));
const unknown = argv.filter(
  (arg) => arg !== '--keep' && arg !== '--offline' && !arg.startsWith('--realm='),
);
if (unknown.length > 0) {
  process.stderr.write(`types-smoke: unknown argument \`${unknown[0]}\`\n`);
  process.exit(2);
}
const realmNames = requested.length === 0 ? Object.keys(REALMS) : requested;
for (const realm of realmNames) {
  if (!Object.hasOwn(REALMS, realm)) {
    process.stderr.write(`types-smoke: unknown realm \`${realm}\`\n`);
    process.exit(2);
  }
}

/** Run a command and capture its output; never throws. */
function run(command, args, options) {
  const result = spawnSync(command, args, {
    ...options,
    encoding: 'utf8',
    shell: IS_WINDOWS,
    timeout: 300_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

/** Stop the gate with a message; `2` means the table or the setup is broken. */
function abort(message) {
  process.stderr.write(`types-smoke: ${message}\n`);
  process.exit(2);
}

/** The table, validated: both sets present, every pin a non-empty string. */
function readTable() {
  let document;
  try {
    document = JSON.parse(readFileSync(TYPES_FILE, 'utf8'));
  } catch (error) {
    abort(`cannot read ${TYPES_FILE}: ${error instanceof Error ? error.message : error}`);
  }

  const table = { blocked: {} };
  for (const set of SETS) {
    const value = document?.[set];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      abort(`${TYPES_FILE} needs a \`${set}\` object of package versions`);
    }
    table[set] = {};
    for (const [key, version] of Object.entries(value)) {
      if (typeof version !== 'string' || version === '') {
        abort(`${TYPES_FILE} has no string version for \`${set}.${key}\``);
      }
      table[set][key] = version;
    }
  }

  const blocked = document?.blocked ?? {};
  if (typeof blocked !== 'object' || blocked === null || Array.isArray(blocked)) {
    abort(`${TYPES_FILE} needs a \`blocked\` object of reasons`);
  }
  for (const [key, reason] of Object.entries(blocked)) {
    if (typeof reason !== 'string' || reason === '') {
      abort(`${TYPES_FILE} has no reason for \`blocked.${key}\``);
    }
    if (table.community[key] === undefined) {
      abort(`\`blocked.${key}\` names no community pin; only community packages can be blocked`);
    }
    table.blocked[key] = reason;
  }
  return table;
}

/** Every pin to test, with the outcome the table claims for it. */
function pins(table) {
  const cases = [];
  for (const set of SETS) {
    for (const realm of realmNames) {
      const suffix = `${realm}-types`;
      const version = table[set][suffix];
      if (version === undefined) {
        abort(`${TYPES_FILE} pins no \`${suffix}\` version in the \`${set}\` set`);
      }
      const blocker = set === 'community' ? table.blocked[suffix] : undefined;
      cases.push({
        set,
        realm,
        suffix,
        package: `${PREFIXES[set]}${suffix}`,
        version,
        blocker,
      });
    }
  }
  return cases;
}

/**
 * Assert the default resolution covers every realm: a realm whose community pin
 * is blocked must have an official pin to fall forward to.
 */
function assertDefaultsCover(table) {
  for (const realm of realmNames) {
    const suffix = `${realm}-types`;
    if (table.blocked[suffix] === undefined) continue;
    if (table.official[suffix] === undefined) {
      abort(
        `\`${suffix}\` is blocked in the community set and has no official pin; ` +
          'the default settings cannot scaffold it',
      );
    }
  }
}

/** The repository's own TypeScript, so the gate compiles with the shipped tsc. */
function typescriptBinary() {
  try {
    const require = createRequire(join(REPO_ROOT, 'packages', 'resource-builder', 'package.json'));
    // `typescript`'s exports map does not expose `bin/tsc`, but it does expose
    // `package.json`, so the binary is located beside it.
    const manifest = require.resolve('typescript/package.json');
    return join(dirname(manifest), 'bin', 'tsc');
  } catch {
    const fallback = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
    return existsSync(fallback) ? fallback : undefined;
  }
}

/** True when a failed install could not reach the registry rather than failing. */
function looksOffline(result) {
  const code = result.error?.code ?? '';
  const haystack = `${code} ${result.error?.message ?? ''} ${result.stderr} ${result.stdout}`;
  return /EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|getaddrinfo|network/i.test(
    haystack,
  );
}

if (OFFLINE) {
  process.stdout.write('types-smoke: --offline; registry checks skipped\n');
  process.exit(0);
}

const table = readTable();
assertDefaultsCover(table);
const cases = pins(table);

const tsc = typescriptBinary();
if (tsc === undefined) {
  process.stderr.write('types-smoke: cannot find the repository TypeScript; run pnpm install\n');
  process.exit(2);
}

const workDir = mkdtempSync(join(tmpdir(), 'cybermp-types-smoke-'));
const failures = [];

try {
  // One install for every pin under test: the two sets do not collide (their
  // package names differ), and each program lives beside the shared
  // node_modules.
  writeFileSync(
    join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'cybermp-types-smoke', private: true, type: 'module' }, null, 2)}\n`,
  );
  const specs = cases.map((entry) => `${entry.package}@${entry.version}`);
  process.stdout.write(`types-smoke: installing ${specs.join(', ')}\n`);
  const install = run(
    IS_WINDOWS ? 'npm.cmd' : 'npm',
    ['install', '--no-package-lock', '--no-audit', '--no-fund', '--ignore-scripts', ...specs],
    { cwd: workDir },
  );
  if (install.status !== 0) {
    // No automatic skip: a gate that exits 0 when it could not check anything
    // is worse than no gate. `--offline` is the one explicit way to skip, and
    // the registry error is always named.
    const hint = looksOffline(install)
      ? '\ntypes-smoke: the registry looks unreachable; pass --offline to skip the pin checks explicitly'
      : '';
    process.stderr.write(
      `types-smoke: npm install failed (${describeFailure(install)}); ` +
        `the registry could not serve the pinned type packages\n` +
        `${diagnostics(install)}${hint}\n`,
    );
    process.exitCode = 1;
  } else {
    for (const entry of cases) {
      checkPin(entry);
    }

    if (failures.length > 0) {
      process.stderr.write(
        `types-smoke: ${failures.join(', ')} disagree with templates/types.json\n`,
      );
      process.exitCode = 1;
    } else {
      process.stdout.write(
        `types-smoke: ${cases.length} pin(s) agree with templates/types.json\n`,
      );
    }
  }
} finally {
  if (KEEP) process.stdout.write(`types-smoke: kept ${workDir}\n`);
  else rmSync(workDir, { recursive: true, force: true });
}

/**
 * Typecheck one pin and compare the result with what the table claims. A
 * blocked pin that passes is as much a failure as a clean pin that does not:
 * both leave the table lying about a published package.
 */
function checkPin(entry) {
  const label = `${entry.set}/${entry.suffix}@${entry.version}`;
  const result = smokePin(entry);

  if (entry.blocker !== undefined && result.ok) {
    failures.push(`${label} (passes; remove \`blocked.${entry.suffix}\`)`);
    process.stderr.write(
      `types-smoke: ${label} passes but is marked blocked; remove it from \`blocked\`\n`,
    );
    return;
  }
  if (entry.blocker === undefined && !result.ok) {
    failures.push(`${label} (does not typecheck)`);
    // A broken declaration tree can print thousands of lines; the first few
    // name the cause and the rest is noise in a CI log.
    process.stderr.write(`types-smoke: ${label} FAILED\n${clip(result.output)}\n`);
    return;
  }
  process.stdout.write(
    entry.blocker === undefined
      ? `types-smoke: ${label} ok\n`
      : `types-smoke: ${label} blocked as recorded (${entry.blocker})\n`,
  );
}

/**
 * Write the minimal addon `cybermp create addon` would produce for one pin and
 * typecheck it. The global declaration mirrors the generated one, so the gate
 * fails for the same reasons a scaffolded addon would.
 */
function smokePin(entry) {
  const dir = join(workDir, `${entry.set}-${entry.realm}`);
  mkdirSync(join(dir, 'src'), { recursive: true });
  const global = REALMS[entry.realm].global;

  writeFileSync(
    join(dir, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ESNext',
          module: 'ESNext',
          moduleResolution: 'bundler',
          lib: ['ESNext', 'DOM'],
          // The compiler options are those of `tsconfig.base.json`, which is
          // what every generated addon inherits: a pin that only passes under
          // looser settings would be accepted by the gate and break the addon.
          strict: true,
          noUncheckedIndexedAccess: true,
          verbatimModuleSyntax: true,
          isolatedModules: true,
          resolveJsonModule: true,
          forceConsistentCasingInFileNames: true,
          // A project does not own the declarations in `node_modules`, and the
          // official packages are pure `.d.ts` whose own internals are not
          // clean. A package that ships `.ts` instead (the community client) is
          // still checked — this flag only covers `.d.ts`, which is exactly why
          // it cannot hide that failure.
          skipLibCheck: true,
          noEmit: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(dir, 'src', 'global.d.ts'),
    [
      `import type { ${global} } from '${entry.package}';`,
      '',
      'declare global {',
      `  const mp: ${global};`,
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(join(dir, 'src', 'index.ts'), 'console.log(typeof mp);\n');

  const result = run(process.execPath, [tsc, '--noEmit', '-p', dir], { cwd: dir });
  return {
    ok: result.status === 0,
    output: `${diagnostics(result)}\n--- ${entry.set}-${entry.realm}/tsconfig.json ---\n${readFileSync(
      join(dir, 'tsconfig.json'),
      'utf8',
    )}`,
  };
}

/** Keep a diagnostic readable: the first lines, then a count of what was cut. */
function clip(text, limit = 4000) {
  if (text.length <= limit) return text;
  const kept = text.slice(0, limit);
  return `${kept}\n... ${text.length - limit} more characters\n`;
}

/** The interesting part of a failed spawn: its error, stderr, then stdout. */
function diagnostics(result) {
  const parts = [];
  if (result.error !== undefined) parts.push(`error: ${result.error.message}`);
  if (result.stderr.trim() !== '') parts.push(result.stderr.trim());
  if (result.stdout.trim() !== '') parts.push(result.stdout.trim());
  return parts.join('\n');
}

function describeFailure(result) {
  if (result.error !== undefined) return result.error.message;
  return `exit ${result.status ?? 'unknown'}`;
}
