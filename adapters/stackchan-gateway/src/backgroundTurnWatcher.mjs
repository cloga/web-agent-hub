import { parseAgentReplyDirective } from './turnTrace.mjs';
import { stripStumpedMarkers } from './stumpedReaction.mjs';
import { extractSpokenSentences } from './spokenFilter.mjs';

export const BACKGROUND_HANDOFF_PHRASE = '查询时间较长，已转后台继续处理，查好后告诉你。';
export const BACKGROUND_ANNOUNCE_PREFIX = '刚才查的事情有结果了：';
export const DEFAULT_BG_POLL_INTERVAL_MS = 3000;
export const DEFAULT_BG_MAX_WAIT_MS = 10 * 60 * 1000;
export const DEFAULT_BG_MAX_PENDING_PER_DEVICE = 3;

export function isDeviceIdleForAnnouncement(device) {
  if (!device || device.conn?.readyState !== 'open') return false;
  if (device.activeTurnAbort || device._speakingNow || device.replyPlayback || device.sleepTransition) return false;
  if (device.activeStreamSpeaker || device.continuationWatch) return false;
  if (device.vad?.hasSpeech?.()) return false;
  const isContinuous = device.mode === 'auto' || device.mode === 'realtime';
  if (device.listening && !isContinuous) return false;
  return true;
}

export function buildBackgroundAnnouncement(rawContent, { maxChars = 160 } = {}) {
  rawContent = stripStumpedMarkers(rawContent);
  const directive = parseAgentReplyDirective(rawContent);
  if (directive.silent) return '';
  const body = String(directive.spokenText || rawContent || '').trim();
  if (!body) return '';
  const extracted = extractSpokenSentences(body, { maxSentences: 3, maxChars });
  const spoken = String(extracted?.text || '').trim();
  if (!spoken) return '';
  return `${BACKGROUND_ANNOUNCE_PREFIX}${spoken}`;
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

export function createBackgroundTurnWatcher({
  hubClient = null,
  devices = null,
  speak = null,
  stage = null,
  sessionRouter = null,
  pollIntervalMs = DEFAULT_BG_POLL_INTERVAL_MS,
  maxWaitMs = DEFAULT_BG_MAX_WAIT_MS,
  maxPendingPerDevice = DEFAULT_BG_MAX_PENDING_PER_DEVICE,
  nowImpl = Date.now,
  logger = console,
} = {}) {
  const interval = Math.max(50, Math.round(Number(pollIntervalMs) || DEFAULT_BG_POLL_INTERVAL_MS));
  const waitCapMs = Math.max(1000, Math.round(Number(maxWaitMs) || DEFAULT_BG_MAX_WAIT_MS));
  const perDeviceCap = Math.max(1, Math.min(10, Math.floor(Number(maxPendingPerDevice) || DEFAULT_BG_MAX_PENDING_PER_DEVICE)));

  const items = new Map(); // key = `${deviceId}:${turnId}`
  const stopController = new AbortController();
  let timer = null;
  let ticking = false;
  let stopped = false;

  const stopTimerIfEmpty = () => {
    if (items.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const ensureTimer = () => {
    if (stopped || timer || items.size === 0) return;
    timer = setInterval(() => { void tick(); }, interval);
    timer.unref?.();
  };

  function track({ deviceId = '', sessionId = '', turnId = '', transcript = '' } = {}) {
    if (stopped) return false;
    const did = String(deviceId || '').trim();
    const sid = String(sessionId || '').trim();
    const tid = String(turnId || '').trim();
    if (!did || !sid || !tid || typeof hubClient?.listMessages !== 'function') return false;

    const key = `${did}:${tid}`;
    if (items.has(key)) return true;

    const deviceItems = [...items.values()].filter((it) => it.deviceId === did);
    while (deviceItems.length >= perDeviceCap) {
      const oldest = deviceItems.shift();
      if (oldest) items.delete(oldest.key);
    }

    items.set(key, {
      key,
      deviceId: did,
      sessionId: sid,
      turnId: tid,
      transcript: String(transcript || '').slice(0, 80),
      createdAt: nowImpl(),
      state: 'waiting', // 'waiting' | 'ready' | 'announcing'
      announcement: '',
    });
    logger?.info?.(`[stackchan-gateway] Turn ${tid} moved to background watcher (device=${did})`);
    ensureTimer();
    return true;
  }

  async function tick() {
    if (stopped || ticking || items.size === 0) return;
    ticking = true;
    try {
      const now = nowImpl();
      for (const item of [...items.values()]) {
        if (stopped) break;
        if (now - item.createdAt >= waitCapMs) {
          items.delete(item.key);
          logger?.info?.(`[stackchan-gateway] Background turn ${item.turnId} expired after ${Math.round(waitCapMs / 1000)}s`);
          continue;
        }
        if (item.state === 'waiting') {
          let messages = null;
          try {
            messages = await hubClient.listMessages(item.sessionId, { limit: 20, signal: stopController.signal });
          } catch (err) {
            if (!stopped) logger?.debug?.(`[stackchan-gateway] Background poll for ${item.turnId} failed: ${err?.message || err}`);
            continue;
          }
          if (stopped) break;
          const reply = findTerminalBackgroundReply(messages, item.turnId);
          if (!reply) continue;
          if (reply.status !== 'completed' || !reply.content) {
            items.delete(item.key);
            continue;
          }
          const announcement = buildBackgroundAnnouncement(reply.content);
          if (!announcement) {
            items.delete(item.key);
            continue;
          }
          item.announcement = announcement;
          item.state = 'ready';
        }
        if (item.state === 'ready') {
          const device = devices?.get?.(item.deviceId);
          if (!isDeviceIdleForAnnouncement(device)) continue;
          item.state = 'announcing';
          try {
            stage?.updateSubtitle?.({
              author: 'StackChan',
              text: item.announcement,
              emotion: 'happy',
              session: typeof sessionRouter?.getActiveSession === 'function' ? sessionRouter.getActiveSession() : null,
            });
            if (typeof speak === 'function') {
              await speak({ deviceId: item.deviceId, text: item.announcement, emotion: 'happy', signal: stopController.signal });
            }
          } catch (err) {
            if (!stopped) logger?.warn?.(`[stackchan-gateway] Background announcement for ${item.turnId} failed: ${err?.message || err}`);
          } finally {
            items.delete(item.key);
          }
        }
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
  }

  function getStatus() {
    return {
      pendingCount: items.size,
      items: [...items.values()].map(({ deviceId, sessionId, turnId, state, createdAt }) => ({
        deviceId, sessionId, turnId, state, createdAt,
      })),
    };
  }

  return { track, tick, stop, getStatus };
}
