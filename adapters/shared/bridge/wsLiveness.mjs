export function createWsLivenessController({
  bridge,
  ws,
  onForceReconnect,
}) {
  let livenessTimer = null;
  let pingTimer = null;
  let livenessAckId = null;
  let livenessSentAt = 0;

  const isActive = () => bridge.ws === ws && bridge.wsConnected && !bridge.stopped;

  const clearPingTimer = () => {
    if (pingTimer) {
      clearTimeout(pingTimer);
      pingTimer = null;
    }
  };

  const clear = () => {
    const timer = livenessTimer;
    if (livenessTimer) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
    clearPingTimer();
    livenessAckId = null;
    livenessSentAt = 0;
    if (timer && bridge._wsLivenessTimer === timer) {
      bridge._wsLivenessTimer = null;
    }
  };

  const sendProbe = (now = Date.now()) => {
    if (!isActive() || livenessAckId !== null) return false;
    livenessAckId = bridge.ackSeq++;
    livenessSentAt = now;
    const sent = bridge._sendWs({
      type: 'joinGroup',
      group: `host:${bridge.hostId}`,
      ackId: livenessAckId,
    });
    if (!sent) {
      onForceReconnect(
        `[web-agent-hub] WebSocket liveness probe send failed for host:${bridge.hostId}; forcing reconnect.`,
      );
      return false;
    }
    clearPingTimer();
    pingTimer = setTimeout(() => {
      pingTimer = null;
      if (!isActive() || livenessAckId === null) return;
      const elapsed = Math.max(0, Date.now() - livenessSentAt);
      onForceReconnect(
        `[web-agent-hub] WebSocket liveness probe timed out after ${elapsed}ms for host:${bridge.hostId}; forcing reconnect.`,
      );
    }, bridge.wsPingTimeoutMs);
    if (typeof pingTimer.unref === 'function') pingTimer.unref();
    return true;
  };

  const start = () => {
    clear();
    if (bridge.wsLivenessCheckIntervalMs <= 0) return;
    livenessTimer = setInterval(() => {
      if (!isActive()) {
        clear();
        return;
      }
      const now = Date.now();
      if (livenessAckId !== null) {
        if ((now - livenessSentAt) >= bridge.wsPingTimeoutMs) {
          onForceReconnect(
            `[web-agent-hub] WebSocket liveness probe timed out after ${now - livenessSentAt}ms for host:${bridge.hostId}; forcing reconnect.`,
          );
        }
        return;
      }
      if ((now - bridge._wsLastMessageAt) >= bridge.wsSilentTimeoutMs) {
        sendProbe(now);
      }
    }, bridge.wsLivenessCheckIntervalMs);
    if (typeof livenessTimer.unref === 'function') livenessTimer.unref();
    bridge._wsLivenessTimer = livenessTimer;
  };

  const onAck = (ackId) => {
    if (livenessAckId === null || ackId !== livenessAckId) return false;
    clearPingTimer();
    livenessAckId = null;
    livenessSentAt = 0;
    return true;
  };

  return {
    start,
    probeNow: () => sendProbe(Date.now()),
    onAck,
    clear,
  };
}
