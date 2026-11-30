/**
 * The prompt resolvers are a pure boundary: given what the flags already said,
 * they ask only for the rest and return the options a command receives.
 *
 * The suite therefore injects a fake {@link Prompter} instead of a terminal: it
 * records every question, answers from a queue, and falls back to the prompt's
 * own default when the queue runs dry — the same contract inquirer offers. No
 * test needs a TTY, and the prompts that would block a real run are exercised
 * in one synchronous pass.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  isInteractive,
  resolveCreateAnswers,
  resolveInitAnswers,
  type Prompter,
} from '../src/prompts.js';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway path; nothing is created unless a test asks for it. */
function scratch(label: string): string {
  const dir = join(mkdtempSync(join(tmpdir(), `cybermp-prompts-${label}-`)), 'night-city');
  created.push(dir);
  return dir;
}

/** Answers queued per prompt kind; an empty queue falls back to the default. */
interface Queues {
  input?: string[];
  select?: string[];
  checkbox?: (readonly string[])[];
  confirm?: boolean[];
}

/**
 * A {@link Prompter} that never touches a terminal.
 *
 * `calls` records `<kind>:<id>` in the order the resolver asked, which is how
 * the tests assert that flags suppress their questions.
 */
function fakePrompter(queues: Queues = {}): Prompter & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async input(options) {
      calls.push(`input:${options.id}`);
      return queues.input?.shift() ?? options.default ?? '';
    },
    async select(options) {
      calls.push(`select:${options.id}`);
      return queues.select?.shift() ?? options.default ?? options.choices[0]?.value ?? '';
    },
    async checkbox(options) {
      calls.push(`checkbox:${options.id}`);
      return [...(queues.checkbox?.shift() ?? options.default ?? [])];
    },
    async confirm(options) {
      calls.push(`confirm:${options.id}`);
      return queues.confirm?.shift() ?? options.default ?? true;
    },
  };
}

it('creates addon answers by asking only for missing values', async () => {
  const dir = scratch('create');
  const prompter = fakePrompter({
    input: ['hud'],
    checkbox: [['client', 'browser']],
    select: ['react'],
  });

  const answers = await resolveCreateAnswers({ dir, interactive: true }, prompter);

  expect(answers).toMatchObject({
    name: 'hud',
    realms: ['client', 'browser'],
    browser: 'react',
    types: 'official',
    install: true,
  });
  // The name is asked once, and every question the flags left open is asked.
  expect(prompter.calls).toEqual([
    'input:name',
    'checkbox:realms',
    'select:browser-flavor',
    'select:types',
    'confirm:ship-types',
    'confirm:install',
  ]);
});

it('asks whether to ship generated types and takes the answer', async () => {
  const prompter = fakePrompter({
    input: ['hud'],
    checkbox: [['client', 'server']],
    confirm: [true],
  });

  const answers = await resolveCreateAnswers(
    { dir: scratch('create-ship'), interactive: true },
    prompter,
  );

  expect(answers.shipTypes).toBe(true);
  // The answer never rewrites the realm selection: `shared` is added by the
  // scaffold, which is where the pipeline is written.
  expect(answers.realms).toEqual(['client', 'server']);
});

it('does not ask about shipped types when the flag answered', async () => {
  const prompter = fakePrompter({ input: ['hud'], checkbox: [['client', 'server']] });

  const answers = await resolveCreateAnswers(
    { name: 'hud', shared: true, types: 'official', install: false, shipTypes: true, interactive: true },
    prompter,
  );

  expect(prompter.calls).not.toContain('confirm:ship-types');
  expect(answers.shipTypes).toBe(true);
});

it('never asks for a value a flag or positional already supplied', async () => {
  const dir = scratch('create-given');
  const prompter = fakePrompter();

  const answers = await resolveCreateAnswers(
    {
      dir,
      name: 'hud',
      realms: ['shared'],
      browser: 'vue',
      types: 'community',
      shipTypes: false,
      install: false,
      interactive: true,
    },
    prompter,
  );

  expect(prompter.calls).toEqual([]);
  expect(answers).toMatchObject({
    name: 'hud',
    realms: ['shared'],
    browser: 'vue',
    types: 'community',
    install: false,
  });
});

it('does not ask for a browser flavor unless the browser realm is selected', async () => {
  const prompter = fakePrompter({ input: ['hud'], checkbox: [['client', 'server']] });

  const answers = await resolveCreateAnswers({ dir: scratch('create-no-cef'), interactive: true }, prompter);

  expect(prompter.calls).not.toContain('select:browser-flavor');
  expect(answers.browser).toBeUndefined();
  expect(answers.realms).toEqual(['client', 'server']);
});

it('rejects a name typed into the prompt that is not a resource name', async () => {
  const prompter = fakePrompter({ input: ['Hud!'] });

  await expect(
    resolveCreateAnswers({ dir: scratch('create-bad-name'), interactive: true }, prompter),
  ).rejects.toMatchObject({ code: 'create.bad-name' });
});

it('never prompts without a TTY and reports the missing name as a usage error', async () => {
  const prompter = fakePrompter();

  await expect(
    resolveCreateAnswers({ dir: scratch('create-no-tty'), interactive: false }, prompter),
  ).rejects.toMatchObject({ code: 'create.bad-name' });
  expect(prompter.calls).toEqual([]);
});

it('--yes accepts the defaults it has and still requires the addon name', async () => {
  const prompter = fakePrompter();

  await expect(
    resolveCreateAnswers({ dir: scratch('create-yes'), yes: true }, prompter),
  ).rejects.toMatchObject({ code: 'create.bad-name' });
  expect(prompter.calls).toEqual([]);
});

it('--no-input skips every question and leaves the defaults in place', async () => {
  const prompter = fakePrompter();

  const answers = await resolveCreateAnswers(
    { dir: scratch('create-no-input'), name: 'hud', noInput: true },
    prompter,
  );

  expect(prompter.calls).toEqual([]);
  expect(answers).toMatchObject({
    name: 'hud',
    realms: ['client', 'server'],
    types: 'official',
    install: true,
  });
});

it('derives the init project name from a sanitized directory basename', async () => {
  const dir = join(scratch('init-name'), 'My Project!');
  const prompter = fakePrompter();

  const answers = await resolveInitAnswers({ dir, interactive: true }, prompter);

  expect(answers.name).toBe('my-project');
  expect(prompter.calls).toEqual([
    'input:name',
    'select:pm',
    'select:types',
    'confirm:ship-types',
    'confirm:lint',
    'confirm:browser',
    'select:browser-flavor',
    'confirm:install',
  ]);
  expect(answers).toMatchObject({
    pm: 'pnpm',
    types: 'official',
    lint: true,
    browser: 'html',
    install: true,
    force: false,
  });
});

it('asks init nothing that a flag already answered', async () => {
  const prompter = fakePrompter();

  const answers = await resolveInitAnswers(
    {
      dir: scratch('init-given'),
      name: 'night-city',
      pm: 'npm',
      types: 'community',
      shipTypes: false,
      lint: false,
      browser: false,
      install: false,
      force: true,
      interactive: true,
    },
    prompter,
  );

  expect(prompter.calls).toEqual([]);
  expect(answers).toMatchObject({
    name: 'night-city',
    pm: 'npm',
    types: 'community',
    lint: false,
    browser: false,
    install: false,
    force: true,
  });
});

it('asks before overwriting a non-empty directory', async () => {
  const dir = scratch('init-non-empty');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{}\n');

  const prompter = fakePrompter({ confirm: [true, true, true, true, true] });
  const answers = await resolveInitAnswers({ dir, interactive: true }, prompter);

  expect(prompter.calls).toContain('confirm:overwrite');
  expect(answers.force).toBe(true);
});

it('leaves a non-empty directory untouched when the overwrite is declined', async () => {
  const dir = scratch('init-declined');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{}\n');

  const prompter = fakePrompter({ confirm: [true, true, true, true, false] });
  const answers = await resolveInitAnswers({ dir, interactive: true }, prompter);

  expect(answers.force).toBe(false);
});

it('does not ask for a browser flavor when the browser realm is declined', async () => {
  const dir = scratch('init-no-browser');
  // lint: true, browser: false, install: true — the flavor is never reached.
  const prompter = fakePrompter({ confirm: [true, true, false] });

  const answers = await resolveInitAnswers({ dir, interactive: true }, prompter);

  expect(prompter.calls).not.toContain('select:browser-flavor');
  expect(answers.browser).toBe(false);
});

it('--yes accepts every default without prompting', async () => {
  const dir = scratch('init-yes');
  const prompter = fakePrompter();

  const answers = await resolveInitAnswers({ dir, yes: true }, prompter);

  expect(prompter.calls).toEqual([]);
  expect(answers).toMatchObject({
    name: 'night-city',
    pm: 'pnpm',
    types: 'official',
    lint: true,
    browser: 'html',
    install: true,
    force: false,
  });
});

it('--yes never approves an overwrite of a non-empty directory', async () => {
  const dir = scratch('init-yes-non-empty');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'keep.txt'), 'keep\n');

  const prompter = fakePrompter();
  const answers = await resolveInitAnswers({ dir, yes: true }, prompter);

  expect(prompter.calls).toEqual([]);
  expect(answers.force).toBe(false);
});

it('--no-input answers init from its defaults without prompting', async () => {
  const dir = scratch('init-no-input');
  const prompter = fakePrompter();

  const answers = await resolveInitAnswers({ dir, noInput: true }, prompter);

  expect(prompter.calls).toEqual([]);
  expect(answers).toMatchObject({ name: 'night-city', browser: 'html', install: true });
});

it('detects whether both standard streams are a terminal', () => {
  const stdin = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stderr = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
    expect(isInteractive()).toBe(true);
    Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true });
    expect(isInteractive()).toBe(false);
  } finally {
    if (stdin === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY;
    else Object.defineProperty(process.stdin, 'isTTY', stdin);
    if (stderr === undefined) delete (process.stderr as { isTTY?: boolean }).isTTY;
    else Object.defineProperty(process.stderr, 'isTTY', stderr);
  }
});
