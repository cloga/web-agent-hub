import { materializeAttachments } from '../attachments.mjs';
import { readToolImageFiles } from '../tool-image-files.mjs';
import { collectToolPhotoAttachments } from './tool-attachments.mjs';

async function analyzePhoto(bridge, result, { workspaceDir, question, signal, name }) {
  try {
    const images = await readToolImageFiles(result, workspaceDir);
    if (!images.length) throw new Error('没有可用于视觉分析的本地图片。');
    const image = images.at(-1);
    const response = await bridge._hubApiRequest('POST', '/api/capabilities/vision/analyze', {
      imageBase64: image.data.toString('base64'), mimeType: image.mediaType,
      prompt: question || (name === 'tv_capture_screen'
        ? '请简要描述电视截图中的内容，不要猜测看不到的细节。'
        : '请简要描述摄像头画面中的内容，不要猜测看不到的细节。'),
      responseFormat: 'text', maxTokens: 384, featureTag: name,
    }, { timeoutMs: 12_000, signal });
    if (!response?.ok || response.data?.ok !== true || !response.data.text?.trim()) {
      throw new Error(response?.data?.code === 'VISION_NOT_CONFIGURED'
        ? '视觉理解模型尚未配置，请在「设置 → 云能力密钥」配置 vision_model。'
        : response?.error || response?.data?.error || '云端视觉分析未返回有效内容。');
    }
    return { ...result, visualSummary: {
      text: response.data.text, question, frameIndex: images.length - 1,
      provider: response.data.provider || '', model: response.data.model || '',
    }, hint: `请根据 visualSummary 回答；这是${name === 'tv_capture_screen' ? '缓存电视画面' : '最新一帧'}的云端视觉描述，不要声称直接看到了图片。` };
  } catch (err) {
    const error = String(err?.message || err);
    bridge.logger?.warn?.(`[${name}] vision fallback failed: ${error}`);
    return { ...result, visionFallbackError: error,
      hint: `${name === 'tv_capture_screen' ? '已取得电视画面' : '拍照成功'}，但当前模型无法直接看图，视觉降级不可用：${error} 请勿猜测画面内容。` };
  }
}

export async function presentDeviceImages(bridge, commandResult, {
  turnId, memberId, workspaceDir, signal, onToolAttachments, maxFrames, question, analyzeIfNeeded,
  name = 'device_take_photo', execution = {},
}) {
  const { deviceId, commandId } = commandResult;
  const attachments = collectToolPhotoAttachments([], commandResult.attachments, memberId)
    .filter(({ attachmentId }) => !['tv_capture_screen', 'phone_screenshot'].includes(name) || attachmentId.startsWith('tv_'))
    .slice(0, maxFrames);
  if (commandResult.frameCount === 0 || !attachments.length) {
    return { ok: false, deviceId, commandId, frameCount: 0,
      error: `${name === 'tv_capture_screen' ? 'TV' : 'Camera'} did not return an authorized image attachment.` };
  }
  if (commandResult.turnPosted !== true && commandResult.turn?.ok !== true) onToolAttachments?.(attachments);
  let staged = [];
  if (workspaceDir && bridge.hubUrl && bridge.hostToken) {
    try {
      staged = await materializeAttachments({
        attachments, hubUrl: bridge.hubUrl, authHeaders: { 'X-Hub-Host-Token': bridge.hostToken },
        workspaceDir, turnId: turnId || `photo_${Date.now()}`,
        ...(typeof bridge.fetchImpl === 'function' ? { fetchImpl: bridge.fetchImpl } : {}),
        logger: bridge.logger || console,
      });
    } catch (err) {
      bridge.logger?.warn?.(`[${name}] local staging failed: ${err?.message || err}`);
    }
  }
  const localPaths = staged.map((item) => item.localPath).filter(Boolean);
  const freshness = name === 'tv_capture_screen' ? '这是 HA 缓存的电视画面，可能不是当前画面。' : '';
  let result = { ok: true, deviceId, commandId, frameCount: attachments.length, attachments,
    ...(commandResult.route ? { route: commandResult.route } : {}),
    ...(commandResult.entityId ? { entityId: commandResult.entityId } : {}),
    ...(localPaths.length ? { localPath: localPaths[0], localPaths } : {}),
    hint: `${freshness}若收到内联图片，请直接看图回答；否则用 read_image（DSH）或 view（Copilot）检查 localPath，或依据 visualSummary 回答。` };
  if (typeof execution.prepareImageOutput === 'function') result = await execution.prepareImageOutput(result);
  if (analyzeIfNeeded && (execution.imageInputSupported === false || result.imageOutputError)) {
    result = await analyzePhoto(bridge, result, { workspaceDir, question, signal, name });
  }
  return result;
}

export function resolvePhotoDevice(target, devices) {
  const robot = target.kind === 'mobile_robot';
  const camera = robot && target.mountedCameraId
    ? devices.find(d => d.kind === 'camera' && d.deviceId === target.mountedCameraId) : target;
  if (!camera || (robot && camera === target && !target.supportedCommands?.includes('capture_photo'))
    || (camera.kind === 'camera' && Array.isArray(camera.supportedCommands) && !camera.supportedCommands.includes('capture_photo'))) {
    return { ok: false, code: 'CAMERA_NOT_FOUND', error: 'No accessible camera is registered for this robot.' };
  }
  if ([target, camera].some(d => d.privacyMode || d.telemetry?.privacyMode)) {
    return { ok: false, code: 'CAMERA_PRIVACY_BLOCKED', error: 'Camera privacy mode is enabled.' };
  }
  if ([target, camera].some(d => d.online === false || d.hardwareReachable === false)) {
    return { ok: false, code: 'CAMERA_OFFLINE', error: 'The selected robot or camera is offline.' };
  }
  return { ok: true, deviceId: camera.deviceId };
}

export function buildDevicePhotoTool({
  bridge, sessionId, turnId, memberId, workspaceDir, signal, onToolAttachments,
  photoWaitTimeoutMs, photoPollIntervalMs, notify, dispatchDeviceCommand, waitForDeviceCommandResult,
}) {
  return {
    name: 'device_take_photo',
    description: 'Capture 1–3 camera frames on demand. Answer directly if inline images are present; otherwise inspect localPath with read_image (DSH) or view (Copilot). Text-only routes can use visualSummary from the Hub Vision Broker. Never guess unseen image content.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        deviceId: { type: 'string', description: 'Camera, StackChan or robot with a mounted camera. Defaults to the session-bound device.' },
        question: { type: 'string', maxLength: 1000, description: 'Visual question forwarded to capture and any cloud vision fallback.' },
        maxFrames: { type: 'integer', minimum: 1, maximum: 3, default: 1 },
        sourceMode: { type: 'string', enum: ['auto', 'single', 'stream_sample'], default: 'auto' },
        analyzeIfNeeded: { type: 'boolean', default: true, description: 'Allow bounded cloud vision fallback when native image input is unavailable. Set false to avoid cloud analysis.' },
      },
    },
    async execute({ deviceId = '', question = '', maxFrames = 1, sourceMode = 'auto', analyzeIfNeeded = true } = {}, execution = {}) {
      if (!Number.isInteger(maxFrames) || maxFrames < 1 || maxFrames > 3
        || !['auto', 'single', 'stream_sample'].includes(sourceMode) || typeof analyzeIfNeeded !== 'boolean'
        || typeof question !== 'string' || question.length > 1000) {
        return { ok: false, code: 'INVALID_PHOTO_PARAMETERS', error: 'maxFrames must be 1..3, sourceMode auto/single/stream_sample, analyzeIfNeeded boolean, and question at most 1000 characters.' };
      }
      notify('触发外设摄像头按需拍照并等待画面回传…');
      const dispatched = await dispatchDeviceCommand(bridge, {
        sessionId, deviceId, action: 'capture_photo',
        payload: { sessionId, uploadToHub: true, maxFrames, sourceMode,
          ...(question ? { question: question.slice(0, 120) } : {}) },
      });
      if (!dispatched.ok || !dispatched.commandId) return dispatched;
      if (!dispatched.deviceOnline) return { ...dispatched, ok: false, error: 'Target camera device is currently offline.' };
      const waited = await waitForDeviceCommandResult(bridge, {
        sessionId, deviceId: dispatched.deviceId, commandId: dispatched.commandId,
        timeoutMs: photoWaitTimeoutMs, pollIntervalMs: photoPollIntervalMs, signal,
      });
      if (!waited.ok) return { ok: false, deviceId: dispatched.deviceId,
        commandId: dispatched.commandId, status: waited.status, error: waited.error };
      const cmdRes = waited.result || {};
      if (cmdRes.ok === false) {
        return { ok: false, deviceId: dispatched.deviceId, commandId: dispatched.commandId,
          frameCount: 0, error: cmdRes.error || 'Camera did not return an authorized image attachment.' };
      }
      return presentDeviceImages(bridge, { ...cmdRes, deviceId: dispatched.deviceId, commandId: dispatched.commandId }, {
        turnId, memberId, workspaceDir, signal, onToolAttachments, maxFrames, question, analyzeIfNeeded, execution,
      });
    },
  };
}
