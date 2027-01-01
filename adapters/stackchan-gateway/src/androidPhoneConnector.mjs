import { createAndroidPhoneAdb, PHONE_ERRORS } from './androidPhoneAdb.mjs';

const codes = new Set([...Object.values(PHONE_ERRORS), 'PHONE_COMMAND_FAILED', 'PHONE_UPLOAD_FAILED']);
const validSession = id => typeof id === 'string' && /^[\w-][\w.-]{0,63}$/.test(id);

export function phoneDiagnostics(status) {
  if (typeof status?.adbAvailable !== 'boolean') return null;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return {
    adbAvailable: status.adbAvailable,
    deviceCount: count(status.deviceCount),
    allowedAppsCount: count(status.allowedAppsCount),
  };
}

function privateImage(attachment) {
  const { attachmentId, url, size } = attachment || {};
  if (typeof attachmentId !== 'string' || !/^tv_[\w.-]+\.png$/.test(attachmentId)
    || typeof url !== 'string' || !/^\/api\/attachments\/[\w.-]+\/[\w.-]+$/.test(url)
    || !url.endsWith(`/${attachmentId}`)) return null;
  return { attachmentId, url, filename: 'phone.png', mime: 'image/png', ...(Number.isSafeInteger(size) ? { size } : {}) };
}

export function projectPhoneResult(action, result, limit = 120) {
  const out = { ok: result?.ok === true };
  if (codes.has(result?.code)) out.code = result.code;
  if (action === 'phone_status') Object.assign(out, phoneDiagnostics(result), { ready: result?.ready === true });
  if (action === 'phone_action' && result?.sent === true) out.sent = true;
  if (action === 'phone_screenshot' && validSession(result?.sessionId)) out.sessionId = result.sessionId;
  if (!out.ok) return { ...out, code: out.code || 'PHONE_COMMAND_FAILED' };
  if (action === 'phone_screenshot') {
    const image = privateImage(result.attachments?.[0]);
    if (!out.sessionId || !image) return { ok: false, code: 'PHONE_UPLOAD_FAILED', sessionId: out.sessionId };
    return { ...out, frameCount: 1, attachments: [image] };
  }
  if (action === 'phone_snapshot' || action === 'phone_action') {
    if (action === 'phone_snapshot' && typeof result.packageName === 'string') out.packageName = result.packageName;
    if (result.truncated === true) out.truncated = true;
    for (const field of action === 'phone_snapshot' ? ['tree', 'diff'] : ['diff']) {
      if (typeof result[field] !== 'string') continue;
      const lines = result[field].split('\n', limit + 1);
      if (lines.length > limit) out.truncated = true;
      // Editable labels can contain text entered earlier, including in a removed diff line.
      out[field] = lines.slice(0, limit).map(line => line.replace(/^((?:[+~-] )?@e\d+ input) .+$/, '$1 [redacted]')).join('\n');
    }
  }
  return out;
}

export function createAndroidPhoneConnector({ androidPhone, androidController, hubClient }) {
  const controller = androidController || createAndroidPhoneAdb(androidPhone);
  let diagnostics = null;
  return {
    diagnostics: () => diagnostics,
    async phoneStatus({ serial } = {}) {
      const status = await controller.getStatus({ serial });
      diagnostics = phoneDiagnostics({
        adbAvailable: status.adbAvailable, deviceCount: status.devices?.length, allowedAppsCount: status.allowedAppCount,
      });
      return projectPhoneResult('phone_status', { ...status, ...diagnostics });
    },
    async phoneSnapshot({ serial, maxElements = 120 } = {}) {
      if (!Number.isInteger(maxElements) || maxElements < 10 || maxElements > 120) return { ok: false, code: PHONE_ERRORS.INVALID_ACTION };
      return projectPhoneResult('phone_snapshot', await controller.snapshot({ serial }), maxElements);
    },
    async phoneAction(request) {
      return projectPhoneResult('phone_action', await controller.executeAction(request));
    },
    async phoneScreenshot({ serial, sessionId } = {}) {
      if (!validSession(sessionId)) return { ok: false, code: PHONE_ERRORS.INVALID_ACTION };
      const frame = await controller.captureScreenshot({ serial });
      if (!frame.ok) return projectPhoneResult('phone_screenshot', { ...frame, sessionId });
      if (frame.buffer.length > 2 * 1024 * 1024) return { ok: false, code: PHONE_ERRORS.SCREEN_TOO_LARGE, sessionId };
      try {
        const image = await hubClient.uploadAttachment(sessionId, {
          buffer: frame.buffer, filename: 'phone.png', mime: 'image/png', sessionScoped: true,
        });
        return projectPhoneResult('phone_screenshot', { ok: true, sessionId, attachments: [image] });
      } catch {
        return { ok: false, code: 'PHONE_UPLOAD_FAILED', sessionId };
      }
    },
  };
}
