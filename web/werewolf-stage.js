(() => {
  'use strict';
  const PHASES = {
    night_wolf_chat: '夜晚 · 狼人密谈', night_wolf_kill: '夜晚 · 狼人行动',
    night_seer: '夜晚 · 预言家行动', night_witch: '夜晚 · 女巫行动',
    day_announce: '天亮公告', last_words: '遗言', hunter_shoot: '猎人技能',
    day_speech: '白天发言', day_vote: '放逐投票',
    pk_speech: '平票辩解', pk_vote: '平票投票', finished: '终局复盘',
  };
  const ICONS = {
    night_wolf_chat: '🌙', night_wolf_kill: '🌙', night_seer: '🌙', night_witch: '🌙',
    day_announce: '☀️', last_words: '☀️', day_speech: '☀️', pk_speech: '☀️',
    day_vote: '🗳️', pk_vote: '🗳️', hunter_shoot: '🔫', finished: '🏆',
  };
  function node(tag, name, text = '') {
    const el = document.createElement(tag);
    el.className = name;
    el.textContent = text;
    return el;
  }
  function cleanup(gr, { reset = false } = {}) {
    if (gr.wwStageTimer != null) clearInterval(gr.wwStageTimer);
    gr.wwStageTimer = null;
    if (reset) gr.wwStageWork = null;
  }
  function render(shell, game, gr, stop) {
    cleanup(gr);
    const stage = node('section', `ww-stage${gr.ttsPlaying && gr.ttsSpeakingKind === 'moderator' ? ' is-speaking' : ''}${gr.stepping && !game.isHumanTurn ? ' is-thinking' : ''}`);
    stage.setAttribute('aria-label', '裁判主持台');
    const heading = node('div', 'ww-stage-heading');
    const icon = node('span', 'ww-stage-icon', ICONS[game.phase] || '☀️');
    icon.setAttribute('aria-hidden', 'true');
    const period = game.phase === 'finished' ? '' : `第 ${game.round || 1} ${game.phase.startsWith('night_') ? '夜' : '天'} · `;
    heading.append(icon, node('strong', '', `裁判 · ${period}${PHASES[game.phase] || '阶段进行中'}`));
    const latest = (game.channels?.public || []).filter((e) => e.kind === 'moderator').at(-1);
    const line = gr.ttsPlaying && gr.ttsSpeakingKind === 'moderator' ? gr.ttsSpeakingText : latest?.text;
    const status = node('p', 'ww-stage-status');
    status.setAttribute('role', 'status');
    const workKey = `${game.gameId}:${game.revision}:${game.phase}`;
    if (gr.stepping && !game.isHumanTurn) {
      if (gr.wwStageWork?.key !== workKey) gr.wwStageWork = { key: workKey, start: Date.now() };
    } else gr.wwStageWork = null;
    const update = (initial = false) => {
      if (gr.active === false || (gr.view && gr.view !== 'match') || (!initial && stage.isConnected === false)) {
        cleanup(gr, { reset: true });
        return;
      }
      const seconds = gr.wwStageWork ? Math.max(0, Math.floor((Date.now() - gr.wwStageWork.start) / 1000)) : 0;
      status.textContent = gr.stepping && !game.isHumanTurn
        ? `正在等待裁判 / AI 返回 · 已用 ${seconds} 秒${!gr.autoPlay ? ' · 返回后暂停推进' : ''}`
        : game.phase === 'finished' ? '本局已结束'
          : game.isHumanTurn ? '等待你的行动'
            : gr.ttsNeedsGesture ? '等待点击开启声音'
              : gr.ttsPlaying ? '正在播报公开信息'
                : !gr.autoPlay || game.paused ? '已暂停推进' : '等待下一步调度';
    };
    heading.appendChild(node('span', 'ww-stage-pulse', gr.ttsPlaying && gr.ttsSpeakingKind === 'moderator' ? '播报中' : '公开主持'));
    if (gr.ttsPlaying && stop) {
      heading.appendChild(window.GameAudioControls.stopButton(gr, stop, { compact: true }));
    }
    stage.append(heading, node('p', 'ww-stage-text', line || '等待裁判的公开开场。'), status);
    if (gr.wwAudioError) {
      const error = node('p', 'ww-stage-status', gr.wwAudioError);
      error.setAttribute('role', 'alert');
      stage.appendChild(error);
    }
    shell.appendChild(stage);
    update(true);
    if (gr.stepping && !game.isHumanTurn) gr.wwStageTimer = setInterval(update, 1000);
  }
  window.WerewolfStage = Object.freeze({ render, cleanup });
})();
