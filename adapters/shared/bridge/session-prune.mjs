// Shared bridge handler for `host.prune_sessions` server frames.

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export async function handleHostPruneSessionsEnvelope(bridge, env) {
  const p = env?.payload || {};
  if (
    typeof p.operationId !== 'string'
    || !UUID_RE.test(p.operationId)
    || (p.expiresAt && !(Date.parse(p.expiresAt) > Date.now()))
  ) {
    return;
  }

  const reportResult = async (body) => {
    const res = await bridge._fetchWithTimeout(
      `${bridge.hubUrl}/api/hosts/${encodeURIComponent(bridge.hostId)}/prune-sessions/${encodeURIComponent(p.operationId)}/result`,
      {
        method: 'POST',
        headers: bridge._authHeaders(),
        body: JSON.stringify({ operationId: p.operationId, hostId: bridge.hostId, ...body }),
      },
      Math.max(bridge.httpTimeoutMs, 30_000),
    ).catch(() => null);
    if (res && !res.ok) {
      bridge.logger.warn('[web-agent-hub] Prune sessions result not accepted:', res.status);
    }
  };

  if (!bridge.onPruneLocalSessions) {
    await reportResult({ status: 'failed', error: 'unsupported_adapter', result: { supported: false } });
    return;
  }
  if (bridge._pruneSessionsInFlight) {
    await reportResult({ status: 'failed', error: 'host_busy' });
    return;
  }

  bridge._pruneSessionsInFlight = true;
  try {
    const diag = bridge.getActiveTurnDiagnostics();
    const activeIds = new Set([
      ...(Array.isArray(p.activeSessionIds) ? p.activeSessionIds : []),
      ...(Array.isArray(diag.sessionIds) ? diag.sessionIds : []),
      ...bridge.externalDrainingSessions,
    ]);
    const result = await bridge.onPruneLocalSessions({
      dryRun: p.dryRun !== false,
      activeSessionIds: [...activeIds],
      exemptSessionIds: Array.isArray(p.exemptSessionIds) ? p.exemptSessionIds : [],
      emptyMaxAgeDays: p.emptyMaxAgeDays,
      maxAgeDays: p.maxAgeDays,
      maxDelete: p.maxDelete,
    });
    await reportResult({ status: 'succeeded', result });
    if (result && !result.dryRun && result.deletedCount > 0 && !bridge.stopped) {
      setImmediate(() => {
        if (!bridge.stopped) bridge.sendHeartbeat().catch(() => {});
      }).unref?.();
    }
  } catch (err) {
    await reportResult({
      status: 'failed',
      error: 'operation_failed',
      message: String(err?.message || err).slice(0, 200),
    });
  } finally {
    bridge._pruneSessionsInFlight = false;
  }
}
