import { readToolImageFiles, reserveToolImages } from '../../shared/tool-image-files.mjs';

const IMAGE_REFS = '_dshImageAttachments';
const getService = (ctx, key) => ctx?.get?.(key) || ctx?.[key];

export async function supportsToolImages(ctx, exec = {}) {
  const routed = exec.agent?.session?.requestHeader?.()?.config;
  const provider = routed?.provider ?? exec.agent?.options?.provider;
  const model = routed?.model ?? exec.agent?.options?.model;
  const llm = getService(ctx, 'llm');
  if (provider === undefined || model === undefined || typeof llm?.resolveModelInfo !== 'function') return false;
  const info = await llm.resolveModelInfo(provider, model, exec.signal);
  return info?.inputModalities?.includes('image') === true
    && typeof getService(ctx, 'attachments')?.saveImages === 'function';
}

export async function prepareToolImageOutput(ctx, result, { workspaceDir, supported, capabilityError, signal, imageHashes } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const clean = { ...result };
  delete clean[IMAGE_REFS];
  delete clean.imageInjected;
  if (!clean.localPath && !clean.localPaths?.length) return clean;
  if (capabilityError) return { ...clean, imageOutputError: capabilityError };
  if (!supported) return clean;
  let reservation;
  try {
    signal?.throwIfAborted();
    const store = getService(ctx, 'attachments');
    const images = await readToolImageFiles(clean, workspaceDir, {
      maxImageBytes: store.imageLimits?.maxImageBytes,
      maxTotalBytes: store.imageLimits?.maxMessageImageBytes,
    });
    signal?.throwIfAborted();
    reservation = reserveToolImages(images, imageHashes);
    if (!reservation.fresh.length) return { ...clean, imageReused: true, hint: '本轮已有相同图片，请复用之前的图片。' };
    const saved = await store.saveImages(reservation.fresh);
    signal?.throwIfAborted();
    if (!Array.isArray(saved) || saved.length !== reservation.fresh.length || saved.some((ref) => !ref?.attachmentId)) {
      throw new Error('Attachment store did not save all images.');
    }
    return { ...clean, imageInjected: true, [IMAGE_REFS]: saved };
  } catch (err) {
    reservation?.rollback();
    const error = String(err?.message || err);
    console.warn(`[dsh-web-agent-hub] native tool image output failed: ${error}`);
    return { ...clean, imageOutputError: error };
  }
}

export function renderToolImageOutput(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  let result;
  try { result = JSON.parse(text); } catch { return [{ type: 'text', text }]; }
  if (!result?.imageInjected || !Array.isArray(result[IMAGE_REFS])) return [{ type: 'text', text }];
  const { [IMAGE_REFS]: images, ...summary } = result;
  return [{ type: 'text', text: JSON.stringify(summary) },
    ...images.map((attachment) => ({ type: 'image', attachment }))];
}
