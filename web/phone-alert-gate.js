(function (root) {
  'use strict';

  const PHONE_ALERT_STARTUP_MS = 20_000;
  const PHONE_ALERT_BLOCKED_AFTER_WORK_MS = 120_000;
  const PHONE_ALERT_DONE_COOLDOWN_MS = 60_000;
  const MAX_SESSIONS_TRACKED = 500;
  const BLOCKED_KINDS = new Set(['blocked', 'needs_you', 'approval', 'question']);

  function setBounded(map, key, value) {
    if (!key) return;
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= MAX_SESSIONS_TRACKED) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  function sanitizeTagPart(value, fallback) {
    const clean = String(value || '').trim().replace(/[^a-zA-Z0-9._:-]+/g, '_').slice(0, 64);
    return clean || fallback;
  }

  function collapseTag(sessionId, kind) {
    const safeKind = sanitizeTagPart(kind, 'alert');
    const safeSession = sanitizeTagPart(sessionId, 'global');
    return `wah:${safeKind}:${safeSession}`;
  }

  function defaultForegroundCheck(sessionId) {
    if (typeof document === 'undefined') return false;
    if (document.visibilityState !== 'visible') return false;
    if (typeof root?.__hubActiveSessionId === 'string' && sessionId) {
      return root.__hubActiveSessionId === sessionId;
    }
    return false;
  }

  function defaultPermissionCheck() {
    if (typeof Notification === 'undefined') return 'default';
    return Notification.permission || 'default';
  }

  async function defaultShowNotification({ title, body, tag, sessionId, kind }) {
    const url = sessionId ? `/?session=${encodeURIComponent(sessionId)}` : '/';
    const options = {
      body: String(body || ''),
      tag,
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { sessionId: String(sessionId || ''), kind: String(kind || ''), url },
    };
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : null;
    if (sw && sw.ready) {
      try {
        const reg = await sw.ready;
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(String(title || 'Manifest'), options);
          return true;
        }
      } catch {
        // Fall through to direct Notification API when SW registration is unavailable.
      }
    }
    if (typeof Notification === 'function' && Notification.permission === 'granted') {
      try {
        new Notification(String(title || 'Manifest'), options);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function createPhoneAlertGate({
    isSessionVisibleInForeground = defaultForegroundCheck,
    getNotificationPermission = defaultPermissionCheck,
    showNotification = defaultShowNotification,
    now = () => Date.now(),
  } = {}) {
    const sessions = new Map();

    function getRecord(sessionId) {
      const id = String(sessionId || '');
      if (!id) return null;
      return sessions.get(id) || null;
    }

    function ensureRecord(sessionId) {
      const id = String(sessionId || '');
      if (!id) return null;
      let rec = sessions.get(id);
      if (!rec) {
        rec = { openedAt: 0, lastWorkedAt: 0, lastState: '', lastDoneNotifiedAt: 0 };
        setBounded(sessions, id, rec);
      }
      return rec;
    }

    function recordSessionOpened(sessionId, nowMs = now()) {
      const rec = ensureRecord(sessionId);
      if (!rec) return;
      const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
      if (!rec.openedAt) rec.openedAt = t;
    }

    function recordSessionWorking(sessionId, nowMs = now()) {
      const rec = ensureRecord(sessionId);
      if (!rec) return;
      const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
      rec.lastWorkedAt = Math.max(rec.lastWorkedAt, t);
      rec.lastState = 'working';
    }

    function recordSessionState(sessionId, state, nowMs = now()) {
      const rec = ensureRecord(sessionId);
      if (!rec) return;
      const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
      const normalized = String(state || '').trim().toLowerCase();
      if (normalized === 'working') {
        rec.lastWorkedAt = Math.max(rec.lastWorkedAt, t);
      }
      rec.lastState = normalized;
    }

    function shouldNotify({
      sessionId,
      kind = 'done',
      fromState = '',
      nowMs = now(),
      isForeground,
    } = {}) {
      const sid = String(sessionId || '');
      const normalizedKind = String(kind || 'done').trim().toLowerCase();
      const tag = collapseTag(sid, normalizedKind);
      const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();

      if (!sid) return { allow: false, reason: 'missing_session', tag };

      const visibleInForeground = typeof isForeground === 'boolean'
        ? isForeground
        : Boolean(typeof isSessionVisibleInForeground === 'function' && isSessionVisibleInForeground(sid));
      if (visibleInForeground) {
        return { allow: false, reason: 'foreground_visible', tag };
      }

      const rec = getRecord(sid);
      if (rec && rec.openedAt > 0 && (t - rec.openedAt) < PHONE_ALERT_STARTUP_MS) {
        return { allow: false, reason: 'startup_grace', tag };
      }

      if (BLOCKED_KINDS.has(normalizedKind)) {
        const directFromWorking = String(fromState || '').trim().toLowerCase() === 'working'
          || (rec && rec.lastState === 'working');
        const workedRecently = Boolean(
          rec && rec.lastWorkedAt > 0 && (t - rec.lastWorkedAt) <= PHONE_ALERT_BLOCKED_AFTER_WORK_MS,
        );
        if (!directFromWorking && !workedRecently) {
          return { allow: false, reason: 'blocked_without_recent_work', tag };
        }
      }

      if (normalizedKind === 'done') {
        if (rec && rec.lastDoneNotifiedAt > 0 && (t - rec.lastDoneNotifiedAt) < PHONE_ALERT_DONE_COOLDOWN_MS) {
          return { allow: false, reason: 'done_cooldown', tag };
        }
      }

      return { allow: true, reason: 'allowed', tag };
    }

    async function notifyIfAllowed({
      sessionId,
      kind = 'done',
      title = 'Manifest',
      body = '',
      fromState = '',
      nowMs = now(),
      isForeground,
    } = {}) {
      const normalizedKind = String(kind || 'done').trim().toLowerCase();
      const decision = shouldNotify({ sessionId, kind: normalizedKind, fromState, nowMs, isForeground });
      const rec = ensureRecord(sessionId);
      if (rec) {
        rec.lastState = normalizedKind;
      }
      if (!decision.allow) {
        return { shown: false, ...decision };
      }
      const permission = typeof getNotificationPermission === 'function' ? getNotificationPermission() : 'default';
      if (permission !== 'granted') {
        return { shown: false, allow: false, reason: 'permission_not_granted', tag: decision.tag };
      }
      const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
      if (rec && normalizedKind === 'done') {
        rec.lastDoneNotifiedAt = t;
      }
      const shown = Boolean(await showNotification({
        title,
        body,
        tag: decision.tag,
        sessionId,
        kind: normalizedKind,
      }));
      return { shown, ...decision };
    }

    function resetForTests() {
      sessions.clear();
    }

    function notifyForSession(sessionId, activeSessionId, kind, { title = 'Manifest', body = '', fromState = '' } = {}) {
      if (!sessionId) return;
      const isForeground = typeof document !== 'undefined' && document.visibilityState === 'visible' && activeSessionId === sessionId;
      void notifyIfAllowed({ sessionId, kind, title, body, fromState, isForeground });
    }

    function bindServiceWorkerFocus(onFocusSession) {
      if (typeof onFocusSession !== 'function' || typeof navigator === 'undefined') return;
      const sw = navigator.serviceWorker;
      if (!sw || typeof sw.addEventListener !== 'function') return;
      sw.addEventListener('message', (event) => {
        const msg = event && event.data;
        if (msg && msg.type === 'HUB_FOCUS_SESSION' && msg.sessionId) {
          Promise.resolve(onFocusSession(String(msg.sessionId))).catch(() => {});
        }
      });
    }

    return {
      PHONE_ALERT_STARTUP_MS,
      PHONE_ALERT_BLOCKED_AFTER_WORK_MS,
      PHONE_ALERT_DONE_COOLDOWN_MS,
      collapseTag,
      recordSessionOpened,
      recordSessionWorking,
      recordSessionState,
      shouldNotify,
      notifyIfAllowed,
      notifyForSession,
      bindServiceWorkerFocus,
      resetForTests,
    };
  }

  const defaultGate = createPhoneAlertGate();
  const api = {
    ...defaultGate,
    createPhoneAlertGate,
  };

  if (root && typeof root === 'object') {
    root.HubPhoneAlertGate = api;
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
