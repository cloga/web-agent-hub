import { stopVoiceContent } from './musicOutputControl.mjs';
import { isContinuousListen } from './playbackBargeIn.mjs';
import { formatSilentStatusSummary, STANDBY_BUBBLE } from './turnTrace.mjs';

function resumePassiveListening(device, resumeAutoListening, hardwareCtrl, setIdle) {
  if (isContinuousListen(device?.mode) && device?.conn?.readyState === 'open' && typeof resumeAutoListening === 'function') {
    resumeAutoListening(device, { feedbackState: 'passive' });
  } else if (typeof hardwareCtrl?.setFeedbackState === 'function') {
    hardwareCtrl.setFeedbackState(device, 'passive');
  } else {
    setIdle?.();
  }
}

export async function executeListenModeVoiceCommand({ action }, {
  device, listenMode, ambientGate, musicOutput, audioFocus, hardwareCtrl,
  speakToDevice, resumeAutoListening, signal, stage, sessionRouter, setIdle, logger,
}) {
  const showMode = (author, text) => {
    hardwareCtrl?.showScreenBubble?.(device, text);
    stage?.updateSubtitle?.({ author, text, emotion: 'neutral', session: sessionRouter?.getActiveSession?.() });
  };
  if (action === 'quiet_lock') {
    await stopVoiceContent(musicOutput, audioFocus, 'pause', logger);
    if (signal?.aborted) return true;
    hardwareCtrl?.stopPulse?.(device);
    if (typeof listenMode?.enterQuietLock === 'function') listenMode.enterQuietLock(device?.id, 'quiet_lock');
    else listenMode?.enterPassive?.(device?.id, 'quiet_lock', { quietUntilWake: true });
    ambientGate?.recordQuietLock?.(device?.id);
    resumePassiveListening(device, resumeAutoListening, hardwareCtrl, setIdle);
    showMode('StackChan (旁听)', '已静音旁听 · 叫小智唤醒');
    return true;
  }
  if (action === 'standby' || action === 'passive') {
    const standby = action === 'standby';
    if (standby) {
      if (typeof listenMode?.enterStandby === 'function') listenMode.enterStandby(device?.id, 'voice_standby');
      else listenMode?.enterPassive?.(device?.id, 'voice_standby', { quietUntilWake: true });
    } else {
      listenMode?.enterPassive?.(device?.id, 'voice_command');
    }
    await speakToDevice(device, standby ? '好的，我先进入待机，有事叫你好小智就行。' : '好，我先旁听不插嘴，叫我再聊。', {
      emotion: 'happy', signal, postState: 'passive',
    });
    if (signal?.aborted) return true;
    resumePassiveListening(device, resumeAutoListening, hardwareCtrl);
    if (standby) showMode('StackChan (待机)', STANDBY_BUBBLE);
    return true;
  }
  if (action === 'active') {
    listenMode?.enterActive?.(device?.id, 'voice_command');
    await speakToDevice(device, '好嘞，我回来了，你说吧。', { emotion: 'happy', signal });
    return true;
  }
  return false;
}

export function showSilentListenCue(kind, { isPassive = false, reason = '', silentReason = '' }, {
  device, listenState, speakerMatch, explicitStop, inlineText, resumeAutoListening, hardwareCtrl, stage, sessionRouter,
}) {
  const mode = listenState?.mode || 'ambient';
  const standby = listenState?.standby || listenState?.passiveReason === 'voice_standby';
  const passive = isPassive || kind === 'passive_skip' || mode === 'passive';
  const summary = formatSilentStatusSummary({
    kind, reason, silentReason, listenState: mode, speakerName: speakerMatch?.speakerName || '',
    speakerScore: speakerMatch?.score, isPassive: passive, standby,
  });
  // A device-supplied final transcript is a completed capture, not a request to stop standby.
  if (isContinuousListen(device.mode) && (!explicitStop || (standby && inlineText)) && device.conn.readyState === 'open') {
    resumeAutoListening(device, { feedbackState: passive ? 'passive' : 'silent' });
  } else {
    hardwareCtrl.setFeedbackState(device, passive ? 'passive' : 'idle');
  }
  hardwareCtrl.showScreenBubble?.(device, summary.bubble);
  stage?.updateSubtitle?.({
    author: standby ? 'StackChan (待机)' : 'StackChan (旁听)', text: summary.detail,
    emotion: 'neutral', session: sessionRouter.getActiveSession(),
  });
}
