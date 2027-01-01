import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { redactLogText } from './logRing.mjs';
import { stripWakeWordPrefix } from './smartSpeakerCommands.mjs';
import { extractSpokenSentences, splitCompletedStreamingSentences, stripAlreadySpokenPrefix } from './spokenFilter.mjs';
import { stripStumpedMarkers } from './stumpedReaction.mjs';
import { compactDisconnectAttribution, isBareWakeWord, isExplicitWakeOrDirectCall, normalizeWakePrefix, parseAgentReplyDirective } from './turnTrace.mjs';
import { joinContinuationTranscript } from './vad.mjs';

const MAX_DEVICES = 64;
const DISCONNECTS = new Set(['device_disconnected', 'local_ping_timeout', 'remote_eof']);
const INTERRUPTIONS = new Set(['thinking_barge_in', 'voice_barge_in', 'listen_start']);
const DROPPED = new Set(['empty_asr', 'noise_filtered', 'voiceprint_dropped', 'ambient_drop', 'ambient_defer',
  'passive_skip', 'layer1_gate_dropped', 'silent', 'asr_error']);
const MAX_RESUMES = 8;
const OFF = /^(?:false|off|no|0)$/i;
const bounded = (v, fallback, min, max) => v == null || v === '' || !Number.isFinite(Number(v))
  ? fallback : Math.min(max, Math.max(min, Math.floor(Number(v))));

export function resolvePendingTurnOptions(options = {}, env = process.env) {
  const stateFile = String(options.stateFile ?? env.STACKCHAN_PENDING_TURN_STATE_FILE ?? '').trim();
  return {
    enabled: !OFF.test(String(options.enabled ?? env.STACKCHAN_PENDING_TURN_RECOVERY ?? true).trim()),
    ttlMs: bounded(options.ttlMs ?? env.STACKCHAN_PENDING_TURN_TTL_MS, 120_000, 30_000, 300_000),
    reconnectAutoResumeDelayMs: bounded(options.reconnectAutoResumeDelayMs ?? env.STACKCHAN_PENDING_TURN_RECONNECT_DELAY_MS, 3_000, 0, 300_000),
    stateFile: OFF.test(stateFile) ? '' : stateFile,
  };
}

function isPendingRecall(text) {
  const clean = stripWakeWordPrefix(normalizeWakePrefix(String(text || '').trim()));
  const cue = /(?:请你?)?(?:你?刚才(?:说了?什么|怎么没回|那个)|(?:继续|接着)说|还没说完|please continue|continue speaking)[呢吗呀吧啊]*$/iu.exec(clean);
  return Boolean(cue && (!cue.index || isBareWakeWord(clean.slice(0, cue.index))));
}

export function isPendingRecallAlias(text, cmd, musicActive) {
  return isPendingRecall(text) && ((!cmd.matched && !cmd.command) || cmd.command === 'repeat_last'
    || (cmd.command === 'media' && cmd.action === 'resume' && !musicActive));
}

function explicitRequest(text) {
  return isExplicitWakeOrDirectCall(text) || /^(?:新问题|换个问题|new (?:topic|request)\b)/iu.test(text);
}

function relatedFollowUp(pending, { transcript = '', speakerMatched, speakerName = '', multiSpeaker }) {
  if (!transcript || transcript.length > 40 || explicitRequest(transcript)) return false;
  if (multiSpeaker || !speakerName || !speakerMatched || !pending.speakerMatched || speakerName !== pending.speakerName) return false;
  return /^(?:那.{1,12}呢|还有|以及|再加上|也包括|补充|关于刚才|and\b|also\b|what about\b|including\b)/iu.test(transcript)
    || /[，,、：:]$/u.test(pending.transcript);
}

const fingerprint = (s) => createHash('sha256').update(s.replace(/[\p{P}\s]/gu, '').toLowerCase()).digest('hex');
const sentences = (chunks) => chunks.flatMap((c) => extractSpokenSentences(stripStumpedMarkers(c)).sentences);

// Match both the original prefix and individual repeated sentences. Persist only
// fingerprints so an unfinished retry after restart need not store spoken text.
export function unspokenText(reply, { spokenChunks, heard = [] }) {
  const { text } = extractSpokenSentences(reply);
  if (!spokenChunks.length && !heard.length) return text;
  const delivered = sentences(spokenChunks);
  let rest = text;
  for (const sentence of delivered) {
    rest = sentence.length < 6 && rest.startsWith(sentence)
      ? rest.slice(sentence.length).trim() : stripAlreadySpokenPrefix(rest, [sentence]);
  }
  const excluded = new Set([...heard, ...delivered.map(fingerprint)]);
  return extractSpokenSentences(rest).sentences.filter((s) => !excluded.has(fingerprint(s))).join(' ');
}

export async function speakPendingRemainder(device, text, { speakToDevice, signal, listenMode, logTrace, agentTrace }) {
  agentTrace.reply = text;
  agentTrace.replyReady = true;
  device.remainderOwner = device.activeTurnAbort;
  try {
    await speakToDevice(device, text, { emotion: 'happy', signal, agentTrace });
  } finally {
    if (device.remainderOwner?.signal === signal) device.remainderOwner = null;
  }
  if (signal.aborted) return;
  device.lastAssistantReply = text;
  listenMode?.markReplied?.(device.id);
  logTrace('replied', 'pending_remainder', { dispatched: false, spoken: text });
}

const clipped = (v, n) => typeof v === 'string' ? redactLogText(v, n) : '';
const SENSITIVE = /(?:\b(?:authorization|password|token|secret|api[_-]?key)\s*[:=]|\b(?:bearer|basic)\s+|密码|密钥|验证码)/iu;
// Allowlist disk fields: never serialize the live turn, its audio, or delivered reply.
function snapshot(p) {
  return {
    deviceId: clipped(p.deviceId, 160), sessionId: clipped(p.sessionId, 160), turnId: clipped(p.turnId, 160),
    speakerName: clipped(p.speakerName, 60), speakerMatched: p.speakerMatched === true,
    abortReason: p.abortReason, createdAtMs: p.createdAtMs, expiresAtMs: p.expiresAtMs,
    ...compactDisconnectAttribution(p.disconnectCode, p.disconnectInitiator),
    transcript: clipped(p.transcript, 1200), remainingReplyText: clipped(p.remainingReplyText, 1200),
    heard: Array.isArray(p.heard) ? p.heard.filter((s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)).slice(0, 32) : [],
    hadPartialReply: Boolean(p.hadPartialReply), recoveryAttempts: p.recoveryAttempts,
  };
}

export function createPendingTurnRecovery(options = {}) {
  const { enabled, ttlMs, reconnectAutoResumeDelayMs, stateFile } = resolvePendingTurnOptions(options);
  const { turnTrace, listenMode, getSessionId, isBusy, onResume, logger } = options;
  const slots = new Map();
  let closed = false;

  function persist() {
    if (!stateFile) return true;
    const tmp = `${stateFile}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
      const entries = Array.from(slots.values(), ({ entry }) => snapshot(entry))
        .filter((p) => !Object.values(p).some((v) => typeof v === 'string' && SENSITIVE.test(v)));
      fs.writeFileSync(tmp, JSON.stringify(entries), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, stateFile);
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* no temporary file */ }
      logger?.warn?.('[pending-turn] state write failed');
      return false;
    }
  }

  function describe(p, action, reason) {
    return { action, reason, ageMs: Math.max(0, Date.now() - p.createdAtMs), hadPartialReply: p.hadPartialReply,
      ...compactDisconnectAttribution(p.disconnectCode, p.disconnectInitiator) };
  }

  function remove(slot) {
    clearTimeout(slot.expiry);
    clearTimeout(slot.resume);
    slots.delete(slot.entry.deviceId);
    return persist();
  }

  function retire(slot, action, reason) {
    const { deviceId, sessionId, turnId } = slot.entry;
    if (slots.get(deviceId) !== slot) return;
    remove(slot);
    turnTrace?.record?.({ deviceId, sessionId, turnId, decision: 'pending_recovery', decisionReason: reason,
      pendingRecovery: describe(slot.entry, action, reason) });
  }

  function install(entry) {
    const old = slots.get(entry.deviceId);
    if (old) retire(old, 'discarded', 'pending_superseded_new_topic');
    if (slots.size >= MAX_DEVICES) retire(slots.values().next().value, 'discarded', 'pending_capacity');
    const slot = { entry };
    slots.set(entry.deviceId, slot);
    slot.expiry = setTimeout(() => retire(slot, 'expired', 'pending_expired_ttl'), entry.expiresAtMs - Date.now() + 1);
    slot.expiry.unref?.();
  }

  if (enabled && stateFile) {
    try {
      const records = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      for (const raw of records.slice(-MAX_DEVICES)) {
        if (!raw || !Number.isInteger(raw.recoveryAttempts) || raw.recoveryAttempts < 0 || raw.recoveryAttempts >= MAX_RESUMES
          || !Number.isFinite(raw.createdAtMs) || raw.createdAtMs > Date.now() || !Number.isFinite(raw.expiresAtMs)
          || !(raw.abortReason === 'device_disconnected' || INTERRUPTIONS.has(raw.abortReason))) continue;
        const p = snapshot(raw);
        if (p.recoveryAttempts && (!p.remainingReplyText || p.abortReason === 'device_disconnected')) continue;
        p.expiresAtMs = Math.min(p.expiresAtMs, p.createdAtMs + ttlMs);
        if (p.deviceId && p.sessionId && p.transcript && Date.now() <= p.expiresAtMs) install({ ...p, replyText: '', spokenChunks: [] });
      }
      persist();
    } catch (err) {
      if (err.code !== 'ENOENT') logger?.warn?.('[pending-turn] invalid or unreadable state');
    }
  }

  function savePending(input) {
    const { deviceId, sessionId, turnId = '', speakerName = '', spokenChunks = [], previous, device } = input;
    const speakerMatched = input.speakerMatched === true && !input.multiSpeaker;
    const abortReason = DISCONNECTS.has(input.abortReason) ? 'device_disconnected' : input.abortReason;
    const transcript = clipped(input.transcript, 1200);
    const recoveryAttempts = previous?.recoveryAttempts ?? input.recoveryAttempts ?? 0;
    if (!enabled || closed || !deviceId || !sessionId || !transcript || input.completed || recoveryAttempts >= MAX_RESUMES
      || !(input.gatesPassed || input.dispatched) || !(abortReason === 'device_disconnected' || INTERRUPTIONS.has(abortReason))) return null;
    if (previous && (previous.deviceId !== deviceId || previous.sessionId !== sessionId || Date.now() >= previous.expiresAtMs)) return null;
    // An unconfirmed incoming turn may itself be interrupted before the agent returns [SILENT].
    if (device && input.provisional && slots.get(deviceId) === input.provisional && !spokenChunks.length && !input.replyReady) {
      finishIncoming(device, input.provisional, 'empty_asr');
      return null;
    }
    const directive = parseAgentReplyDirective(stripStumpedMarkers(input.replyText));
    if (directive.silent) return null;
    // Deltas are drafts until the Hub final arrives. Keep only complete sentences
    // from a stream that actually started playback, never a trailing fragment.
    const final = input.replyReady !== false;
    const replyText = final ? directive.spokenText : spokenChunks.length
      ? splitCompletedStreamingSentences(`${directive.spokenText} `).readyRaw.trim() : '';
    const heard = previous?.heard ?? [];
    const remainingReplyText = unspokenText(replyText, { spokenChunks, heard });
    if (final && spokenChunks.length && !remainingReplyText) return null;
    // Only the first claim can dispatch an agent turn or recover a disconnect.
    if (recoveryAttempts && (!remainingReplyText || abortReason === 'device_disconnected')) return null;
    const createdAtMs = previous?.createdAtMs ?? Date.now();
    const entry = { deviceId, sessionId, turnId, transcript, speakerName: previous?.speakerName ?? speakerName,
      speakerMatched: previous?.speakerMatched ?? speakerMatched, abortReason,
      ...(abortReason === 'device_disconnected'
        ? compactDisconnectAttribution(input.disconnect?.closeCode, input.disconnect?.closeInitiator) : {}),
      createdAtMs, expiresAtMs: previous?.expiresAtMs ?? createdAtMs + ttlMs, replyText, spokenChunks: [...spokenChunks],
      remainingReplyText, heard: [...heard, ...sentences(spokenChunks).map(fingerprint)],
      hadPartialReply: Boolean(previous?.hadPartialReply || spokenChunks.length), recoveryAttempts };
    install(entry);
    persist();
    if (device && INTERRUPTIONS.has(abortReason)) schedule(device, slots.get(deviceId), 500, 'resumed_barge_in', abortReason);
    return describe(entry, 'created', abortReason);
  }

  function current(deviceId, sessionId) {
    const slot = slots.get(deviceId);
    if (!slot) return null;
    if (Date.now() > slot.entry.expiresAtMs) retire(slot, 'expired', 'pending_expired_ttl');
    else if (slot.entry.sessionId !== sessionId) retire(slot, 'expired', 'pending_session_changed');
    else return slot;
    return null;
  }

  // Remove before any asynchronous dispatch. Only a claimed attempt can enter
  // the recovery path, never device-supplied JSON or a later timer for this id.
  function claim(slot, action, reason) {
    const p = slot.entry;
    if (slots.get(p.deviceId) !== slot || p.recoveryAttempts >= MAX_RESUMES || !remove(slot)) return null;
    p.recoveryAttempts++;
    return { pending: p, trace: describe(p, action, reason) };
  }

  function resolveIncomingAgainstPending(input) {
    const slot = current(input.deviceId, input.sessionId);
    if (!slot) return { action: 'none' };
    const p = slot.entry;
    if (!input.command && isPendingRecall(input.transcript)) {
      const attempt = claim(slot, 'resumed_recall', 'pending_recall');
      return attempt ? { action: 'replay_pending', ...attempt } : { action: 'none' };
    } else if (!input.command && p.abortReason === 'device_disconnected' && relatedFollowUp(p, input)) {
      const attempt = claim(slot, 'merged', 'pending_related_follow_up');
      return attempt ? { action: 'merge', transcript: joinContinuationTranscript(p.transcript, input.transcript), ...attempt } : { action: 'none' };
    } else if (!input.command && INTERRUPTIONS.has(p.abortReason) && input.awaitAgent && !explicitRequest(input.transcript)) {
      // A gate pass is provisional: the agent may still classify this as background speech.
      return { action: 'none' };
    }
    remove(slot);
    return { action: 'discard', trace: describe(p, 'discarded', input.command ? 'pending_superseded_command' : 'pending_superseded_new_topic') };
  }

  function quiet(device) {
    const state = listenMode?.getState?.(device.id);
    return state?.mode === 'passive' || state?.quietUntilWake || state?.mode === 'quiet_lock';
  }

  function schedule(device, slot, delay, action, reason) {
    clearTimeout(slot.resume);
    slot.resume = setTimeout(() => {
      if (slots.get(device.id) !== slot || !current(device.id, getSessionId())) return;
      if (device.conn?.readyState !== 'open' || quiet(device)) return;
      if (device.activeTurnAbort || device.continuationWatch || device.continuationPrefix || device.bargeInProbe
        || device.replyPlayback || device.activeStreamSpeaker || device._speakingNow || device.sleepTransition
        || (device.listening && (device.mode === 'manual' || device.vad?.hasSpeech?.())) || isBusy?.(device)) {
        const backoff = Math.min(2000, Math.max(250, delay * 2));
        if (Date.now() + backoff < slot.entry.expiresAtMs) schedule(device, slot, backoff, action, reason);
        return;
      }
      const attempt = claim(slot, action, reason);
      if (attempt) void Promise.resolve(onResume(device, attempt)).catch(() => logger?.warn?.('[pending-turn] resume failed'));
    }, delay);
    slot.resume.unref?.();
  }

  function onHello(device) {
    if (!slots.has(device.id)) return;
    const slot = current(device.id, getSessionId());
    if (slot && reconnectAutoResumeDelayMs > 0) {
      schedule(device, slot, reconnectAutoResumeDelayMs, 'resumed_reconnect', 'pending_reconnected');
    }
  }

  function onDisconnect(device) {
    const slot = slots.get(device.id);
    if (!slot) return;
    clearTimeout(slot.resume);
    if (quiet(device)) retire(slot, 'discarded', 'pending_superseded_command');
  }

  function beginIncoming(device) {
    if (!slots.has(device.id)) return null;
    const slot = current(device.id, getSessionId());
    if (!slot) return null;
    // Keep the retry armed if this incoming turn is itself aborted before a decision.
    if (slot.entry.abortReason === 'device_disconnected') clearTimeout(slot.resume);
    return slot;
  }

  function finishIncoming(device, slot, decision) {
    if (!slot || slots.get(device.id) !== slot || !INTERRUPTIONS.has(slot.entry.abortReason)) return;
    if (DROPPED.has(decision)) {
      schedule(device, slot, 500, 'resumed_barge_in', decision);
    } else if (decision === 'replied' || decision === 'backgrounded' || decision === 'agent_incomplete' || decision === 'turn_error') {
      remove(slot);
      return describe(slot.entry, 'discarded', 'pending_superseded_new_topic');
    }
  }

  function close() {
    closed = true;
    for (const slot of slots.values()) { clearTimeout(slot.expiry); clearTimeout(slot.resume); }
    slots.clear();
  }

  return { enabled, savePending, resolveIncomingAgainstPending, onHello, onDisconnect, beginIncoming, finishIncoming, close,
    isQueued: (slot) => Boolean(slot && slots.get(slot.entry.deviceId) === slot),
    onAbort(device) {
      const slot = slots.get(device.id);
      if (slot) retire(slot, 'discarded', 'pending_superseded_command');
    },
    onNoSpeech: (device) => finishIncoming(device, slots.get(device.id), 'empty_asr') };
}
