import { ROUND_MESSAGE } from '@__PROJECT_NAME__/gamemode-shared';

console.log('[gamemode] client initialized');

mp.events.on('resourceStart', () => {
  mp.events.emitServer('gamemode:hello', ROUND_MESSAGE);
});

mp.events.onServer('gamemode:greeting', (text: string) => {
  console.log(`[gamemode] ${text}`);
});
