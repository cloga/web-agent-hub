// PubSub is a wakeup hint only. The authenticated heartbeat remains the sole command source.
export function startPubsubWakeup({ hubUrl, headers, deviceId, fetchImpl, WebSocketImpl, wake, logger }) {
  let socket, timer, controller;
  let retryMs = 1000;
  let stopped = false;

  function disconnect() {
    clearTimeout(timer);
    controller?.abort();
    const previous = socket;
    socket = null;
    previous?.close();
  }

  function retry() {
    disconnect();
    if (stopped) return;
    logger?.warn?.('[camera-device] PubSub unavailable; polling until reconnect');
    timer = setTimeout(connect, retryMs);
    timer.unref?.();
    retryMs = Math.min(60000, retryMs * 2);
  }

  async function connect() {
    disconnect();
    if (stopped) return;
    controller = new AbortController();
    try {
      const res = await fetchImpl(`${hubUrl}/api/pubsub/negotiate`, {
        method: 'POST',
        headers,
        body: '{}',
        redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      });
      if (!res.ok) return retry();
      const access = await res.json();
      if (stopped) return;
      if (access?.mode === 'storage_fallback') {
        timer = setTimeout(connect, 60000);
        timer.unref?.();
        return;
      }
      const lifetime = Date.parse(access?.expiresAt) - Date.now();
      if (access?.mode !== 'webpubsub' || !access.url?.startsWith('wss://') || !(lifetime > 0)) return retry();
      const ws = new WebSocketImpl(access.url, 'json.webpubsub.azure.v1');
      socket = ws;
      timer = setTimeout(connect, lifetime - Math.min(60000, lifetime / 2));
      timer.unref?.();
      ws.addEventListener('open', () => { if (socket === ws) retryMs = 1000; });
      for (const event of ['close', 'error']) {
        ws.addEventListener(event, () => { if (socket === ws) retry(); });
      }
      ws.addEventListener('message', (event) => {
        if (socket !== ws || typeof event.data !== 'string') return;
        let frame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (frame?.type === 'message' && frame.from === 'server' && frame.dataType === 'json'
          && frame.data?.type === 'device.command.pending' && frame.data.deviceId === deviceId) {
          wake();
        }
      });
    } catch {
      if (!stopped) retry();
    }
  }

  void connect();
  return () => { stopped = true; disconnect(); };
}
