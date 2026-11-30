import { ROUND_MESSAGE } from '__GAMEMODE_SHARED_PACKAGE__';

console.log('[gamemode] client initialized');

/**
 * Send text to the CEF page when the project has a browser realm.
 *
 * A `--no-browser` scaffold renders this helper without the send, so the client
 * never depends on what the engine does with an event no view can receive.
 */
__CEF_SEND__

// `onGameLoaded` fires once the world is ready, so talking to the server and to
// game natives from here is safe.
mp.game.onGameLoaded(() => {
  mp.events.emitServer('gamemode:hello', ROUND_MESSAGE);
});

mp.events.onServer('gamemode:greeting', (text: string) => {
  console.log(`[gamemode] ${text}`);
  // `TestReds` is compiled from `assets/reds/TestReds.reds` into
  // `final_redscripts`; the client reaches it through `mp.game`. A
  // `--no-redscripts` build leaves the class out, so the native is optional:
  // a missing one logs a fallback instead of throwing.
  const hello = mp.game?.TestReds?.Hello?.();
  if (typeof hello !== 'string') {
    console.warn(
      '[gamemode] TestReds is unavailable; compile the REDscript sources to enable the CEF greeting',
    );
    return;
  }
  sendToCef(hello);
});
