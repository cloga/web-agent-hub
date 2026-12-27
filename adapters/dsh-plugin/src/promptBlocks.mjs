export async function buildDshAttachmentBlocks(ctx, attachments) {
  const extraBlocks = [];
  const getService = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
  const attStore = getService('attachments');
  if (!attStore || !Array.isArray(attachments) || attachments.length === 0) return extraBlocks;
  for (const att of attachments) {
    if (!att || !att.data) continue;
    const mime = String(att.mime || '').toLowerCase();
    if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime) && typeof attStore.saveImages === 'function') {
      try {
        const [saved] = await attStore.saveImages([{
          data: att.data,
          mediaType: mime,
          ...(att.filename ? { name: att.filename } : {}),
        }]);
        if (saved) extraBlocks.push({ type: 'image', attachment: saved });
      } catch {}
    } else if (typeof attStore.saveFile === 'function') {
      try {
        const saved = await attStore.saveFile({
          data: att.data,
          ...(att.filename ? { name: att.filename } : {}),
        });
        if (saved) extraBlocks.push({ type: 'file', attachment: saved });
      } catch {}
    }
  }
  return extraBlocks;
}

export async function deliverDshSteer(ctx, activeByQueueKey, queueKey, input, createUserPromptMessage) {
  if (!queueKey || input?.requireSuperMasterAutopilot) return false;
  const active = activeByQueueKey.get(queueKey);
  if (!active || active.signal?.aborted || active.isEnded?.() || active.isSuperMasterAsk || typeof active.agent?.steer !== 'function') {
    return false;
  }
  const text = String(input?.prompt || '').trim();
  const attachments = Array.isArray(input?.attachments) ? input.attachments : [];
  if (!text && attachments.length === 0) return false;
  const extraBlocks = await buildDshAttachmentBlocks(ctx, attachments);
  if (activeByQueueKey.get(queueKey) !== active || active.signal?.aborted || active.isEnded?.()) return false;
  const message = createUserPromptMessage(text || '请查看并处理以上上传的文件。', extraBlocks);
  active.agent.steer(message);
  return true;
}
