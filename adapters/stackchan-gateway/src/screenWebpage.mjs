import { isIP } from 'node:net';
import { codec, downloadPublic, publicAddress, withDownloadDeadline } from './screenImage.mjs';

// The gateway is distributed without the host toolGuards module. Check even partial
// key headers and short assignments: a visible excerpt can end inside a credential.
const credential = /-----BEGIN [\w ]*PRIVATE KEY|gh[pousr]_|github_pat_|\bsk-[\w-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[\w-]+\.[\w-]+|\bbearer\s+\S|\bbasic\s+[\w+/]{12,}={0,2}|(?:authorization|cookie|password|passwd|pwd|secret|token|credential|api[-_ ]?key|accesskey|accountkey|storage_key|database_url|connection_string|signature|\bsig|\bkey|密码|密钥|验证码)["']?\s*[:=]|file:\/\//i;

function decoded(text) {
  return text.replace(/(?:%[\da-f]{2})+/gi, (part) => Buffer.from(part.replaceAll('%', ''), 'hex').toString())
    .normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
}

export function checkSharedText(text) {
  const value = decoded(text);
  if (credential.test(value)) throw new Error('SCREEN_SHARED_PRIVACY_BLOCKED');
  for (const [link] of value.matchAll(/https?:\/\/[^\s<>"'()，。]+/gi)) {
    if (!URL.canParse(link)) throw new Error('SCREEN_SHARED_PRIVACY_BLOCKED');
    const url = new URL(link);
    const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
    if (url.username || url.password || (isIP(host) ? !publicAddress(host)
      : !host.includes('.') || /\.(?:localhost|local|internal|lan|home|corp)$/i.test(host))) {
      throw new Error('SCREEN_SHARED_PRIVACY_BLOCKED');
    }
  }
}

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', sol: '/', equals: '=' };

function decodeEntities(text) {
  return text.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (raw, key) => {
    if (key[0] !== '#') return entities[key.toLowerCase()] ?? raw;
    const n = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ' ';
  });
}

function clean(text) {
  const value = decodeEntities(text);
  const plain = value.includes('<') ? scan(value).fallback : value;
  return plain.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();
}

function bounded(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…';
}

function metadata(tag, values) {
  let name, content;
  const attrs = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const [, key, quoted, single, bare] of tag.matchAll(attrs)) {
    const value = quoted ?? single ?? bare ?? '';
    if (/^(?:name|property)$/i.test(key)) name = value.trim().toLowerCase();
    if (/^content$/i.test(key)) content = value;
  }
  if (content && ['og:title', 'og:description', 'description', 'og:image'].includes(name)) {
    values[name] ||= content;
  }
}

// Single forward scan. Never interpret attributes outside metadata, or expose
// the remainder of a truncated tag, comment or raw-text element as visible text.
function scan(source) {
  const meta = {};
  let title = '', paragraphs = '', fallback = '';
  let inTitle = false, inParagraph = false;
  const tag = /<(\/?)([a-z][\w:.-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/iy;
  const ignored = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'svg', 'object', 'textarea']);
  let tokens = 0;
  for (let at = 0; at < source.length;) {
    if (++tokens > 100_000) throw new Error('WEBPAGE_INVALID_DATA');
    const start = source.indexOf('<', at);
    const text = source.slice(at, start < 0 ? undefined : start);
    if (inTitle) title += text;
    else {
      if (inParagraph) paragraphs += text;
      fallback += text;
    }
    if (start < 0) break;
    if (source.startsWith('<!--', start)) {
      const end = source.indexOf('-->', start + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    tag.lastIndex = start;
    const match = tag.exec(source);
    if (!match) {
      if (/^[a-z/]/i.test(source[start + 1] || '')) break;
      if (source[start + 1] === '!' || source[start + 1] === '?') {
        at = source.indexOf('>', start) + 1;
        if (!at) break;
      } else at = start + 1;
      continue;
    }
    at = tag.lastIndex;
    const [, closing, rawName] = match;
    const name = rawName.toLowerCase();
    if (!closing && ignored.has(name)) {
      const end = new RegExp(String.raw`</${name}[\s/]*>`, 'ig');
      end.lastIndex = at;
      if (!end.exec(source)) break;
      at = end.lastIndex;
    } else if (name === 'title') inTitle = !closing;
    else if (name === 'meta' && !closing && !inTitle) metadata(match[0], meta);
    else if (['p', 'div', 'br', 'li', 'section', 'article', 'h1', 'h2'].includes(name)) {
      if (name === 'p') inParagraph = !closing;
      paragraphs += ' ';
      fallback += ' ';
    }
  }
  return { title, paragraphs, fallback, meta };
}

function extract(source) {
  const { title, paragraphs, fallback, meta } = scan(source);
  return {
    title: clean(title) || clean(meta['og:title'] || ''),
    excerpt: clean(meta.description || '') || clean(meta['og:description'] || '') || clean(paragraphs) || clean(fallback),
    image: decodeEntities(meta['og:image'] || '').trim(),
  };
}

async function project({ url, title, target }, deps, signal) {
  const shared = target === 'tv';
  const checkUrl = (link) => {
    if (shared) checkSharedText(link);
    else if (credential.test(decoded(link))) throw new Error('WEBPAGE_INVALID_URL');
  };
  const options = { ...deps, checkUrl };
  const { data, url: final } = await downloadPublic(url, 'WEBPAGE', signal, options);
  if (data.includes(0)) throw new Error('WEBPAGE_INVALID_DATA');
  const page = extract(data.toString('utf8'));
  if (!page.title && !page.excerpt) throw new Error('WEBPAGE_INVALID_DATA');
  const heading = clean(title || '') || page.title || final.hostname;
  if (shared) {
    checkSharedText(heading);
    checkSharedText(page.excerpt);
  }
  const summary = {
    title: bounded(heading, 120), subtitle: bounded(final.hostname, 160), body: bounded(page.excerpt, 480),
  };
  if (shared && page.image && page.image.length <= 2048 && URL.canParse(page.image, final)) {
    try {
      const image = await downloadPublic(new URL(page.image, final).href, 'IMAGE', signal, options);
      codec(image.data);
      summary.thumbnail = image.data;
    } catch {
      signal.throwIfAborted();
      // An optional image is never forwarded to a renderer to retry remotely.
      (deps.logger ?? console).warn?.('[screen_push] WEBPAGE_THUMBNAIL_OMITTED');
    }
  }
  return summary;
}

export async function loadWebpage(page, deps = {}) {
  try {
    return await withDownloadDeadline('WEBPAGE', (signal) => project(page, deps, signal));
  } catch (err) {
    if (/^(?:WEBPAGE_[A-Z_]+|SCREEN_SHARED_PRIVACY_BLOCKED)$/.test(err?.message)) throw err;
    throw new Error('WEBPAGE_FETCH_FAILED', { cause: err });
  }
}
