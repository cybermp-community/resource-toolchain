import { ROUND_MESSAGE } from '__GAMEMODE_SHARED_PACKAGE__';

console.log('[gamemode] client initialized');

/** Send text to the CEF page; the browser realm listens for this event. */
function sendToCef(text: string): void {
  mp.events.emitCef('gamemode:sendToCef', text);
}

// `onGameLoaded` fires once the world is ready, so talking to the server and to
// game natives from here is safe.
mp.game.onGameLoaded(() => {
  mp.events.emitServer('gamemode:hello', ROUND_MESSAGE);
});

mp.events.onServer('gamemode:greeting', (text: string) => {
  console.log(`[gamemode] ${text}`);
  // `TestReds` is compiled from `assets/reds/TestReds.reds` into
  // `final_redscripts`; the client reaches it through `mp.game`.
  sendToCef(mp.game.TestReds.Hello());
});
