import { onCefMessage } from './bridge';

/**
 * Fill the page. `mount` is the element Vite put at `#app`; a CEF panel can
 * call this again after a reload without the module re-running.
 */
export function startApp(mount: HTMLElement): void {
  const hud = document.createElement('div');
  hud.className = 'hud';

  const title = document.createElement('h1');
  title.textContent = '__BROWSER_PACKAGE_NAME__';

  const message = document.createElement('p');
  message.textContent = 'CEF page ready';

  hud.append(title, message);
  mount.replaceChildren(hud);

  // The client sends the REDscript result through `mp.events.emitCef`. The
  // bridge is absent under `vite`/`vite preview`, where the starter content
  // stays on screen instead.
  onCefMessage((text: string) => {
    message.textContent = text;
  });
}
