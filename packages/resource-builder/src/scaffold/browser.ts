/**
 * Browser flavors — the page a browser addon ships inside its CEF panel.
 *
 * Every flavor renders the same package contract: a Vite project with
 * `base: './'` (CEF loads the page from the resource directory, not a web
 * root), a `build` script and a typecheck script, and a `global.d.ts` that
 * declares the `mp` global from the pinned type package. Only the framework
 * wiring differs, so `create` can offer one choice without changing how an
 * addon is built or installed.
 *
 * Templates live in `templates/browser/<flavor>` and are read through
 * {@link packageRoot}; rendering is pure and never touches disk.
 */
import { join } from 'node:path';
import { renderTree } from './render.js';
import { packageRoot } from './types.js';

/** Every flavor `create` can render, in the order the CLI lists them. */
export const BROWSER_FLAVORS = ['html', 'react', 'vue', 'svelte'] as const;

/** One browser page flavor. */
export type BrowserFlavor = (typeof BROWSER_FLAVORS)[number];

/**
 * Render the browser package for `flavor` and return it as a map of relative
 * path to text.
 *
 * `vars` carries `BROWSER_PACKAGE_NAME`, `BROWSER_TYPES_PACKAGE` and
 * `BROWSER_TYPES_VERSION`; the caller writes the returned tree to the addon
 * directory. A missing template or an unfilled placeholder fails with the same
 * `init.template-*` errors as {@link renderTree}.
 */
export async function renderBrowserFlavor(
  flavor: BrowserFlavor,
  vars: Record<string, string>,
): Promise<Map<string, string>> {
  return renderTree(join(packageRoot(), 'templates', 'browser', flavor), vars);
}
