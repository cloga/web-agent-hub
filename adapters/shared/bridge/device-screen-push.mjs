import { redactToolOutputSecrets } from '../toolGuards.mjs';
import { STACKCHAN_SCREEN } from './device-screen-image.mjs';

const routes = new Map([['stackchan', 'rgb565'], ['tv', 'dlna'], ['stage', 'stage']]);
const attachment = /^\/api\/attachments\/([\w-][\w.-]{0,119})\/([\w-][\w.-]{0,119})$/;
const hints = {
  IMAGE_INVALID_URL: 'Use a public HTTP(S) image URL (max 2048) or the current session attachment URL, not a local file path.',
  IMAGE_BLOCKED_ADDRESS: 'Use a public image URL or a session attachment. Localhost and private network addresses are blocked.',
  IMAGE_ATTACHMENT_DENIED: 'Use attachments[0].url from device_take_photo in this session, not localPath or another session.',
  WEBPAGE_BLOCKED_ADDRESS: 'Use a public webpage URL, not a local or private network address.',
  SCREEN_SHARED_PRIVACY_BLOCKED: 'Remove sensitive content from the URL and title before sharing on TV.',
  SCREEN_INVALID_PARAMS: 'Check target, kind, content fields, selectors and durationSec against the screen_push schema.',
};
const text = (maxLength) => ({ type: 'string', minLength: 1, maxLength });
const card = {
  title: text(120), subtitle: text(160), markdown: text(4096), body: text(4096), footer: text(160),
  bullets: { type: 'array', items: text(200), minItems: 1, maxItems: 12 },
  theme: { type: 'string', enum: ['dark', 'light'] },
};

function privateHost(host) {
  return !/[.:]/.test(host) || /(?:^|\.)(?:localhost|local|internal|lan|home|corp)\.?$/i.test(host)
    || /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host)
    || (host.startsWith('[') && !/^\[[23][a-f0-9]{3}:/i.test(host));
}

function imageSource(raw, hubUrl) {
  const invalid = { code: 'IMAGE_INVALID_URL' };
  const badPath = { ...invalid, hint: 'Use a session attachment /api/attachments/member/id (1..120 characters per segment, no query or fragment).' };
  if (typeof raw !== 'string' || raw.length > 2048) return invalid;
  if (raw.startsWith('/api/attachments/')) return attachment.test(raw) ? { url: raw } : badPath;
  if (!/^https?:\/\/[^/?#]+/i.test(raw) || !URL.canParse(raw) || /^https?:\/\/[^/?#]*@/i.test(raw)
    || /[\s\x00-\x1f\x7f-\x9f\\#]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(raw)) return invalid;
  const url = new URL(raw);
  if (URL.canParse(hubUrl) && url.origin === new URL(hubUrl).origin && url.pathname.startsWith('/api/attachments/')) {
    return raw.replace(/^https?:\/\/[^/]+/i, '') === url.pathname && attachment.test(url.pathname) ? { url: url.pathname } : badPath;
  }
  return privateHost(url.hostname) ? { code: 'IMAGE_BLOCKED_ADDRESS' } : { url: raw };
}

function validContent(kind, content, target) {
  const keys = Object.keys(content);
  if (kind === 'camera') {
    const { cameraDeviceId: id, refreshSec, streamFormat, renew, ...extra } = content;
    return !Object.keys(extra).length
      && (renew === undefined || (target !== 'stackchan' && typeof renew === 'boolean'))
      && (id === undefined || (typeof id === 'string' && id.trim() === id && /^[\p{L}\p{N}_.: -]{1,80}$/u.test(id) && !sensitive(id)))
      && (refreshSec === undefined || (target === 'stackchan' && Number.isInteger(refreshSec) && refreshSec >= 3 && refreshSec <= 15))
      && (streamFormat === undefined || (target === 'tv' && ['hls', 'mpegts'].includes(streamFormat)));
  }
  if (kind === 'clear') return !keys.length;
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
    if (url.username || url.password || privateHost(url.hostname)) return true;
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
    description: 'screen_push 展示图片 image（含当前会话附件）、卡片 card、公网网页摘要 webpage 或摄像头/小车第一视角 camera。小屏 target=stackchan，副屏 target=stage，仅明确要求共享电视时 target=tv。屏幕或摄像头不明先确认，禁止改投或展示隐私。清屏用 kind=clear 或 clear=true。网页保留原图或原始公网链接，口头简报实际 mode 和播放核验结果，勿把提交当作已显示。失败时直接如实回报返回错误，不要串联 device_get_diagnostics 或 grep/read 循环。',
    parameters: { type: 'object', required: ['target'], additionalProperties: false, properties: {
      target: { type: 'string', enum: [...routes.keys()] },
      kind: { type: 'string', enum: ['image', 'card', 'webpage', 'camera', 'clear'] },
      cameraDeviceId: { ...text(80), description: 'Registered camera or robot ID or unambiguous name, never a URL.' },
      renew: { type: 'boolean', description: 'TV/Stage camera only. Extend a matching active cast in place before expiry; does not start a new cast.' },
      refreshSec: { type: 'integer', minimum: 3, maximum: 15, description: 'StackChan camera snapshots only.' },
      streamFormat: { type: 'string', enum: ['hls', 'mpegts'], description: 'TV camera only; defaults to hls.' },
      url: { ...text(2048), description: 'Image: public HTTP(S) or current-session attachments[0].url, never localPath. Optional title. Webpage: public HTTP(S) only.' }, ...card,
      clear: { type: 'boolean' },
      durationSec: { type: 'integer', minimum: STACKCHAN_SCREEN.min, maximum: 1800, description: 'StackChan: 3–30 (10); TV and Stage: 5–600 (60); camera: TV 15–1800, Stage 5–1800 (300).' },
      deviceId: { ...text(128), description: 'Optional gateway device selector.' },
      playerEntityId: { ...text(255), description: 'Optional Home Assistant DLNA selector for tv only.' },
    } },
    async execute(args = {}) {
      const { deviceId, ...payload } = args || {};
      const { target, playerEntityId, kind = payload.clear === true ? 'clear' : undefined, clear = kind === 'clear',
        durationSec = target === 'stackchan' ? STACKCHAN_SCREEN.defaultSec : kind === 'camera' ? 300 : 60, ...content } = payload;
      const route = routes.get(target);
      const fail = (code, reason = hints[code]) => ({ ok: false, target: route ? target : '', route: route || '', displayed: false, cleared: false,
        durationSec: 0, code, error: reason || code, hint: `${reason ? `${reason} ` : ''}未确认执行成功，请说明原因，不要自动改投其他屏幕。` });
      const invalid = reason => fail('SCREEN_INVALID_PARAMS', reason);
      if (!route) return invalid('Select one target: stackchan, stage or tv.');
      if (clear !== (kind === 'clear')) return invalid('clear must be boolean and match kind=clear.');
      if (deviceId !== undefined && (typeof deviceId !== 'string' || !deviceId || deviceId !== deviceId.trim() || deviceId.length > 128)) {
        return invalid('deviceId must be a gateway ID (1..128 characters).');
      }
      if (playerEntityId !== undefined && (target !== 'tv' || typeof playerEntityId !== 'string'
        || playerEntityId.length > 255 || !/^media_player\.[a-z0-9_]+$/.test(playerEntityId))) {
        return invalid('Only tv accepts playerEntityId in media_player.name format.');
      }
      const min = target === 'stackchan' ? STACKCHAN_SCREEN.min : kind === 'camera' && target === 'tv' ? 15 : 5;
      const max = target === 'stackchan' ? STACKCHAN_SCREEN.max : kind === 'camera' ? 1800 : 600;
      if (!Number.isInteger(durationSec) || durationSec < min || durationSec > max) {
        return invalid(`durationSec must be an integer in ${min}..${max} for this target and kind.`);
      }
      if (kind === 'image') {
        if (Object.keys(content).some(key => !['url', 'title'].includes(key))) return invalid('Image content accepts only url and optional title.');
        const { title } = content;
        if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > card.title.maxLength || /[\x00-\x1f\x7f-\x9f]/.test(title))) {
          return invalid('title must contain 1..120 characters without controls.');
        }
        const source = imageSource(content.url, bridge.hubUrl);
        if (source.code) return fail(source.code, source.hint);
        payload.url = source.url;
        content.url = source.url;
      } else if (!validContent(kind, content, target)) {
        if (kind === 'clear') return invalid('Do not include content when clearing a screen.');
        if (kind === 'webpage') return invalid('Use a public HTTP(S) url (max 2048) and optional title only.');
        if (kind === 'card') return invalid('Use a title, bullets, body or markdown. Do not combine body and markdown.');
        if (kind === 'camera') return invalid('Use a registered cameraDeviceId, refreshSec only on StackChan, streamFormat only on TV and renew only on TV or Stage.');
        return invalid('Select kind: image, card, webpage, camera or clear.');
      }
      if (target === 'tv' && Object.values(content).flat().some(value => typeof value === 'string' && sensitive(value))) {
        return fail('SCREEN_SHARED_PRIVACY_BLOCKED');
      }
      if (kind === 'webpage' && sensitive(content.url)) return fail('SCREEN_INVALID_PARAMS');
      if (target === 'stackchan' && !clear) payload.durationSec = durationSec;
      const receipt = await dispatch('screen_push', deviceId, payload);
      if (receipt.ok !== true) {
        if (receipt.code === 'CAMERA_AMBIGUOUS') return { ...fail(receipt.code), hint: '请先向用户确认摄像头，不要自动选择。',
          candidates: Array.isArray(receipt.candidates) ? receipt.candidates.filter(id => typeof id === 'string' && /^[\w.-]{1,80}$/.test(id)) : [] };
        if (receipt.deviceOnline === false) return fail('GATEWAY_OFFLINE');
        if (receipt.httpStatus === 400) {
          const code = Object.hasOwn(hints, receipt.code) ? receipt.code : 'SCREEN_INVALID_PARAMS';
          return fail(code, `Hub HTTP 400: ${hints[code]}`);
        }
        if (receipt.httpStatus === 403 && content.url?.startsWith('/api/attachments/')) return fail('IMAGE_ATTACHMENT_DENIED');
        return fail(receipt.code || 'SCREEN_UNCONFIRMED');
      }
      const tvCamera = target === 'tv' && kind === 'camera';
      if (!receipt.commandId || receipt.code !== 'OK' || receipt.target !== target || receipt.route !== route
        || receipt.cleared !== clear || (tvCamera ? typeof receipt.displayed !== 'boolean' : receipt.displayed !== !clear)
        || receipt.durationSec !== (clear ? 0 : durationSec)) {
        return fail('SCREEN_UNCONFIRMED');
      }
      const evidence = target === 'stackchan' ? '固件已确认。' : '已提交至目标屏幕，未验证实际画面。';
      if (kind === 'camera') {
        const { mode, cameraDeviceId, playerState } = receipt;
        const expected = target === 'stackchan' ? (content.refreshSec ? 'snapshot_refresh' : 'snapshot')
          : target === 'stage' ? 'live_mjpeg' : `live_${content.streamFormat || 'hls'}`;
        const retainedTransport = tvCamera && content.renew && !content.streamFormat && mode === 'live_mpegts';
        if ((content.renew === true) !== (receipt.renewed === true)
          || (mode !== expected && !retainedTransport && !(mode === 'snapshot' && target !== 'stackchan'))
          || typeof cameraDeviceId !== 'string' || !/^[\w.-]{1,80}$/.test(cameraDeviceId)) return fail('SCREEN_UNCONFIRMED');
        const verified = receipt.playbackVerified === true && ['playing', 'buffering'].includes(playerState);
        const form = { snapshot: '静态快照', snapshot_refresh: '周期刷新快照', live_mjpeg: 'MJPEG 直播', live_hls: 'HLS 直播', live_mpegts: 'MPEG-TS 直播' }[mode];
        const displayed = receipt.displayed && (!tvCamera || (verified && playerState === 'playing'));
        return { ok: true, target, route, displayed, cleared: false, durationSec, code: 'OK', mode, cameraDeviceId,
          ...(receipt.renewed === true && { renewed: true }),
          ...(target === 'tv' && { playerState, playbackVerified: verified }),
          hint: `${form}：${target === 'tv' && verified ? `播放器状态 ${playerState}，不代表已看到画面。` : evidence}` };
      }
      const hint = kind === 'webpage' ? '请在网页聊天保留原始公网链接，口头简短确认，不朗读网址。'
        : kind === 'image' ? '请在网页回复保留原图。' : '';
      return { ok: true, target, route, displayed: !clear, cleared: clear, durationSec: receipt.durationSec, code: 'OK', hint: evidence + hint };
    },
  }];
}
