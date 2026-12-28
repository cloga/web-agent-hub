import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_CHANNELS,
  CHANNEL_PRIORITY,
  FOCUS_STATES,
  createAudioFocusManager,
} from '../src/audioFocus.mjs';

test('exported constants match AVS channel priority contract', () => {
  assert.deepEqual(AUDIO_CHANNELS, {
    DIALOG: 'dialog',
    ALERT: 'alert',
    CONTENT: 'content',
  });
  assert.deepEqual(CHANNEL_PRIORITY, {
    dialog: 100,
    alert: 200,
    content: 300,
  });
  assert.deepEqual(FOCUS_STATES, {
    FOREGROUND: 'foreground',
    BACKGROUND: 'background',
    NONE: 'none',
  });
  assert.ok(CHANNEL_PRIORITY.dialog < CHANNEL_PRIORITY.alert);
  assert.ok(CHANNEL_PRIORITY.alert < CHANNEL_PRIORITY.content);
});

test('content -> dialog preemption -> dialog release auto-resumes content with fresh signal', () => {
  const preempts = [];
  const contentEvents = [];
  const dialogEvents = [];
  const manager = createAudioFocusManager({
    onPreempt: (evt) => preempts.push(evt),
  });

  const content = manager.acquire(AUDIO_CHANNELS.CONTENT, {
    owner: 'werewolf-narrator',
    onFocusChange: (focus, meta) => contentEvents.push({ focus, meta }),
  });

  assert.equal(content.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.deepEqual(manager.getForeground(), {
    channel: 'content',
    owner: 'werewolf-narrator',
    id: content.id,
  });
  const signalBefore = content.getSignal();
  assert.equal(signalBefore.aborted, false);
  assert.equal(manager.getActiveSignal('content'), signalBefore);

  // Dialog acquires: content must transition to background, abort old signal, and trigger onPreempt.
  const dialog = manager.acquire(AUDIO_CHANNELS.DIALOG, {
    owner: 'voice-turn-1',
    onFocusChange: (focus, meta) => dialogEvents.push({ focus, meta }),
  });

  assert.equal(dialog.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(content.getFocus(), FOCUS_STATES.BACKGROUND);
  assert.equal(signalBefore.aborted, true);
  assert.deepEqual(preempts, [{ preemptedChannel: 'content', byChannel: 'dialog' }]);

  const signalWhileBg = content.getSignal();
  assert.notEqual(signalWhileBg, signalBefore);
  assert.equal(signalWhileBg.aborted, false);
  assert.deepEqual(manager.getForeground(), {
    channel: 'dialog',
    owner: 'voice-turn-1',
    id: dialog.id,
  });

  // Dialog releases: content automatically returns to foreground with non-aborted signal.
  assert.equal(dialog.release('turn_complete'), true);
  assert.equal(dialog.getFocus(), FOCUS_STATES.NONE);
  assert.equal(manager.getActiveSignal('dialog'), null);
  assert.equal(content.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(content.getSignal().aborted, false);
  assert.deepEqual(manager.getForeground(), {
    channel: 'content',
    owner: 'werewolf-narrator',
    id: content.id,
  });

  assert.deepEqual(
    contentEvents.map((e) => e.focus),
    ['foreground', 'background', 'foreground'],
  );
  assert.deepEqual(
    dialogEvents.map((e) => e.focus),
    ['foreground', 'none'],
  );
});

test('3-tier priority ordering: dialog > alert > content', () => {
  const preempts = [];
  const manager = createAudioFocusManager({
    onPreempt: (evt) => preempts.push(evt),
  });

  const content = manager.acquire(AUDIO_CHANNELS.CONTENT, { owner: 'music' });
  assert.equal(manager.getForeground()?.channel, 'content');

  const alert = manager.acquire(AUDIO_CHANNELS.ALERT, { owner: 'timer-alarm' });
  assert.equal(manager.getForeground()?.channel, 'alert');
  assert.equal(alert.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(content.getFocus(), FOCUS_STATES.BACKGROUND);

  const dialog = manager.acquire(AUDIO_CHANNELS.DIALOG, { owner: 'user-question' });
  assert.equal(manager.getForeground()?.channel, 'dialog');
  assert.equal(dialog.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(alert.getFocus(), FOCUS_STATES.BACKGROUND);
  assert.equal(content.getFocus(), FOCUS_STATES.BACKGROUND);

  assert.deepEqual(preempts, [
    { preemptedChannel: 'content', byChannel: 'alert' },
    { preemptedChannel: 'alert', byChannel: 'dialog' },
  ]);

  // Releasing dialog hands foreground to alert (not content).
  assert.equal(dialog.release(), true);
  assert.equal(manager.getForeground()?.channel, 'alert');
  assert.equal(alert.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(content.getFocus(), FOCUS_STATES.BACKGROUND);

  // Releasing alert hands foreground back to content.
  assert.equal(alert.release(), true);
  assert.equal(manager.getForeground()?.channel, 'content');
  assert.equal(content.getFocus(), FOCUS_STATES.FOREGROUND);

  // Releasing content leaves no foreground.
  assert.equal(content.release(), true);
  assert.equal(manager.getForeground(), null);
});

test('stale release(channel, oldId) does not release a newer dialog claim', () => {
  const oldEvents = [];
  const newEvents = [];
  const manager = createAudioFocusManager();

  const first = manager.acquire(AUDIO_CHANNELS.DIALOG, {
    owner: 'turn-1',
    onFocusChange: (focus, meta) => oldEvents.push({ focus, meta }),
  });
  const firstSignal = first.getSignal();

  const second = manager.acquire(AUDIO_CHANNELS.DIALOG, {
    owner: 'turn-2',
    onFocusChange: (focus, meta) => newEvents.push({ focus, meta }),
  });

  // First claim was cleanly replaced and aborted.
  assert.equal(firstSignal.aborted, true);
  assert.equal(first.getFocus(), FOCUS_STATES.NONE);
  assert.deepEqual(oldEvents.at(-1), { focus: 'none', meta: { reason: 'replaced' } });
  assert.equal(second.getFocus(), FOCUS_STATES.FOREGROUND);

  // Stale release by first.id or handle.release() must be a no-op.
  assert.equal(manager.release(AUDIO_CHANNELS.DIALOG, first.id), false);
  assert.equal(first.release('late_cleanup'), false);
  assert.equal(second.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(second.getSignal().aborted, false);
  assert.equal(manager.getForeground()?.id, second.id);

  // Releasing with matching id succeeds.
  assert.equal(manager.release(AUDIO_CHANNELS.DIALOG, second.id), true);
  assert.equal(manager.getForeground(), null);
  assert.deepEqual(
    newEvents.map((e) => e.focus),
    ['foreground', 'none'],
  );
});

test('pauseContent prevents auto-resume after dialog release until resumeContent is called', () => {
  const preempts = [];
  const contentEvents = [];
  const manager = createAudioFocusManager({
    onPreempt: (evt) => preempts.push(evt),
  });

  assert.deepEqual(manager.pauseContent(), { ok: false, reason: 'no_content' });
  assert.deepEqual(manager.resumeContent(), { ok: false, reason: 'no_content' });

  const content = manager.acquire(AUDIO_CHANNELS.CONTENT, {
    owner: 'story-player',
    onFocusChange: (focus, meta) => contentEvents.push({ focus, meta }),
  });
  const signal1 = content.getSignal();

  const pauseRes = manager.pauseContent({ reason: 'voice_pause' });
  assert.deepEqual(pauseRes, { ok: true, owner: 'story-player' });
  assert.equal(signal1.aborted, true);
  assert.equal(content.getSignal().aborted, false);
  assert.equal(content.getFocus(), FOCUS_STATES.BACKGROUND);
  assert.equal(manager.getForeground(), null);
  assert.equal(manager.getState().content?.userPaused, true);
  assert.equal(preempts.length, 1);
  assert.deepEqual(contentEvents.at(-1), {
    focus: 'background',
    meta: { reason: 'voice_pause', userPaused: true },
  });

  // Dialog acquires and releases while content is userPaused -> content must NOT auto-resume.
  const dialog = manager.acquire(AUDIO_CHANNELS.DIALOG, { owner: 'turn-2' });
  assert.equal(dialog.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(dialog.release(), true);
  assert.equal(content.getFocus(), FOCUS_STATES.BACKGROUND);
  assert.equal(manager.getForeground(), null);

  // Calling resumeContent while dialog is active keeps content in background until dialog releases.
  const dialog2 = manager.acquire(AUDIO_CHANNELS.DIALOG, { owner: 'turn-3' });
  const resumeWhileBusy = manager.resumeContent({ reason: 'voice_resume' });
  assert.deepEqual(resumeWhileBusy, {
    ok: true,
    owner: 'story-player',
    focus: FOCUS_STATES.BACKGROUND,
  });
  assert.equal(manager.getState().content?.userPaused, false);

  assert.equal(dialog2.release(), true);
  assert.equal(content.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(content.getSignal().aborted, false);
  assert.equal(manager.getForeground()?.owner, 'story-player');
});

test('skipContent aborts current signal, invokes onSkip, and returns no_content when idle', () => {
  const preempts = [];
  const skipCalls = [];
  const manager = createAudioFocusManager({
    onPreempt: (evt) => preempts.push(evt),
  });

  assert.deepEqual(manager.skipContent(), { ok: false, reason: 'no_content' });

  const content = manager.acquire(AUDIO_CHANNELS.CONTENT, {
    owner: 'podcast',
    onSkip: (meta) => skipCalls.push(meta),
  });
  const signal1 = content.getSignal();

  // Pause first, then skip -> should clear userPaused, abort signal, fire onPreempt & onSkip, and restore foreground.
  manager.pauseContent();
  const signalAfterPause = content.getSignal();
  assert.equal(signal1.aborted, true);
  assert.equal(signalAfterPause.aborted, false);

  const skipRes = manager.skipContent({ reason: 'voice_next' });
  assert.deepEqual(skipRes, { ok: true, owner: 'podcast' });
  assert.equal(signalAfterPause.aborted, true);
  assert.equal(content.getSignal().aborted, false);
  assert.equal(manager.getState().content?.userPaused, false);
  assert.equal(content.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.deepEqual(skipCalls, [{ reason: 'voice_next' }]);
  assert.equal(preempts.length, 2);
});

test('invalid channel throws and faulty callbacks do not break focus transitions', () => {
  const warnings = [];
  const manager = createAudioFocusManager({
    onPreempt: () => {
      throw new Error('preempt boom');
    },
    logger: { warn: (...args) => warnings.push(args) },
  });

  assert.throws(() => manager.acquire('unknown'), RangeError);
  assert.equal(manager.release('unknown'), false);
  assert.equal(manager.getActiveSignal('unknown'), null);

  const content = manager.acquire(AUDIO_CHANNELS.CONTENT, {
    owner: 'flaky',
    onFocusChange: () => {
      throw new Error('focus boom');
    },
    onSkip: () => {
      throw new Error('skip boom');
    },
  });
  const dialog = manager.acquire(AUDIO_CHANNELS.DIALOG, { owner: 'stable' });
  assert.equal(dialog.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(content.getFocus(), FOCUS_STATES.BACKGROUND);
  assert.deepEqual(manager.skipContent(), { ok: true, owner: 'flaky' });
  assert.ok(warnings.length >= 3);
});

test('re-entrant release inside onPreempt does not promote stale winner', () => {
  const dialogEvents = [];
  const contentEvents = [];
  const manager = createAudioFocusManager({
    onPreempt: ({ byChannel }) => {
      if (byChannel === AUDIO_CHANNELS.DIALOG) {
        manager.release(AUDIO_CHANNELS.DIALOG, '', { reason: 'reentrant_cancel' });
      }
    },
  });
  const content = manager.acquire(AUDIO_CHANNELS.CONTENT, {
    owner: 'werewolf',
    onFocusChange: (focus) => contentEvents.push(focus),
  });
  const dialogHandle = manager.acquire(AUDIO_CHANNELS.DIALOG, {
    owner: 'transient-dialog',
    onFocusChange: (focus) => dialogEvents.push(focus),
  });
  assert.equal(dialogHandle.getFocus(), FOCUS_STATES.NONE);
  assert.equal(dialogEvents.includes(FOCUS_STATES.FOREGROUND), false);
  assert.equal(content.getFocus(), FOCUS_STATES.FOREGROUND);
  assert.equal(contentEvents.at(-1), FOCUS_STATES.FOREGROUND);
});
