(() => {
  'use strict';

  function isPolicyError(error) {
    return error?.name === 'NotAllowedError' || error?.error === 'not-allowed';
  }

  function speakBrowserTts({
    text,
    lang = 'zh-CN',
    rate = 1.08,
    preferVoicePattern = null,
    onStart = null,
    onEnd = null,
    onBlocked = null,
    onError = null,
  } = {}) {
    let synth;
    try {
      synth = window.speechSynthesis;
    } catch (error) {
      if (isPolicyError(error)) onBlocked?.(error);
      else onError?.(error?.name || 'unsupported', error);
      return false;
    }
    if (!synth || typeof synth.speak !== 'function' || typeof SpeechSynthesisUtterance === 'undefined') {
      onError?.('unsupported');
      return false;
    }
    try {
      const utterance = new SpeechSynthesisUtterance(String(text || ''));
      utterance.lang = lang;
      utterance.rate = rate;
      if (preferVoicePattern && typeof preferVoicePattern.test === 'function'
        && typeof synth.getVoices === 'function') {
        const voices = synth.getVoices() || [];
        const voice = voices.find((v) => preferVoicePattern.test(v?.name || ''))
          || (/^zh/i.test(String(lang || '')) ? voices.find((v) => /^zh[-_]CN/i.test(v?.lang || '')) : null);
        if (voice) {
          try { utterance.voice = voice; } catch {}
        }
      }
      if (typeof onStart === 'function') utterance.onstart = onStart;
      if (typeof onEnd === 'function') utterance.onend = onEnd;
      utterance.onerror = (error) => {
        if (isPolicyError(error)) onBlocked?.(error);
        else onError?.(error?.error || error?.name || 'synthesis-failed', error);
      };
      synth.speak(utterance);
      return true;
    } catch (error) {
      if (isPolicyError(error)) onBlocked?.(error);
      else onError?.(error?.name || error?.error || 'synthesis-failed', error);
      return false;
    }
  }

  function cancelBrowserTts() {
    try {
      window.speechSynthesis?.cancel?.();
    } catch {}
  }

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

  window.GameAudioControls = Object.freeze({
    stopButton,
    speakBrowserTts,
    cancelBrowserTts,
    isPolicyError,
  });
})();
