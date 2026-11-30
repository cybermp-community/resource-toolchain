/**
 * `--import` preload for the CLI's prompt-cancel test.
 *
 * A spawned child has no terminal, so the CLI would skip its prompts; these
 * two properties make the TTY gate pass. The loader hook then replaces
 * `@inquirer/prompts` with a stub whose prompts throw inquirer's
 * `ExitPromptError` — the same object Ctrl+C produces — so the test exercises
 * the CLI's exit-130 path without allocating a pty or sending a signal.
 */
import { register } from 'node:module';

register(new URL('./promptCancelHooks.mjs', import.meta.url).href);

Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
