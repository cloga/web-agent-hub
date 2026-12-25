/* Transparent cutout chibi character sprites for Werewolf, Undercover, and Cabin Auction.
 * Strict CSP: pure DOM <img> elements, zero innerHTML, zero inline style attributes.
 */
(() => {
  'use strict';

  const PERSONA_SPRITES = Object.freeze({
    logic: '/assets/characters/persona-logic.png',
    '逻辑派': '/assets/characters/persona-logic.png',
    direct: '/assets/characters/persona-direct.png',
    '直球派': '/assets/characters/persona-direct.png',
    actor: '/assets/characters/persona-actor.png',
    '爱演戏': '/assets/characters/persona-actor.png',
    cautious: '/assets/characters/persona-cautious.png',
    '谨慎派': '/assets/characters/persona-cautious.png',
    counter: '/assets/characters/persona-counter.png',
    '反咬派': '/assets/characters/persona-counter.png',
    human: '/assets/characters/persona-human.png',
    '人类玩家': '/assets/characters/persona-human.png',
  });

  const PERSONA_CYCLE = Object.freeze([
    '/assets/characters/persona-logic.png',
    '/assets/characters/persona-direct.png',
    '/assets/characters/persona-actor.png',
    '/assets/characters/persona-cautious.png',
    '/assets/characters/persona-counter.png',
  ]);

  const WEREWOLF_ROLE_SPRITES = Object.freeze({
    wolf: '/assets/characters/ww-wolf.png',
    seer: '/assets/characters/ww-seer.png',
    witch: '/assets/characters/ww-witch.png',
    hunter: '/assets/characters/ww-hunter.png',
    villager: '/assets/characters/ww-villager.png',
  });

  function resolveSpriteUrl({ gameType = '', role = '', personaKey = '', seatNumber = 1 } = {}) {
    if (gameType === 'werewolf') {
      const r = String(role || '').trim().toLowerCase();
      if (WEREWOLF_ROLE_SPRITES[r]) return WEREWOLF_ROLE_SPRITES[r];
      if (personaKey === 'human') return PERSONA_SPRITES.human;
      return '/assets/characters/ww-mystery.png';
    }
    const p = String(personaKey || '').trim();
    if (PERSONA_SPRITES[p]) return PERSONA_SPRITES[p];
    const idx = Math.max(0, (Number(seatNumber) || 1) - 1) % PERSONA_CYCLE.length;
    return PERSONA_CYCLE[idx];
  }

  function createSprite({ gameType = '', role = '', personaKey = '', seatNumber = 1, alt = '', size = 'stage' } = {}) {
    const wrap = document.createElement('span');
    wrap.className = `game-char-stage is-${size}`;
    const img = document.createElement('img');
    img.className = 'game-char-img';
    img.src = resolveSpriteUrl({ gameType, role, personaKey, seatNumber });
    img.alt = alt || '';
    img.decoding = 'async';
    img.draggable = false;
    wrap.appendChild(img);
    return wrap;
  }

  window.GameCharacters = Object.freeze({
    PERSONA_SPRITES,
    WEREWOLF_ROLE_SPRITES,
    resolveSpriteUrl,
    createSprite,
  });
})();
