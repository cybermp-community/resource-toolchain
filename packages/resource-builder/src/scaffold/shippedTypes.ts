/**
 * The shipped-types pipeline a scaffold can set up (`--ship-types`).
 *
 * An addon can publish declarations for the projects that install it. The
 * shapes live in the `shared` realm — plain TypeScript both the addon and a
 * consumer can carry — and the pipeline is three pieces the scaffolding
 * commands write the same way:
 *
 * - `types/index.d.ts`, the package entry `pack` publishes, which re-exports
 *   the generated barrel;
 * - `shared/tsconfig.build.json`, the realm program with declaration emit on,
 *   writing into `types/generated`;
 * - a `types:emit` script in the realm package, so the emit is one command.
 *
 * Only the generated directory is disposable: the entry is written by hand and
 * stays stable, and adding to it is how an author ships something the generator
 * cannot produce.
 */
import { runPackageManager, type PackageManager } from '../addons/sources/npm.js';

/**
 * The package's types entry.
 *
 * `types:emit` regenerates everything under `generated/`, so hand-written
 * declarations are added here, next to the re-export, and survive an emit.
 */
export const SHIPPED_TYPES_ENTRY = `/**
 * Declarations this addon ships to consumers.
 *
 * The shapes live in the \`shared\` realm and \`types:emit\` writes them into
 * \`generated/\`; import this package in your project and merge what you need
 * into your own \`global.d.ts\`.
 */
export * from './generated/index.js';
`;

/**
 * `tsconfig.build.json` of the shared realm: the program's own `tsconfig.json`
 * with declaration emit switched on, writing where `pack` publishes from.
 *
 * `rootDir` is explicit because the emit has to keep the layout flat: without
 * it TypeScript refuses the out-directory rather than nesting `src` under it.
 */
export function shippedTypesBuildTsconfig(): Record<string, unknown> {
  return {
    extends: './tsconfig.json',
    compilerOptions: {
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      rootDir: './src',
      outDir: '../types/generated',
    },
  };
}

/** The realm script that runs the emit. */
export const SHIPPED_TYPES_SCRIPT = 'tsc -p tsconfig.build.json';

/** How one package manager runs a script of a workspace package. */
export function emitArguments(packageManager: PackageManager, sharedPackage: string): string[] {
  switch (packageManager) {
    case 'pnpm':
      return ['--filter', sharedPackage, 'run', 'types:emit'];
    case 'bun':
      return ['run', '--filter', sharedPackage, 'types:emit'];
    case 'yarn':
      return ['workspace', sharedPackage, 'run', 'types:emit'];
    default:
      return ['run', 'types:emit', '--workspace', sharedPackage];
  }
}

/** Options of {@link emitShippedTypes}. */
export interface EmitShippedTypesOptions {
  /** Project root the package manager runs in. */
  root: string;
  packageManager: PackageManager;
  /** Package name of the shared realm that holds `types:emit`. */
  sharedPackage: string;
  verbose?: boolean;
}

/**
 * Run the declaration emit through the project's package manager.
 *
 * The scaffold is already written and valid, so a failed emit is reported with
 * the command that retries it rather than turning a written scaffold into an
 * error: a project scaffolded without the install has no `tsc` yet, and a
 * compiler error is the author's code to fix.
 */
export async function emitShippedTypes(options: EmitShippedTypesOptions): Promise<void> {
  const args = emitArguments(options.packageManager, options.sharedPackage);
  try {
    await runPackageManager(options.root, options.packageManager, args, {
      verbose: options.verbose,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `cybermp: could not generate the shipped types: ${detail}\n` +
        `cybermp: run \`${options.packageManager} ${args.join(' ')}\` in ${options.root} ` +
        'before `cybermp pack`\n',
    );
  }
}
