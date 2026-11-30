/**
 * Interactive prompts — the questions `init` and `create addon` ask when a
 * value was not passed on the command line.
 *
 * The commands themselves stay non-interactive: the CLI resolves every option
 * through {@link resolveInitAnswers} / {@link resolveCreateAnswers} and hands
 * the result to the library, so nothing below this module ever reads a
 * terminal. {@link Prompter} is the seam: {@link createInquirerPrompter} wraps
 * `@inquirer/prompts` for a real run, and tests inject a fake that records the
 * questions instead.
 *
 * Rules the resolvers share:
 *
 * - a value passed by flag or positional is never asked again;
 * - `--yes` accepts every default and asks nothing;
 * - `--no-input` also asks nothing, but it does not invent values: a required
 *   value with no default (an addon name) is still a `create.bad-name` usage
 *   error;
 * - prompts are skipped unless both `stdin` and `stderr` are terminals (check
 *   {@link isInteractive}); inquirer renders on stdout, which is the one place
 *   this module is allowed to write.
 *
 * Ctrl+C reaches the CLI as inquirer's `ExitPromptError`; {@link isPromptCancel}
 * recognises it so the CLI can exit 130 before anything is written.
 */
import { readdir, stat } from 'node:fs/promises';
import { RESERVED_RESOURCE_NAMES, RESOURCE_NAME_PATTERN } from '@cybermp-community/addon';
import { checkbox, confirm, input, select } from '@inquirer/prompts';
import { PACKAGE_MANAGERS, type PackageManager } from './addons/sources/npm.js';
import { ADDON_REALMS, type AddonRealm } from './addons/types.js';
import {
  assertProjectName,
  defaultProjectName,
  existingBrowserChoice,
  initPackageManager,
  projectNameProblem,
} from './commands/init.js';
import { BuilderError } from './errors.js';
import { BROWSER_FLAVORS, type BrowserFlavor } from './scaffold/browser.js';
import type { TypesMode } from './scaffold/types.js';

/** One option of a `select` or `checkbox` prompt. */
export interface PromptChoice {
  /** The value returned when the choice is picked. */
  value: string;
  /** What the user sees. */
  label: string;
  /** A dimmed one-line explanation next to the label. */
  description?: string;
}

/** A free-text question. `id` names it in the fake prompter's call log. */
export interface InputQuestion {
  id: string;
  message: string;
  default?: string;
  /** A validation message keeps the prompt open; `true` accepts the value. */
  validate?: (value: string) => true | string;
}

/** A one-of-many question. */
export interface SelectQuestion {
  id: string;
  message: string;
  choices: readonly PromptChoice[];
  default?: string;
}

/** A many-of-many question; `required` refuses an empty selection. */
export interface CheckboxQuestion {
  id: string;
  message: string;
  choices: readonly PromptChoice[];
  default?: readonly string[];
  required?: boolean;
}

/** A yes/no question. */
export interface ConfirmQuestion {
  id: string;
  message: string;
  default?: boolean;
}

/**
 * Everything this module needs from a prompt implementation.
 *
 * The ids are not passed to the user; they exist so a test can assert which
 * questions were asked without matching on user-facing text.
 */
export interface Prompter {
  input(options: InputQuestion): Promise<string>;
  select(options: SelectQuestion): Promise<string>;
  checkbox(options: CheckboxQuestion): Promise<string[]>;
  confirm(options: ConfirmQuestion): Promise<boolean>;
}

/** The real prompter: inquirer, rendered on stdout. */
export function createInquirerPrompter(): Prompter {
  return {
    input: (options) =>
      input({
        message: options.message,
        default: options.default,
        validate: options.validate,
      }),
    select: (options) =>
      select({
        message: options.message,
        choices: options.choices.map(toInquirerChoice),
        default: options.default,
      }),
    checkbox: (options) =>
      checkbox({
        message: options.message,
        choices: options.choices.map((choice) => ({
          ...toInquirerChoice(choice),
          checked: options.default?.includes(choice.value) === true,
        })),
        required: options.required,
      }),
    confirm: (options) => confirm({ message: options.message, default: options.default }),
  };
}

/**
 * Whether prompts may run: both standard streams must be terminals.
 *
 * `stdin` is where the answers come from; `stderr` is a terminal when the CLI
 * was started from one, which keeps a piped stdout (CI parsing the next-steps
 * block) from hiding the question. inquirer writes the question itself to
 * stdout.
 */
export function isInteractive(): boolean {
  return process.stdin.isTTY === true && process.stderr.isTTY === true;
}

/**
 * Whether `error` is inquirer's Ctrl+C signal (`ExitPromptError`).
 *
 * Matched by name because `@inquirer/prompts` does not re-export the class;
 * the CLI turns it into exit 130 without printing a stack trace or writing a
 * scaffold.
 */
export function isPromptCancel(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'ExitPromptError'
  );
}

/** Values `init` resolves before it writes anything. */
export interface InitAnswers {
  /** Target directory, as passed. */
  dir: string;
  /** Project name written into `package.json`. */
  name: string;
  /** Template to render. */
  template?: string;
  /** Package manager the project is written for. */
  pm: PackageManager;
  /** Type-package set to pin (never `none`: `init` scaffolds typed addons). */
  types: TypesMode;
  /** Ship generated declarations from the shared realm (`--ship-types`). */
  shipTypes: boolean;
  /** Include the biome config and dependency. */
  lint: boolean;
  /** Browser realm flavor, or `false` for no browser realm. */
  browser: BrowserFlavor | false;
  /** Run the package manager after writing. */
  install: boolean;
  /** Render into a non-empty directory. */
  force: boolean;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
}

/**
 * What the CLI already knows about `init`; every field may be absent, in which
 * case the resolver asks for it (interactive) or uses its default.
 */
export interface InitAnswerInput {
  dir: string;
  name?: string;
  template?: string;
  pm?: PackageManager;
  types?: TypesMode;
  /** Ship generated declarations from the shared realm (`--ship-types`). */
  shipTypes?: boolean;
  lint?: boolean;
  browser?: BrowserFlavor | false;
  install?: boolean;
  force?: boolean;
  /** Accept every default without prompting. */
  yes?: boolean;
  /** Never prompt; missing values fall back to their defaults. */
  noInput?: boolean;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
  /** Override the TTY check (tests and embedders). */
  interactive?: boolean;
}

/** Values `create addon` resolves before it writes anything. */
export interface CreateAnswers {
  /** Resource name and directory name under `<project>/addons`. */
  name: string;
  /** Project root, when the CLI resolved one. */
  dir?: string;
  /** Realms to scaffold, in declaration order. */
  realms: AddonRealm[];
  /** Include the shared realm without naming it in `realms`. */
  shared?: boolean;
  /** Browser flavor; absent means `html` when the browser realm is selected. */
  browser?: BrowserFlavor;
  /** Type-package set to pin. */
  types: TypesMode;
  /** Ship generated declarations from the shared realm (`--ship-types`). */
  shipTypes: boolean;
  /** Run the package manager after writing. */
  install: boolean;
  /** Package manager override. */
  pm?: PackageManager;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
}

/** What the CLI already knows about `create addon`. */
export interface CreateAnswerInput {
  dir?: string;
  name?: string;
  realms?: readonly AddonRealm[];
  shared?: boolean;
  browser?: BrowserFlavor;
  types?: TypesMode;
  /** Ship generated declarations from the shared realm (`--ship-types`). */
  shipTypes?: boolean;
  install?: boolean;
  pm?: PackageManager;
  /** Stream the package manager's output to stderr. */
  verbose?: boolean;
  yes?: boolean;
  noInput?: boolean;
  interactive?: boolean;
}

/** The realms a bare `create addon` scaffolds (kept in step with `create.ts`). */
const DEFAULT_REALMS: readonly AddonRealm[] = ['client', 'server'];

/** `init` may not scaffold an untyped project, so `none` is not offered. */
const INIT_TYPES_MODES: readonly TypesMode[] = ['official', 'community'];

/** How the realm choices explain themselves. */
const REALM_DESCRIPTIONS: Record<AddonRealm, string> = {
  client: 'Scripts that run in the game client',
  server: 'Scripts that run on the multiplayer server',
  shared: 'TypeScript both sides import by package name',
  browser: 'A CEF page built with Vite',
};

/** One line per type-package set. */
const TYPE_DESCRIPTIONS: Record<TypesMode, string> = {
  official: 'Vendor type packages (default)',
  community: 'Community type packages',
  none: 'No type package; `mp` is declared as `unknown`',
};

/** One line per browser flavor. */
const FLAVOR_DESCRIPTIONS: Record<BrowserFlavor, string> = {
  html: 'A plain HTML page',
  react: 'A React page',
  vue: 'A Vue page',
  svelte: 'A Svelte page',
};

/**
 * Resolve every `init` option, asking only for what the flags left open.
 *
 * Order follows the template: project name, package manager, type set, lint,
 * browser realm and flavor, install, then — only for a non-empty directory —
 * the overwrite confirmation that `--force` would skip.
 */
export async function resolveInitAnswers(
  partial: InitAnswerInput,
  prompter: Prompter,
): Promise<InitAnswers> {
  const asking = isAsking(partial);
  const dir = partial.dir;

  const name =
    partial.name ??
    (asking
      ? await prompter.input({
          id: 'name',
          message: 'Project name',
          default: defaultProjectName(dir),
          validate: (value) => projectNameProblem(value) ?? true,
        })
      : defaultProjectName(dir));
  const projectName = assertProjectName(name);

  const detected = initPackageManager(dir, partial.pm);
  const pm =
    partial.pm !== undefined || !asking
      ? detected
      : chosen(
          await prompter.select({
            id: 'pm',
            message: 'Package manager',
            choices: PACKAGE_MANAGERS.map((manager) => ({ value: manager, label: manager })),
            default: detected,
          }),
          PACKAGE_MANAGERS,
        );

  if (partial.types === 'none') {
    throw new BuilderError(
      'init.types',
      '`init` scaffolds typed addons; use `create addon --types=none` for an untyped addon',
    );
  }
  const types =
    partial.types ??
    (asking
      ? chosen(
          await prompter.select({
            id: 'types',
            message: 'Type packages',
            choices: INIT_TYPES_MODES.map((mode) => ({
              value: mode,
              label: mode,
              description: TYPE_DESCRIPTIONS[mode],
            })),
            default: 'official',
          }),
          INIT_TYPES_MODES,
        )
      : 'official');

  const shipTypes =
    partial.shipTypes ??
    (asking
      ? await prompter.confirm({
          id: 'ship-types',
          message: 'Generate consumer types from the shared realm?',
          default: false,
        })
      : false);

  const lint =
    partial.lint ??
    (asking
      ? await prompter.confirm({ id: 'lint', message: 'Add Biome linting?', default: true })
      : true);

  const browser = await resolveBrowser(partial, prompter, asking);
  const install =
    partial.install ??
    (asking
      ? await prompter.confirm({
          id: 'install',
          message: 'Install dependencies now?',
          default: true,
        })
      : true);

  let force = partial.force === true;
  if (!force && asking && (await isNonEmptyDirectory(dir))) {
    force = await prompter.confirm({
      id: 'overwrite',
      message: `\`${dir}\` is not empty. Overwrite the files the template names? Other files are kept.`,
      default: false,
    });
  }

  return {
    dir,
    name: projectName,
    template: partial.template,
    pm,
    types,
    shipTypes,
    lint,
    browser,
    install,
    force,
    verbose: partial.verbose,
  };
}

/**
 * Resolve every `create addon` option, asking only for what the positional and
 * flags left open.
 *
 * The name has no default, so without a positional an interactive run asks for
 * it and a non-interactive one fails with `create.bad-name` — the usage error
 * the CLI maps to exit 2.
 */
export async function resolveCreateAnswers(
  partial: CreateAnswerInput,
  prompter: Prompter,
): Promise<CreateAnswers> {
  const asking = isAsking(partial);

  const name =
    partial.name ??
    (asking
      ? await prompter.input({
          id: 'name',
          message: 'Addon name',
          validate: (value) => addonNameProblem(value) ?? true,
        })
      : undefined);
  if (name === undefined) {
    throw new BuilderError(
      'create.bad-name',
      '`create addon` needs a name; pass one as an argument or run it in a terminal',
    );
  }
  assertAddonName(name);

  const realms =
    partial.realms !== undefined
      ? normalizeRealms(partial.realms)
      : asking
        ? await askRealms(prompter)
        : [...DEFAULT_REALMS];

  let browser = partial.browser;
  if (browser === undefined && realms.includes('browser') && asking) {
    browser = await askFlavor(prompter);
  }

  const types =
    partial.types ??
    (asking
      ? chosen(
          await prompter.select({
            id: 'types',
            message: 'Type packages',
            choices: TYPE_MODES.map((mode) => ({
              value: mode,
              label: mode,
              description: TYPE_DESCRIPTIONS[mode],
            })),
            default: 'official',
          }),
          TYPE_MODES,
        )
      : 'official');

  const shipTypes =
    partial.shipTypes ??
    (asking
      ? await prompter.confirm({
          id: 'ship-types',
          message: 'Generate consumer types from the shared realm?',
          default: false,
        })
      : false);

  const install =
    partial.install ??
    (asking
      ? await prompter.confirm({
          id: 'install',
          message: 'Install dependencies now?',
          default: true,
        })
      : true);

  return {
    name,
    dir: partial.dir,
    realms,
    shared: partial.shared,
    browser,
    types,
    shipTypes,
    install,
    pm: partial.pm,
    verbose: partial.verbose,
  };
}

/** Every type mode, including the `none` only `create addon` accepts. */
const TYPE_MODES: readonly TypesMode[] = ['official', 'community', 'none'];

/**
 * Whether a resolver may ask: the caller's explicit override, else the TTY
 * check, and never with `--yes` or `--no-input`.
 */
function isAsking(partial: {
  interactive?: boolean;
  yes?: boolean;
  noInput?: boolean;
}): boolean {
  const interactive = partial.interactive ?? isInteractive();
  return interactive && partial.yes !== true && partial.noInput !== true;
}

/**
 * `init`'s browser questions; a flavor flag answers both.
 *
 * Without a flag the resolver reads the project's existing choice first. A
 * `--force` re-run must not silently switch an existing scaffold to `html`,
 * and a project scaffolded with `--no-browser` keeps that choice unless the
 * user answers otherwise. A directory with no recognizable scaffold falls back
 * to the historical default: a browser realm with the `html` flavor.
 */
async function resolveBrowser(
  partial: InitAnswerInput,
  prompter: Prompter,
  asking: boolean,
): Promise<BrowserFlavor | false> {
  if (partial.browser !== undefined) return partial.browser;

  const existing = await existingBrowserChoice(partial.dir);
  if (!asking) return existing ?? 'html';

  const wanted = await prompter.confirm({
    id: 'browser',
    message: typeof existing === 'string'
      ? 'Keep a browser (CEF) realm? No retires only the page files the scaffold ' +
        'generated and keeps your own.'
      : 'Add a browser (CEF) realm?',
    default: existing === undefined ? true : existing !== false,
  });
  if (!wanted) return false;
  return askFlavor(prompter, existing === false ? undefined : existing);
}

/** The flavor question, asked whenever the browser realm is selected. */
async function askFlavor(
  prompter: Prompter,
  preferred: BrowserFlavor = 'html',
): Promise<BrowserFlavor> {
  return chosen(
    await prompter.select({
      id: 'browser-flavor',
      message: 'Browser flavor',
      choices: BROWSER_FLAVORS.map((flavor) => ({
        value: flavor,
        label: flavorLabel(flavor),
        description: FLAVOR_DESCRIPTIONS[flavor],
      })),
      default: preferred,
    }),
    BROWSER_FLAVORS,
  );
}

/** The realm multi-select; the addon contract needs at least one. */
async function askRealms(prompter: Prompter): Promise<AddonRealm[]> {
  const values = await prompter.checkbox({
    id: 'realms',
    message: 'Realms to scaffold',
    choices: ADDON_REALMS.map((realm) => ({
      value: realm,
      label: realm,
      description: REALM_DESCRIPTIONS[realm],
    })),
    default: DEFAULT_REALMS,
    required: true,
  });
  return normalizeRealms(values);
}

/** Validate and order a realm list the way `createAddon` reads it. */
function normalizeRealms(values: readonly string[]): AddonRealm[] {
  const wanted = new Set<string>(values);
  for (const value of wanted) {
    if (!(ADDON_REALMS as readonly string[]).includes(value)) {
      throw new BuilderError(
        'prompt.invalid-answer',
        `\`${value}\` is not an addon realm; use ${ADDON_REALMS.join(', ')}`,
      );
    }
  }
  const realms = ADDON_REALMS.filter((realm) => wanted.has(realm));
  if (realms.length === 0) {
    throw new BuilderError('create.bad-realm', 'an addon needs at least one realm');
  }
  return realms;
}

/** Why `name` cannot be an addon name, or `undefined` when it can. */
function addonNameProblem(name: string): string | undefined {
  if (!RESOURCE_NAME_PATTERN.test(name)) {
    return 'use lowercase letters, digits, `_` and `-`, starting with a letter or digit';
  }
  if (RESERVED_RESOURCE_NAMES.includes(name)) {
    return `\`${name}\` is reserved by the toolchain; pick another name`;
  }
  return undefined;
}

/** Throw the code `createAddon` would have thrown for a bad prompted name. */
function assertAddonName(name: string): string {
  if (!RESOURCE_NAME_PATTERN.test(name)) {
    throw new BuilderError(
      'create.bad-name',
      `\`${name}\` is not an addon name: use lowercase letters, digits, \`_\` and \`-\`, ` +
        'starting with a letter or digit',
    );
  }
  if (RESERVED_RESOURCE_NAMES.includes(name)) {
    throw new BuilderError(
      'create.reserved-name',
      `\`${name}\` is reserved by the toolchain; pick another name`,
    );
  }
  return name;
}

/** True when `dir` exists as a directory with at least one entry. */
async function isNonEmptyDirectory(dir: string): Promise<boolean> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) return false;
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

/**
 * The answer as one of `allowed`.
 *
 * Inquirer only returns a value from the choices it was given; a different
 * prompter is a bug, and naming it beats scaffolding from a value no command
 * understands.
 */
function chosen<T extends string>(value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new BuilderError(
      'prompt.invalid-answer',
      `\`${value}\` is not one of ${allowed.join(', ')}`,
    );
  }
  return value as T;
}

/** `html` stays an acronym; the framework names are title-cased. */
function flavorLabel(flavor: BrowserFlavor): string {
  return flavor === 'html' ? 'HTML' : `${flavor[0]?.toUpperCase() ?? ''}${flavor.slice(1)}`;
}

/** Our choice shape as inquirer's. */
function toInquirerChoice(choice: PromptChoice): {
  value: string;
  name: string;
  description?: string;
} {
  return { value: choice.value, name: choice.label, description: choice.description };
}
