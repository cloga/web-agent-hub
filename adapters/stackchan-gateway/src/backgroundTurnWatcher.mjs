import { parseAgentReplyDirective } from './turnTrace.mjs';
import { stripStumpedMarkers } from './stumpedReaction.mjs';
import { extractSpokenSentences } from './spokenFilter.mjs';

export const BACKGROUND_HANDOFF_PHRASE = '正在后台帮你查，查好后我会主动告诉你。';
export const BACKGROUND_ANNOUNCE_PREFIX = '刚才查的事情有结果了：';
export const DEFAULT_BG_POLL_INTERVAL_MS = 3000;
export const DEFAULT_BG_MAX_WAIT_MS = 10 * 60 * 1000;
export const DEFAULT_BG_MAX_PENDING_PER_DEVICE = 3;

export function backgroundTurnOptions({ backgroundTurnWatcher, voiceBgHandoffMs, transcript, device, disarmOwnWatch, onTracked }) {
  if (!backgroundTurnWatcher?.track) return {};
  const synchronous = /waitForReply\s*=\s*true|同步(?:等待|回复)|(?:不要|别|不许)转(?:到)?后台|(?:等到|等你|等着)(?:查完|查好|出结果)|当场(?:回答|回复)/i.test(transcript);
  return {
    voiceBgHandoffMs: synchronous ? 0 : voiceBgHandoffMs,
    onBackgroundTimeout({ deviceId, sessionId, turnId }) {
      if (!backgroundTurnWatcher.track({ deviceId, sessionId, turnId })) return false;
      // An interruption of the notice must not stop the now background-owned turn.
      disarmOwnWatch();
      device.activeTurnId = '';
      device.activeTurnSessionId = '';
      onTracked?.();
      return true;
    },
  };
}

export async function handleUnansweredTurn({
  reply, sessionId, turnId, device, signal, speaker, onBackgroundTimeout, beforeSpeech, stage, sessionRouter, speakToDevice,
}) {
  await speaker.abort();
  if (signal?.aborted || speaker.hasSentReplyAudio()) return false;
  const eligible = reply.status === 'background_handoff' || reply.status === 'timeout';
  const handedOff = eligible && Boolean(onBackgroundTimeout?.({ sessionId, turnId, deviceId: device?.id || '', reply }));
  await beforeSpeech?.();
  if (!signal?.aborted) {
    if (handedOff) {
      stage?.updateSubtitle?.({ author: 'StackChan', text: BACKGROUND_HANDOFF_PHRASE, emotion: 'neutral', session: sessionRouter?.getActiveSession?.() });
      await speakToDevice(device, BACKGROUND_HANDOFF_PHRASE, { emotion: 'neutral', signal });
    } else {
      const interrupted = reply.status === 'failed' && /\bdisposed\b|\brestarted\b|\breload/i.test(reply.content || '');
      const phrase = interrupted
        ? '刚才后台刚好切了一下版本，这条没来得及答完，你再说一遍就行。'
        : '抱歉，助手暂时没有返回结果。';
      await speakToDevice(device, phrase, { emotion: 'sad', signal });
    }
  }
  return handedOff;
}

export function isDeviceIdleForAnnouncement(device, listenMode = null) {
  if (!device || device.conn?.readyState !== 'open') return false;
  const state = listenMode?.getState?.(device.id);
  if (state?.mode === 'passive' || state?.mode === 'quiet_lock' || state?.quietUntilWake) return false;
  if (device.activeTurnAbort || device._speakingNow || device.replyPlayback || device.sleepTransition) return false;
  if (device.activeStreamSpeaker || device.continuationWatch || device.continuationPrefix || device.bargeInProbe) return false;
  if (device.vad?.hasSpeech?.()) return false;
  const isContinuous = device.mode === 'auto' || device.mode === 'realtime';
  if (device.listening && !isContinuous) return false;
  return true;
}

const CALLBACK_CARD_HEADER = /^\*\*(?:✅|⚠️) (?:Chief 交接(?:已完成|执行失败)|后台深度研究(?:已完成|未完成))\*\*[^\n]*(?:\n- \*\*(?:事项|主题)\*\*[：:][^\n]*)?/u;

export function buildBackgroundAnnouncement(rawContent, { maxChars = 160, callback = false } = {}) {
  const text = stripStumpedMarkers(rawContent).trim();
  const answer = text.replace(CALLBACK_CARD_HEADER, '').trim();
  const directive = parseAgentReplyDirective(answer);
  if (directive.silent) return '';
  if (!directive.spokenText) return '';
  const extracted = extractSpokenSentences(directive.spokenText, { maxSentences: 3, maxChars });
  const spoken = String(extracted?.text || '').trim();
  if (!spoken) return '';
  return callback || answer !== text ? spoken : `${BACKGROUND_ANNOUNCE_PREFIX}${spoken}`;
}

function isAnnounceableCallback(msg) {
  if (msg?.hidden || msg?.meta?.highPrivacy === true || String(msg?.role || '').toLowerCase() !== 'assistant') return false;
  const id = String(msg.messageId || '');
  const meta = msg.meta;
  if (id.startsWith('m_chh_cb_') || meta?.chiefCallback === true) {
    return id.startsWith('m_chh_cb_') && meta?.chiefCallback === true
      && meta.scope === 'readonly' && meta.highPrivacy === false
      && typeof meta.handoffTurnId === 'string' && Boolean(meta.handoffTurnId.trim());
  }
  return id.startsWith('cb_vbr_');
}

function findTerminalBackgroundReply(messages, turnId) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const msgTurnId = msg.turnId || msg.meta?.turnId || '';
    if (turnId && msgTurnId !== turnId) continue;
    const role = String(msg.role || '').toLowerCase();
    if (role !== 'assistant' && role !== 'system') continue;
    const status = String(msg.status || '').toLowerCase();
    const type = String(msg.type || '').toLowerCase();
    if (status === 'failed' || status === 'error' || status === 'aborted' || type === 'error' || type === 'turn.error' || msg.error === true) {
      return { status: 'failed', content: String(msg.content || '') };
    }
    if (status === 'streaming' || status === 'pending' || status === 'running' || msg.streaming === true) continue;
    if (status === 'completed' || status === 'done' || role === 'assistant') {
      return { status: 'completed', content: String(msg.content || '') };
    }
  }
  return null;
}

function delivered(receipt) {
  if (!receipt || receipt.ok === false || receipt.preempted || receipt.deduplicated || receipt.skipped
      || receipt.aborted || receipt.deviceCount === 0) return false;
  if (receipt.sentPackets != null) return receipt.sentPackets > 0;
  return receipt.ok === true && receipt.spokenSentences !== 0;
}

export function createBackgroundTurnWatcher({
  hubClient = null,
  devices = null,
  listenMode = null,
  speak = null,
  stage = null,
  sessionRouter = null,
  resumeAutoListening = null,
  pollIntervalMs = DEFAULT_BG_POLL_INTERVAL_MS,
  maxWaitMs = DEFAULT_BG_MAX_WAIT_MS,
  maxPendingPerDevice = DEFAULT_BG_MAX_PENDING_PER_DEVICE,
  nowImpl = Date.now,
  logger = console,
} = {}) {
  const interval = Math.max(50, Math.round(Number(pollIntervalMs) || DEFAULT_BG_POLL_INTERVAL_MS));
  const waitCapMs = Math.max(1000, Math.round(Number(maxWaitMs) || DEFAULT_BG_MAX_WAIT_MS));
  const perDeviceCap = Math.max(1, Math.min(10, Math.floor(Number(maxPendingPerDevice) || DEFAULT_BG_MAX_PENDING_PER_DEVICE)));

  const items = new Map();
  const researchWatches = new Map();
  const announced = new Set(); // Only turn IDs, never device identifiers, transcripts or replies.
  const stopController = new AbortController();
  let timer = null;
  let ticking = false;
  let stopped = false;

  const stopTimerIfEmpty = () => {
    if (items.size === 0 && researchWatches.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const ensureTimer = () => {
    if (stopped || timer || (items.size === 0 && researchWatches.size === 0)) return;
    timer = setInterval(() => { void tick(); }, interval);
    timer.unref?.();
  };

  function watchBackgroundResearch({ deviceId = '', sessionId = '', sinceMs = nowImpl() } = {}) {
    if (stopped) return false;
    const did = String(deviceId || '').trim();
    const sid = String(sessionId || '').trim();
    if (!did || !sid || typeof hubClient?.listMessages !== 'function') return false;
    const key = `vbrwatch:${did}:${sid}`;
    const ts = Number.isFinite(Number(sinceMs)) ? Math.floor(Number(sinceMs)) : nowImpl();
    const existing = researchWatches.get(key);
    if (existing) {
      existing.createdAt = nowImpl();
      existing.sinceMs = Math.min(existing.sinceMs, ts);
    } else {
      researchWatches.set(key, { key, deviceId: did, sessionId: sid, sinceMs: ts, createdAt: nowImpl() });
    }
    ensureTimer();
    return true;
  }

  function track({ deviceId = '', sessionId = '', turnId = '' } = {}) {
    if (stopped) return false;
    const did = String(deviceId || '').trim();
    const sid = String(sessionId || '').trim();
    const tid = String(turnId || '').trim();
    if (!did || !sid || !tid || typeof hubClient?.listMessages !== 'function') return false;

    if (announced.has(tid)) return false;
    if (items.has(tid)) return true;

    const deviceItems = [...items.values()].filter((it) => it.deviceId === did);
    while (deviceItems.length >= perDeviceCap) {
      const oldest = deviceItems.shift();
      if (oldest) items.delete(oldest.turnId);
    }

    items.set(tid, {
      deviceId: did,
      sessionId: sid,
      turnId: tid,
      createdAt: nowImpl(),
      state: 'waiting', // 'waiting' | 'ready' | 'announcing'
      announcement: '',
    });
    logger?.info?.('[stackchan-gateway] Turn moved to background watcher');
    ensureTimer();
    return true;
  }

  function pending(item) {
    if (items.get(item.turnId) !== item) return false;
    if (nowImpl() - item.createdAt < waitCapMs) return true;
    items.delete(item.turnId);
    return false;
  }

  async function announce(item) {
    const device = devices?.get?.(item.deviceId);
    const idle = () => devices?.get?.(item.deviceId) === device && isDeviceIdleForAnnouncement(device, listenMode);
    if (typeof speak !== 'function' || !idle()) return;
    item.state = 'announcing';
    let allowed = true;
    try {
      const receipt = await speak({
        deviceId: item.deviceId, text: item.announcement, emotion: 'happy', signal: stopController.signal,
        skipStageSubtitle: true,
        shouldStart: () => {
          allowed = allowed && item.state === 'announcing' && pending(item) && idle();
          return allowed;
        },
      });
      if (!allowed || !delivered(receipt) || !pending(item)) return;
      // Commit audio delivery before the optional Stage update: a failed subtitle must never replay audio.
      announced.add(item.turnId);
      items.delete(item.turnId);
      if (idle()) {
        listenMode?.markReplied?.(device.id);
        if ((device.mode === 'auto' || device.mode === 'realtime') && !device.listening) {
          resumeAutoListening?.(device);
        }
        await stage?.updateSubtitle?.({
          author: 'StackChan', text: item.announcement, emotion: 'happy', session: sessionRouter?.getActiveSession?.() ?? null,
        });
      }
    } catch {
      if (!stopped) logger?.warn?.(announced.has(item.turnId)
        ? '[stackchan-gateway] Background subtitle failed'
        : '[stackchan-gateway] Background announcement failed');
    } finally {
      allowed = false;
      if (pending(item)) item.state = 'ready';
    }
  }

  async function tick() {
    if (stopped || ticking || (items.size === 0 && researchWatches.size === 0)) return;
    ticking = true;
    try {
      for (const watch of [...researchWatches.values()]) {
        if (stopped) break;
        if (nowImpl() - watch.createdAt >= waitCapMs) {
          researchWatches.delete(watch.key);
          continue;
        }
        let messages = null;
        try {
          messages = await hubClient.listMessages(watch.sessionId, { limit: 20, signal: stopController.signal });
        } catch {
          if (!stopped) logger?.debug?.('[stackchan-gateway] Background research poll failed');
          continue;
        }
        if (stopped) break;
        if (nowImpl() - watch.createdAt >= waitCapMs) {
          researchWatches.delete(watch.key);
          continue;
        }
        if (!Array.isArray(messages)) continue;
        for (const msg of messages) {
          if (!isAnnounceableCallback(msg)) continue;
          const status = String(msg.status || '').toLowerCase();
          if (['streaming', 'pending', 'pending_approval', 'running'].includes(status) || msg.streaming === true) continue;
          if (msg.createdAt != null) {
            const parsedTs = typeof msg.createdAt === 'number' ? msg.createdAt : Date.parse(String(msg.createdAt));
            if (Number.isFinite(parsedTs) && parsedTs < watch.sinceMs - 2000) continue;
          }
          const key = String(msg.meta?.handoffTurnId || msg.turnId || msg.messageId || '').trim();
          // Inline readback can win after a card was queued while the device was busy.
          if (msg.consumedInline === true) {
            items.delete(key);
            announced.add(key);
            continue;
          }
          if (!key || announced.has(key) || items.has(key)) continue;
          const announcement = buildBackgroundAnnouncement(msg.content, { callback: true });
          if (!announcement) {
            announced.add(key);
            continue;
          }
          const deviceItems = [...items.values()].filter((it) => it.deviceId === watch.deviceId);
          while (deviceItems.length >= perDeviceCap) {
            const oldest = deviceItems.shift();
            if (oldest) items.delete(oldest.turnId);
          }
          items.set(key, {
            deviceId: watch.deviceId,
            sessionId: watch.sessionId,
            turnId: key,
            createdAt: nowImpl(),
            state: 'ready',
            announcement,
          });
        }
      }
      for (const item of [...items.values()]) {
        if (stopped) break;
        if (!pending(item)) continue;
        if (item.state === 'waiting') {
          let messages = null;
          try {
            messages = await hubClient.listMessages(item.sessionId, { limit: 20, signal: stopController.signal });
          } catch {
            if (!stopped) logger?.debug?.('[stackchan-gateway] Background poll failed');
            continue;
          }
          if (stopped) break;
          if (!pending(item)) continue;
          const reply = findTerminalBackgroundReply(messages, item.turnId);
          if (!reply) continue;
          if (reply.status !== 'completed' || !reply.content) {
            items.delete(item.turnId);
            continue;
          }
          const announcement = buildBackgroundAnnouncement(reply.content);
          if (!announcement) {
            items.delete(item.turnId);
            continue;
          }
          item.announcement = announcement;
          item.state = 'ready';
        }
        if (item.state === 'ready') await announce(item);
      }
    } finally {
      ticking = false;
      stopTimerIfEmpty();
    }
  }

  function stop() {
    stopped = true;
    if (!stopController.signal.aborted) stopController.abort(new Error('Background watcher stopped'));
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    items.clear();
    researchWatches.clear();
    announced.clear();
  }

  function hasPending() {
    const isConnected = (deviceId) => {
      if (!devices || typeof devices.get !== 'function') return true;
      const dev = devices.get(deviceId);
      return Boolean(dev && (!dev.conn || dev.conn.readyState === 'open'));
    };
    let active = false;
    for (const item of [...items.values()]) {
      if (pending(item) && isConnected(item.deviceId)) active = true;
    }
    const now = nowImpl();
    for (const watch of [...researchWatches.values()]) {
      if (now - watch.createdAt >= waitCapMs) {
        researchWatches.delete(watch.key);
      } else if (isConnected(watch.deviceId)) {
        active = true;
      }
    }
    stopTimerIfEmpty();
    return active;
  }

  function getStatus() {
    return {
      pendingCount: items.size,
      items: [...items.values()].map(({ deviceId, sessionId, turnId, state, createdAt }) => ({
        deviceId, sessionId, turnId, state, createdAt,
      })),
    };
  }

  return { track, watchBackgroundResearch, tick, stop, hasPending, getStatus };
}
