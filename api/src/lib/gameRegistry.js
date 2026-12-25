'use strict';

const undercover = require('./gameEngine');
const werewolf = require('./gameWerewolf');
const sandbox = require('./gameSandboxRpg');
const cabinAuction = require('./gameCabinAuction');

const games = Object.freeze({
  undercover: Object.freeze({ ...undercover, createGame: undercover.createUndercoverGame }),
  werewolf: Object.freeze({ ...werewolf, createGame: werewolf.createWerewolfGame }),
  sandbox_rpg: Object.freeze({ ...sandbox, createGame: sandbox.createSandboxGame }),
  cabin_auction: Object.freeze({ ...cabinAuction, createGame: cabinAuction.createCabinAuctionGame }),
});

function getGameEngine(gameOrType = 'undercover') {
  const type = typeof gameOrType === 'string' ? gameOrType : (gameOrType.gameType || 'undercover');
  return games[type] || null;
}

function projectGameView(game, options) {
  return getGameEngine(game).projectGameView(game, options);
}

function projectGameSummary(game) {
  return getGameEngine(game).projectGameSummary(game);
}

module.exports = { getGameEngine, projectGameView, projectGameSummary };
