import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImageProcess } from './screenImage.mjs';

const fonts = process.platform === 'win32' ? [
  join(process.env.WINDIR || 'C:\\Windows', 'Fonts', 'msyh.ttc'),
  join(process.env.WINDIR || 'C:\\Windows', 'Fonts', 'simhei.ttf'),
] : [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/System/Library/Fonts/PingFang.ttc',
];
const cjkFont = fonts.find(existsSync);
const latinFont = [cjkFont, '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  join(process.env.WINDIR || 'C:\\Windows', 'Fonts', 'arial.ttf')].find((file) => file && existsSync(file));

export function cardBody({ markdown, body, bullets }) {
  return [markdown || body, ...(bullets || []).map((line) => `- ${line}`)].filter(Boolean).join('\n');
}

// The three runtimes ship independently. Reject malformed forwarded cards before any file or process work.
export function validCard(card) {
  const { title, markdown, body, bullets, theme } = card;
  const limits = { title: 120, subtitle: 160, footer: 160, markdown: 4096, body: 4096 };
  const valid = (s, n) => typeof s === 'string' && s.length <= n && s.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s);
  return Object.keys(card).every((key) => ['theme', 'bullets'].includes(key)
    || (Object.hasOwn(limits, key) && valid(card[key], limits[key])))
    && (theme === undefined || ['dark', 'light'].includes(theme))
    && (bullets === undefined || (Array.isArray(bullets) && bullets.length > 0 && bullets.length <= 12 && bullets.every((s) => valid(s, 200))))
    && !(markdown && body) && Boolean(title || markdown || body || bullets);
}

function wrap(text, columns, rows) {
  const lines = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = '', width = 0;
    for (const ch of paragraph.trim().replace(/\s+/g, ' ')) {
      const advance = /[ -~]/.test(ch) && !/[MW@%#&mw]/.test(ch) ? 0.72 : 1.05;
      if (width + advance > columns) {
        lines.push(line);
        line = '';
        width = 0;
      }
      line += ch;
      width += advance;
    }
    if (line) lines.push(line);
    if (lines.length > rows) break;
  }
  if (lines.length <= rows) return lines;
  lines[rows - 1] = [...lines[rows - 1]].slice(0, -2).join('') + '…';
  return lines.slice(0, rows);
}

async function jpeg(data, filter, options) {
  const output = await runImageProcess(data, [
    '-vf', filter, '-pix_fmt', 'yuvj420p', '-threads', '1', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe',
  ], { ...options, maxBuffer: 8 * 1024 * 1024 });
  if (output.length < 4 || output.readUInt16BE(0) !== 0xffd8 || output.readUInt16BE(output.length - 2) !== 0xffd9) {
    throw new Error('IMAGE_TRANSCODE_FAILED');
  }
  return output;
}

export function normalizeTvImage(data) {
  return jpeg(data, 'scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black,setsar=1');
}

export function renderWebpage({ title, subtitle, body, thumbnail }, target) {
  return renderCard({ title, subtitle, ...(body ? { body } : {}) }, target, { webpage: true, thumbnail });
}

export async function renderCard(card, target, { webpage = false, thumbnail } = {}) {
  if (!validCard(card) || !['tv', 'stackchan'].includes(target)) throw new Error('SCREEN_INVALID_PARAMS');
  const small = target === 'stackchan';
  const [width, height, inset, title, body, detail] = small ? [320, 240, 14, 24, 18, 14] : [1920, 1080, 100, 88, 60, 44];
  const dark = card.theme !== 'light';
  const [background, foreground, accent] = dark ? ['101824', 'ffffff', '82e8de'] : ['f8fafc', '101824', '005951'];
  const content = cardBody(card);
  const font = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u
    .test([card.title, card.subtitle, content, card.footer].join('')) ? cjkFont : latinFont;
  if (!font) throw new Error('IMAGE_FONT_UNAVAILABLE');
  const cwd = await mkdtemp(join(tmpdir(), 'screen-card-'));
  try {
    const filters = [];
    const textWidth = width - 2 * inset - (thumbnail ? 660 : 0);
    const columns = (size) => textWidth / size;
    if (thumbnail) {
      filters.push('scale=600:600:force_original_aspect_ratio=decrease:force_divisible_by=2',
        `pad=1920:1080:1820-iw:(oh-ih)/2:0x${background}`, 'setsar=1');
    }
    const fontPath = font.replaceAll('\\', '/').replace(':', '\\:');
    // Keep user text out of the filter language (including percent expansion).
    async function line(text, y, size, color, x = inset) {
      const name = `line-${filters.length}.txt`;
      await writeFile(join(cwd, name), text, { mode: 0o600 });
      filters.push(`drawtext=fontfile='${fontPath}':textfile=${name}:expansion=none:fontsize=${size}:fontcolor=0x${color}:x=${x}:y=${y}`);
    }
    let y = inset;
    for (const [text, size, color] of [[card.title, title, accent], [card.subtitle, detail, foreground]]) {
      if (!text) continue;
      if (webpage && size === detail) {
        const pad = small ? 4 : 14;
        const label = wrap(text, columns(size) - 1, 1)[0];
        const badge = Math.min(textWidth, Math.ceil(label.length * size * 1.05) + 2 * pad);
        filters.push(`drawbox=x=${inset}:y=${y}:w=${badge}:h=${size + 2 * pad}:color=0x${accent}:t=fill`);
        await line(label, y + pad, size, background, inset + pad);
        y += 2 * pad;
      } else await line(wrap(text, columns(size), 1)[0], y, size, color);
      y += Math.ceil(size * 1.45);
    }
    if (y > inset) y += small ? 6 : 36;
    const step = Math.ceil(body * 1.35);
    const bottom = height - inset - (card.footer ? Math.ceil(detail * 1.8) : 0);
    for (const text of wrap(content, columns(body), Math.floor((bottom - y) / step))) {
      await line(text, y, body, foreground);
      y += step;
    }
    if (card.footer) await line(wrap(card.footer, columns(detail), 1)[0], height - inset - detail, detail, accent);
    const canvas = thumbnail ? undefined : `color=c=0x${background}:s=${width}x${height}`;
    return await jpeg(thumbnail, filters.join(','), { cwd, canvas });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
