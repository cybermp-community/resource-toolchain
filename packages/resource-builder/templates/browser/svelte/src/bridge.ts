/**
 * The slice of the CyberMP browser bridge this page uses.
 *
 * `mp` is injected by the game and is absent under the generated `vite` and
 * `vite preview` scripts, so every access goes through this module instead of
 * the global directly. With `--types=none` the ambient declaration is
 * `unknown`; the guard below narrows it without requiring a type package.
 */
export interface CybermpBrowserBridge {
  events: {
    on(event: 'gamemode:sendToCef', listener: (text: string) => void): void;
    off(event: 'gamemode:sendToCef', listener: (text: string) => void): void;
  };
}

/**
 * The bridge if the game injected a usable one, otherwise `undefined`.
 *
 * A page opened in a normal browser has no `mp` global at all, so check its
 * existence before reading it.
 */
export function cybermpBridge(): CybermpBrowserBridge | undefined {
  if (typeof mp === 'undefined' || mp === null) return undefined;

  const candidate = mp as unknown as Partial<CybermpBrowserBridge>;
  const events = candidate.events;
  if (typeof events !== 'object' || events === null) return undefined;
  if (typeof events.on !== 'function' || typeof events.off !== 'function') return undefined;

  return candidate as CybermpBrowserBridge;
}

/**
 * Listen for the client's CEF message; returns the unsubscribe.
 *
 * Standalone this is a no-op, so the caller can use the same lifecycle code
 * in-game and in `vite preview`.
 */
export function onCefMessage(listener: (text: string) => void): () => void {
  const bridge = cybermpBridge();
  if (bridge === undefined) return () => {};

  bridge.events.on('gamemode:sendToCef', listener);
  return () => {
    bridge.events.off('gamemode:sendToCef', listener);
  };
}
