const routes = new Map([['stackchan', 'rgb565'], ['tv', 'dlna'], ['stage', 'stage']]);
const text = (maxLength) => ({ type: 'string', minLength: 1, maxLength });
const card = {
  title: text(120), subtitle: text(160), markdown: text(4096), body: text(4096), footer: text(160),
  bullets: { type: 'array', items: text(200), minItems: 1, maxItems: 12 },
  theme: { type: 'string', enum: ['dark', 'light'] },
};

function validContent(kind, content) {
  const keys = Object.keys(content);
  if (kind === 'clear') return !keys.length;
  if (kind === 'image') return keys.length === 1 && typeof content.url === 'string' && content.url.trim() && content.url.length <= 2048;
  if (kind !== 'card' || (content.body && content.markdown)
    || !(content.title || content.markdown || content.body || content.bullets)) return false;
  return keys.every((key) => {
    const value = content[key];
    if (key === 'theme') return card.theme.enum.includes(value);
    if (key === 'bullets') return Array.isArray(value) && value.length && value.length <= card.bullets.maxItems
      && value.every((item) => typeof item === 'string' && item.trim() && item.length <= card.bullets.items.maxLength);
    return Object.hasOwn(card, key) && typeof value === 'string' && value.trim() && value.length <= card[key].maxLength;
  });
}

export function buildScreenPushTools(bridge, { sessionId, turnId, member, dispatch }) {
  // Direct sensory turns carry the member. Chief tools also run in background turns:
  // mount this shared-screen action only for a matching interactive Hub envelope.
  if (turnId && !member) {
    const active = bridge.activeTurns?.get(turnId);
    if (active?.sessionId !== sessionId || active.member?.screenPushEnabled !== true) return [];
  }
  return [{
    name: 'screen_push',
    description: '向指定屏幕临时推送图片或卡片。只有用户明确指定共享电视时才用 tv，禁止失败后改投电视。图片限公网 HTTP(S) 或当前会话附件，网页保留原图。清屏传 kind=clear 或 clear=true。电视和副屏回执不证明用户看到画面。',
    parameters: { type: 'object', required: ['target'], additionalProperties: false, properties: {
      target: { type: 'string', enum: [...routes.keys()] },
      kind: { type: 'string', enum: ['image', 'card', 'clear'] },
      url: text(2048), ...card,
      clear: { type: 'boolean' },
      durationSec: { type: 'integer', minimum: 3, maximum: 600, description: 'StackChan: 3–120 (15); TV and Stage: 5–600 (60).' },
      deviceId: { ...text(128), description: 'Optional gateway device selector.' },
      playerEntityId: { ...text(255), description: 'Optional Home Assistant DLNA selector for tv only.' },
    } },
    async execute(args = {}) {
      const { deviceId, ...payload } = args || {};
      const { target, playerEntityId, kind = payload.clear === true ? 'clear' : undefined, clear = kind === 'clear',
        durationSec = target === 'stackchan' ? 15 : 60, ...content } = payload;
      const route = routes.get(target);
      const fail = (code) => ({ ok: false, target: route ? target : '', route: route || '', displayed: false, cleared: false,
        durationSec: 0, code, error: code, hint: '未确认执行成功，请说明原因，不要自动改投其他屏幕。' });
      if (!route || clear !== (kind === 'clear') || !validContent(kind, content)
        || (deviceId !== undefined && (typeof deviceId !== 'string' || !deviceId || deviceId !== deviceId.trim() || deviceId.length > 128))
        || (playerEntityId !== undefined && (target !== 'tv' || typeof playerEntityId !== 'string'
          || playerEntityId.length > 255 || !/^media_player\.[a-z0-9_]+$/.test(playerEntityId)))
        || !Number.isInteger(durationSec) || (target === 'stackchan' ? durationSec < 3 || durationSec > 120 : durationSec < 5 || durationSec > 600)) {
        return fail('SCREEN_INVALID_PARAMS');
      }
      const receipt = await dispatch('screen_push', deviceId, payload);
      if (receipt.ok !== true) {
        if (receipt.deviceOnline === false) return fail('GATEWAY_OFFLINE');
        if (receipt.httpStatus === 400) return fail('SCREEN_INVALID_PARAMS');
        if (receipt.httpStatus === 403 && content.url?.startsWith('/api/attachments/')) return fail('IMAGE_ATTACHMENT_DENIED');
        return fail(receipt.code || 'SCREEN_UNCONFIRMED');
      }
      if (!receipt.commandId || receipt.code !== 'OK' || receipt.target !== target || receipt.route !== route
        || receipt.cleared !== clear || receipt.displayed !== !clear || receipt.durationSec !== (clear ? 0 : durationSec)) {
        return fail('SCREEN_UNCONFIRMED');
      }
      const evidence = target === 'stackchan' ? '固件已确认。' : '已提交至目标屏幕，未验证实际画面。';
      return { ok: true, target, route, displayed: !clear, cleared: clear, durationSec: receipt.durationSec, code: 'OK',
        hint: evidence + (kind === 'image' ? '请在网页回复保留原图。' : '') };
    },
  }];
}
