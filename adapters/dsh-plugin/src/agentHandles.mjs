// Older installed shells pass the same session map to each downloaded runtime,
// but call stop() without options. Only their last overlapping runtime may dispose.
const legacyOwnerKey = Symbol.for('web-agent-hub.dsh.legacyHandleOwner');

export function getLegacyHandleOwner({ sharedHandles, dshToHubSession }) {
  if (sharedHandles instanceof Map || !(dshToHubSession instanceof Map)) return null;
  return dshToHubSession[legacyOwnerKey] ??= { handles: new Map(), users: 0 };
}

// Keep a pending create/resume in the shutdown barrier, not the turn itself.
export async function trackPersistentOpen(opening, pending, lifetime) {
  pending.add(opening);
  try {
    const agent = await opening;
    lifetime.throwIfAborted();
    return agent;
  } finally {
    pending.delete(opening);
  }
}

export async function disposeAgentHandles(handles) {
  const pending = [...handles.values()];
  handles.clear();
  await Promise.allSettled(pending.map(async (handle) => handle.dispose?.()));
}
