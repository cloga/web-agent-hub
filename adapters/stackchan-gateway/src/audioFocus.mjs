/**
 * AVS-style 3-channel Audio Focus Manager for StackChan Gateway.
 * Enforces a single-foreground invariant across dialog, alert, and content channels.
 */

export const AUDIO_CHANNELS = Object.freeze({ DIALOG: 'dialog', ALERT: 'alert', CONTENT: 'content' });
export const CHANNEL_PRIORITY = Object.freeze({ dialog: 100, alert: 200, content: 300 });
export const FOCUS_STATES = Object.freeze({ FOREGROUND: 'foreground', BACKGROUND: 'background', NONE: 'none' });

export function releaseDialogAfterAbort(device, wakeWord, release) {
  const focus = device.dialogFocus;
  if (!wakeWord || !focus) return release(device, 'abort');
  // Wake-word firmware sends abort before the new listen:start; keep content paused across that gap.
  setTimeout(() => {
    if (device.dialogFocus === focus && !device.listening && !device.activeTurnAbort) release(device, 'abort');
  }, 150).unref();
}

const ORDERED_CHANNELS = Object.freeze(
  Object.keys(CHANNEL_PRIORITY).sort((a, b) => CHANNEL_PRIORITY[a] - CHANNEL_PRIORITY[b]),
);

function assertValidChannel(channel) {
  if (!Object.hasOwn(CHANNEL_PRIORITY, channel)) {
    throw new RangeError(`Invalid audio focus channel: ${String(channel)}`);
  }
}

function summarizeEntry(entry) {
  if (!entry) return null;
  const { id, channel, owner, focus, userPaused } = entry;
  return { id, channel, owner, focus, userPaused };
}

export function createAudioFocusManager({ onPreempt = null, logger = console } = {}) {
  const channels = {
    [AUDIO_CHANNELS.DIALOG]: null,
    [AUDIO_CHANNELS.ALERT]: null,
    [AUDIO_CHANNELS.CONTENT]: null,
  };
  let seq = 0;

  function safeInvoke(fn, label, ...args) {
    if (typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch (err) {
      logger?.warn?.(`[audio-focus] ${label} callback failed:`, err?.message || err);
    }
  }

  function findNextForeground() {
    for (const ch of ORDERED_CHANNELS) {
      const entry = channels[ch];
      if (entry && !entry.userPaused) return entry;
    }
    return null;
  }

  function recomputeFocus({ reason = 'recompute' } = {}) {
    const winner = findNextForeground();

    // Demote any previous foreground channel before promoting the new winner.
    for (const ch of ORDERED_CHANNELS) {
      const entry = channels[ch];
      if (!entry || entry === winner) continue;
      if (entry.focus === FOCUS_STATES.FOREGROUND) {
        entry.focus = FOCUS_STATES.BACKGROUND;
        entry.abortController.abort(new Error('Preempted by higher-priority audio channel'));
        entry.abortController = new AbortController();
        safeInvoke(onPreempt, 'onPreempt', { preemptedChannel: entry.channel, byChannel: winner?.channel ?? null });
        if (channels[entry.channel] === entry && entry.focus === FOCUS_STATES.BACKGROUND) {
          const focusMeta = { reason: winner ? 'preempted' : reason, byChannel: winner?.channel ?? null };
          safeInvoke(entry.onPreempt, `${entry.channel}.onPreempt`, { ...focusMeta, userPaused: false });
          safeInvoke(entry.onFocusChange, `${entry.channel}.onFocusChange`, FOCUS_STATES.BACKGROUND, focusMeta);
        }
      } else if (entry.focus === FOCUS_STATES.NONE) {
        entry.focus = FOCUS_STATES.BACKGROUND;
        safeInvoke(entry.onFocusChange, `${entry.channel}.onFocusChange`, FOCUS_STATES.BACKGROUND, {
          reason,
          byChannel: winner?.channel ?? null,
        });
      }
    }

    const currentWinner = findNextForeground();
    if (currentWinner && channels[currentWinner.channel] === currentWinner && !currentWinner.userPaused && currentWinner.focus !== FOCUS_STATES.FOREGROUND) {
      const wasBackground = currentWinner.focus === FOCUS_STATES.BACKGROUND;
      if (currentWinner.abortController.signal.aborted) currentWinner.abortController = new AbortController();
      currentWinner.focus = FOCUS_STATES.FOREGROUND;
      if (wasBackground) safeInvoke(currentWinner.onResume, `${currentWinner.channel}.onResume`, { reason });
      safeInvoke(currentWinner.onFocusChange, `${currentWinner.channel}.onFocusChange`, FOCUS_STATES.FOREGROUND, { reason });
    }
  }

  function release(channel, id = '', { reason = 'released' } = {}) {
    if (!Object.hasOwn(CHANNEL_PRIORITY, channel)) return false;
    const entry = channels[channel];
    if (!entry || (id && entry.id !== id)) return false;

    channels[channel] = null;
    entry.focus = FOCUS_STATES.NONE;
    if (!entry.abortController.signal.aborted) {
      entry.abortController.abort(new Error(`Audio focus released (${reason})`));
    }
    safeInvoke(entry.onFocusChange, `${channel}.onFocusChange`, FOCUS_STATES.NONE, { reason });
    recomputeFocus({ reason });
    return true;
  }

  function acquire(channel, { owner = '', onFocusChange = null, onPreempt: onEntryPreempt = null, onResume = null, onSkip = null } = {}) {
    assertValidChannel(channel);
    const existing = channels[channel];
    if (existing) {
      const wasForeground = existing.focus === FOCUS_STATES.FOREGROUND;
      channels[channel] = null;
      existing.focus = FOCUS_STATES.NONE;
      if (!existing.abortController.signal.aborted) {
        existing.abortController.abort(new Error('Audio focus replaced by newer claim'));
      }
      if (wasForeground) safeInvoke(onPreempt, 'onPreempt', { preemptedChannel: channel, byChannel: channel });
      safeInvoke(existing.onFocusChange, `${channel}.onFocusChange`, FOCUS_STATES.NONE, { reason: 'replaced' });
    }

    const entry = {
      id: `${channel}_${++seq}`,
      channel,
      owner: String(owner || ''),
      focus: FOCUS_STATES.NONE,
      userPaused: false,
      abortController: new AbortController(),
      onFocusChange: typeof onFocusChange === 'function' ? onFocusChange : null,
      onPreempt: typeof onEntryPreempt === 'function' ? onEntryPreempt : null,
      onResume: typeof onResume === 'function' ? onResume : null,
      onSkip: typeof onSkip === 'function' ? onSkip : null,
    };
    channels[channel] = entry;
    recomputeFocus({ reason: 'acquired' });

    return {
      id: entry.id,
      channel,
      owner: entry.owner,
      getFocus: () => (channels[channel]?.id === entry.id ? entry.focus : FOCUS_STATES.NONE),
      getSignal: () => entry.abortController.signal,
      release: (reason = 'released') => release(channel, entry.id, { reason }),
    };
  }

  function getActiveSignal(channel) {
    return Object.hasOwn(CHANNEL_PRIORITY, channel) ? channels[channel]?.abortController.signal || null : null;
  }

  function getForeground() {
    for (const ch of ORDERED_CHANNELS) {
      const entry = channels[ch];
      if (entry && entry.focus === FOCUS_STATES.FOREGROUND) {
        return { channel: entry.channel, owner: entry.owner, id: entry.id };
      }
    }
    return null;
  }

  function getState() {
    return {
      dialog: summarizeEntry(channels[AUDIO_CHANNELS.DIALOG]),
      alert: summarizeEntry(channels[AUDIO_CHANNELS.ALERT]),
      content: summarizeEntry(channels[AUDIO_CHANNELS.CONTENT]),
      foreground: getForeground(),
    };
  }

  function pauseContent({ reason = 'user_pause' } = {}) {
    const entry = channels[AUDIO_CHANNELS.CONTENT];
    if (!entry) return { ok: false, reason: 'no_content' };
    if (entry.userPaused) return { ok: true, owner: entry.owner };
    entry.userPaused = true;
    entry.abortController.abort(new Error(`Content paused (${reason})`));
    entry.abortController = new AbortController();
    entry.focus = FOCUS_STATES.BACKGROUND;
    safeInvoke(onPreempt, 'onPreempt', { preemptedChannel: AUDIO_CHANNELS.CONTENT, byChannel: null });
    safeInvoke(entry.onPreempt, 'content.onPreempt', { reason, byChannel: null, userPaused: true });
    safeInvoke(entry.onFocusChange, 'content.onFocusChange', FOCUS_STATES.BACKGROUND, { reason, userPaused: true });
    return { ok: true, owner: entry.owner };
  }

  function resumeContent({ reason = 'user_resume' } = {}) {
    const entry = channels[AUDIO_CHANNELS.CONTENT];
    if (!entry) return { ok: false, reason: 'no_content' };
    entry.userPaused = false;
    recomputeFocus({ reason });
    return { ok: true, owner: entry.owner, focus: entry.focus };
  }

  function skipContent({ reason = 'user_skip' } = {}) {
    const entry = channels[AUDIO_CHANNELS.CONTENT];
    if (!entry) return { ok: false, reason: 'no_content' };
    entry.abortController.abort(new Error(`Content skipped (${reason})`));
    entry.abortController = new AbortController();
    entry.userPaused = false;
    safeInvoke(onPreempt, 'onPreempt', { preemptedChannel: AUDIO_CHANNELS.CONTENT, byChannel: null });
    recomputeFocus({ reason });
    safeInvoke(entry.onSkip, 'content.onSkip', { reason });
    return { ok: true, owner: entry.owner };
  }

  return { acquire, release, getActiveSignal, getForeground, getState, pauseContent, resumeContent, skipContent };
}
