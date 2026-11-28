/**
 * Stand-in for `redscript-cli` in the redscripts tests.
 *
 * It is written as CommonJS so the tests can hand its source to
 * `writeFakeBinary` (see `tests/fixtures/fakeBinary.ts`), which installs it as
 * `<name>.cjs` behind an executable launcher for the host platform.
 *
 * The behaviour is chosen from the script's own file name, so one committed
 * fixture covers all three cases the tests need without a real compiler or a
 * per-mode copy of the logic:
 *
 * - names containing `fail` exit non-zero and print an error;
 * - names containing `hang` print a line and then never exit;
 * - names containing `garbage` exit zero but write bytes that are not `REDS`;
 * - names containing `noisy` exit zero, write a valid cache and print
 *   `0 errors` — output that must not be mistaken for a failure;
 * - everything else writes a minimal valid `REDS` cache.
 *
 * It accepts exactly the invocation the builder makes —
 * `fake-redscript-cli compile -s <src> -b <baseline> -o <out>` — and rejects
 * anything else, so a wrong argument order fails the test instead of passing
 * silently.
 */
const { writeFileSync } = require('node:fs');
const { basename } = require('node:path');

const name = basename(process.argv[1] ?? '');
const mode = ['garbage', 'fail', 'hang', 'noisy'].find((candidate) =>
  name.includes(candidate),
) ?? 'ok';

const args = process.argv.slice(2);
if (args[0] !== 'compile') {
  const got = JSON.stringify(args[0]);
  process.stderr.write(`fake redscript-cli: expected \`compile\`, got ${got}\n`);
  process.exit(2);
}

const outIndex = args.indexOf('-o');
const out = outIndex === -1 ? undefined : args[outIndex + 1];
if (out === undefined) {
  process.stderr.write('fake redscript-cli: missing -o output path\n');
  process.exit(2);
}

if (mode === 'fail') {
  process.stderr.write('error: fake compiler failed to compile the staged sources\n');
  process.exit(1);
}

if (mode === 'hang') {
  process.stdout.write('compiling the staged sources\n');
  // Deliberately never exits: the builder's timeout has to kill the group.
  setInterval(() => undefined, 1000);
} else if (mode === 'garbage') {
  writeFileSync(out, 'NOTAREDSCRIPT');
  process.stdout.write('wrote a cache that is not REDS\n');
  process.exit(0);
} else if (mode === 'noisy') {
  writeFileSync(out, Buffer.concat([Buffer.from('REDS'), Buffer.from([0, 0, 0, 1])]));
  process.stdout.write('0 errors\n');
  process.exit(0);
} else {
  writeFileSync(out, Buffer.concat([Buffer.from('REDS'), Buffer.from([0, 0, 0, 1])]));
  process.stdout.write(`compiled ${args[args.indexOf('-s') + 1] ?? ''}\n`);
}


