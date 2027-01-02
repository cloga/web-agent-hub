import { isContinuousListen } from './playbackBargeIn.mjs';

// Precedence over continuation/game input is broader than authorization to mutate state.
export function isEnteringPassiveListenMode({ command, action }) {
  return command === 'listen_mode' && ['quiet_lock', 'passive', 'standby'].includes(action);
}

function requiresCleanSpeaker({ command, type, action }) {
  return command === 'stop_speaking'
    || isEnteringPassiveListenMode({ command, action })
    || (command === 'rover' && ['drive', 'speed', 'light'].includes(action))
    || (type === 'power' && (action === 'sleep' || action?.startsWith('power_off_')))
    || (type === 'voiceprint' && ['clear', 'gate'].includes(action));
}

export function isPreemptingCommand(cmd) {
  const { matched, command, type, action } = cmd;
  return matched && (requiresCleanSpeaker(cmd) || type === 'power' || ['vision_watch', 'set_volume', 'rover'].includes(command)
    || (['werewolf_control', 'game_companion', 'music'].includes(command) && action === 'stop')
    || (command === 'media' && ['pause', 'skip'].includes(action)));
}

export function isResidualNoise(audio) {
  const raw = audio?.rawRmsDb ?? audio?.preDenoiseRmsDb;
  const clean = audio?.denoisedRmsDb ?? audio?.postDenoiseRmsDb;
  return (Number.isFinite(raw) && raw <= -34)
    || (Number.isFinite(clean) && (clean <= -36 || (clean <= -33 && audio?.denoiseAttenuationDb >= 8)));
}

export function requiresFinalShortCommandEvidence(cmd, transcript) {
  return (['quiet_lock', 'standby'].includes(cmd.action) || cmd.command === 'stop_speaking')
    && /^\p{Script=Han}{1,2}$/u.test(transcript.replace(/[\s\p{P}\p{S}]/gu, ''));
}

// Return a diagnostic code on rejection, otherwise allow normal Layer-1 handling.
export function evaluatePreemptingCommandGate(cmd, { transcript = '', audio, speakerProfiles, speakerMatch, speakerCount }) {
  if (!cmd.matched || !requiresCleanSpeaker(cmd)) return '';
  if (requiresFinalShortCommandEvidence(cmd, transcript) && isResidualNoise(audio)) {
    return 'short_command_residual_noise';
  }
  const info = speakerProfiles?.getInfo?.();
  const count = info?.profileCount ?? speakerProfiles?.listProfiles?.()?.length ?? 0;
  if (!(count > 0) || (info?.gatePolicy ?? speakerProfiles?.getGatePolicy?.()) === 'off') return '';
  if (speakerMatch?.sticky) return 'sticky_speaker';
  if (speakerMatch?.multiSpeaker || speakerCount > 1) return 'multi_speaker';
  if (speakerMatch?.matched !== true || speakerMatch.shouldDrop || speakerMatch.reason !== 'matched') {
    return `unclean_voiceprint:${speakerMatch?.reason || 'missing_match'}`;
  }
  const ownerId = String(info?.ownerProfileId || '').trim();
  if (ownerId && (speakerMatch.profileId || speakerMatch.evidence?.profileId) !== ownerId) return 'owner_mismatch';
  return '';
}

export function finishRejectedCommand(reason, { device, entryListenState, logTrace, resetIfOwner, resumeAutoListening, hardwareCtrl }) {
  logTrace('layer1_gate_dropped', reason);
  resetIfOwner();
  const passive = entryListenState === 'passive';
  if (isContinuousListen(device.mode) && device.conn.readyState === 'open') {
    resumeAutoListening(device, { feedbackState: passive ? 'passive' : 'listening' });
  } else {
    hardwareCtrl.setFeedbackState(device, passive ? 'passive' : 'idle');
  }
}
