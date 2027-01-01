import { redactToolOutputSecrets } from '../toolGuards.mjs';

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
  if (kind === 'webpage') {
    const { url, title } = content;
    return keys.every((key) => ['url', 'title'].includes(key))
      && typeof url === 'string' && url.length <= 2048 && /^https?:\/\/[^/?#]+/i.test(url) && URL.canParse(url)
      && !/[\s\x00-\x1f\x7f-\x9f\\#]|%(?:0[0-9a-f]|1[0-9a-f]|7f)|^https?:\/\/[^/?#]*@/i.test(url)
      && (title === undefined || (typeof title === 'string' && title.trim() && title.length <= card.title.maxLength
        && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(title)));
  }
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

function sensitive(value) {
  const text = value.replace(/(?:%[\da-f]{2})+/gi, (part) => Buffer.from(part.replaceAll('%', ''), 'hex').toString())
    .normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
  if (redactToolOutputSecrets(text).redacted
    || /-----BEGIN [\w ]*PRIVATE KEY|gh[pousr]_|github_pat_|\bsk-[\w-]{12,}|eyJ[\w-]+\.[\w-]+|\bbearer\s+\S|\bbasic\s+[\w+/]{12,}={0,2}|(?:authorization|cookie|password|passwd|pwd|secret|token|credential|api[-_ ]?key|accesskey|accountkey|storage_key|database_url|connection_string|signature|\bsig|\bkey|密码|密钥|验证码)["']?\s*[:=]|file:\/\//i.test(text)) return true;
  for (const [link] of text.matchAll(/https?:\/\/[^\s<>"'()，。]+/gi)) {
    if (!URL.canParse(link)) return true;
    const url = new URL(link);
    const host = url.hostname;
    if (url.username || url.password || !/[.:]/.test(host) || /(?:^|\.)(?:localhost|local|internal|lan|home|corp)\.?$/i.test(host)
      || /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host)
      || (host.startsWith('[') && !/^\[[23][a-f0-9]{3}:/i.test(host))) return true;
  }
  return false;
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
    description: 'screen_push 临时展示图片 image、卡片 card 或公网网页摘要 webpage（HTTP(S) url，可选 title）。机器人小屏 target=stackchan，浏览器副屏 target=stage，仅明确要求共享电视时 target=tv，禁止改投或展示隐私。图片也可用当前会话附件。清屏传 kind=clear 或 clear=true。网页聊天保留原图或原始公网链接，口头简短确认。电视和副屏回执不证明实际显示。',
    parameters: { type: 'object', required: ['target'], additionalProperties: false, properties: {
      target: { type: 'string', enum: [...routes.keys()] },
      kind: { type: 'string', enum: ['image', 'card', 'webpage', 'clear'] },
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
      if (target === 'tv' && Object.values(content).flat().some(sensitive)) return fail('SCREEN_SHARED_PRIVACY_BLOCKED');
      if (kind === 'webpage' && sensitive(content.url)) return fail('SCREEN_INVALID_PARAMS');
      const receipt = await dispatch('screen_push', deviceId, payload);
      if (receipt.ok !== true) {
        if (receipt.deviceOnline === false) return fail('GATEWAY_OFFLINE');
        if (receipt.httpStatus === 400) return fail(receipt.code === 'SCREEN_SHARED_PRIVACY_BLOCKED' ? receipt.code : 'SCREEN_INVALID_PARAMS');
        if (receipt.httpStatus === 403 && content.url?.startsWith('/api/attachments/')) return fail('IMAGE_ATTACHMENT_DENIED');
        return fail(receipt.code || 'SCREEN_UNCONFIRMED');
      }
      if (!receipt.commandId || receipt.code !== 'OK' || receipt.target !== target || receipt.route !== route
        || receipt.cleared !== clear || receipt.displayed !== !clear || receipt.durationSec !== (clear ? 0 : durationSec)) {
        return fail('SCREEN_UNCONFIRMED');
      }
      const evidence = target === 'stackchan' ? '固件已确认。' : '已提交至目标屏幕，未验证实际画面。';
      const hint = kind === 'webpage' ? '请在网页聊天保留原始公网链接，口头简短确认，不朗读网址。'
        : kind === 'image' ? '请在网页回复保留原图。' : '';
      return { ok: true, target, route, displayed: !clear, cleared: clear, durationSec: receipt.durationSec, code: 'OK', hint: evidence + hint };
    },
  }];
}
