(() => {
  'use strict';

  function stopButton(gr, stop, { compact = false } = {}) {
    const active = Boolean(gr.ttsPlaying || gr.ttsQueue?.length);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `btn-secondary game-audio-stop${active ? ' is-active' : ''}${compact ? ' is-compact' : ''}`;
    button.textContent = compact ? '⏹ 停止' : '⏹ 停止播报';
    button.setAttribute('aria-label', '停止播报');
    button.title = '停止当前播报并暂停推进';
    button.addEventListener('click', stop);
    return button;
  }

  window.GameAudioControls = Object.freeze({ stopButton });
})();
