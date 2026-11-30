import { ROUND_MESSAGE } from '__GAMEMODE_SHARED_PACKAGE__';

console.log('[gamemode] server initialized');

mp.events.on('playerConnected', (playerId: number) => {
  const player = mp.players.at(playerId);
  console.log(`[gamemode] ${player.nickname} joined`);
});

mp.events.onClient('gamemode:hello', (player, text: string) => {
  console.log(`[gamemode] ${player.nickname}: ${text}`);
  mp.events.emitClient(player, 'gamemode:greeting', `Welcome to ${ROUND_MESSAGE}!`);
});
