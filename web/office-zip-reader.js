(() => {
  'use strict';

  const MAX_ZIP_ENTRIES = 500;
  const MAX_ZIP_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
  const SAFE_IMAGE_MIMES = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
  });

  function isSafeZipPath(rawName) {
    const norm = String(rawName || '').replace(/\\/g, '/').trim();
    if (!norm || norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || norm.includes('\0')) return false;
    return !norm.split('/').some((p) => p === '..');
  }

  function normalizeZipPath(baseDir, target) {
    const raw = String(target || '').replace(/\\/g, '/').trim();
    if (!raw || /^(?:https?:|mailto:|data:|javascript:)/i.test(raw)) return '';
    const joined = raw.startsWith('/') ? raw.slice(1) : `${baseDir ? `${baseDir}/` : ''}${raw}`;
    const out = [];
    for (const seg of joined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (out.length === 0) return '';
        out.pop();
      } else {
        out.push(seg);
      }
    }
    return out.join('/');
  }

  async function inflateRawBytes(compressedBytes, maxBytes) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('当前浏览器不支持原生 ZIP 解压，请点击下载原文件查看。');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(compressedBytes).then(() => writer.close()).catch(() => {});
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch {}
            try { await writer.abort(); } catch {}
            throw new Error('压缩包解压体积超过安全上限。');
          }
          chunks.push(value);
        }
      }
      await writePromise;
    } finally {
      try { reader.releaseLock(); } catch {}
      try { writer.releaseLock(); } catch {}
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  async function unzipArchive(arrayBuffer, {
    maxEntries = MAX_ZIP_ENTRIES,
    maxTotalBytes = MAX_ZIP_UNCOMPRESSED_BYTES,
  } = {}) {
    const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 22) throw new Error('无效的 Office ZIP 压缩包。');

    const minEocd = Math.max(0, bytes.byteLength - 65557);
    let eocdPos = -1;
    for (let p = bytes.byteLength - 22; p >= minEocd; p -= 1) {
      if (view.getUint32(p, true) === 0x06054b50) { eocdPos = p; break; }
    }
    if (eocdPos < 0) throw new Error('未找到 ZIP 目录索引，请下载原文件查看。');

    const entryCount = view.getUint16(eocdPos + 10, true);
    const cdSize = view.getUint32(eocdPos + 12, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);
    if (entryCount === 0xffff || cdOffset === 0xffffffff || cdOffset + cdSize > bytes.byteLength) {
      throw new Error('不支持的 ZIP64 或损坏压缩包。');
    }
    if (entryCount > maxEntries) throw new Error(`压缩包条目数超过安全上限（${maxEntries}）。`);

    const decoder = new TextDecoder('utf-8');
    const files = new Map();
    let ptr = cdOffset;
    let totalUncompressed = 0;

    for (let i = 0; i < entryCount; i += 1) {
      if (ptr + 46 > bytes.byteLength || view.getUint32(ptr, true) !== 0x02014b50) {
        throw new Error('ZIP 目录项损坏。');
      }
      const method = view.getUint16(ptr + 10, true);
      const compSize = view.getUint32(ptr + 20, true);
      const uncompSize = view.getUint32(ptr + 24, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localOffset = view.getUint32(ptr + 42, true);

      const rawName = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
      ptr += 46 + nameLen + extraLen + commentLen;
      if (!isSafeZipPath(rawName)) throw new Error(`检测到不安全的压缩包路径：${rawName}`);
      if (rawName.endsWith('/')) continue;
      if (uncompSize > maxTotalBytes || totalUncompressed + uncompSize > maxTotalBytes) {
        throw new Error('压缩包解压体积超过安全上限。');
      }
      if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) {
        throw new Error('ZIP 文件头损坏。');
      }
      const lhNameLen = view.getUint16(localOffset + 26, true);
      const lhExtraLen = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd > bytes.byteLength) throw new Error('ZIP 数据区越界。');

      const rawSlice = bytes.subarray(dataStart, dataEnd);
      let content;
      if (method === 0) content = rawSlice.slice();
      else if (method === 8) content = await inflateRawBytes(rawSlice, maxTotalBytes - totalUncompressed);
      else throw new Error(`不支持的 ZIP 压缩算法（method=${method}）。`);

      totalUncompressed += content.byteLength;
      if (totalUncompressed > maxTotalBytes) throw new Error('压缩包解压体积超过安全上限。');
      files.set(rawName.replace(/\\/g, '/'), content);
    }
    return files;
  }

  function parseXmlDoc(bytes) {
    if (!bytes) return null;
    const doc = new DOMParser().parseFromString(new TextDecoder('utf-8').decode(bytes), 'application/xml');
    if (!doc || doc.getElementsByTagName('parsererror').length > 0) return null;
    return doc;
  }

  function childElements(node, localName = '') {
    const out = [];
    if (!node || !node.childNodes) return out;
    for (const ch of node.childNodes) {
      if (ch && ch.nodeType === 1 && (!localName || ch.localName === localName)) out.push(ch);
    }
    return out;
  }

  function descendantsByLocalName(node, localName) {
    const out = [];
    if (!node) return out;
    const stack = [node];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur !== node && cur.nodeType === 1 && cur.localName === localName) out.push(cur);
      if (!cur.childNodes) continue;
      for (let i = cur.childNodes.length - 1; i >= 0; i -= 1) {
        const ch = cur.childNodes[i];
        if (ch && ch.nodeType === 1) stack.push(ch);
      }
    }
    return out;
  }

  function attrByLocalName(node, name) {
    if (!node || !node.attributes) return '';
    for (const attr of node.attributes) {
      if (attr.localName === name || attr.name === name) return String(attr.value || '');
    }
    return '';
  }

  function relAttr(node, name = 'id') {
    if (!node || !node.attributes) return '';
    const prefixed = `r:${name}`;
    for (const attr of node.attributes) {
      if (attr.name === prefixed || (attr.localName === name && attr.namespaceURI && attr.namespaceURI.includes('relationships'))) {
        return String(attr.value || '');
      }
    }
    return attrByLocalName(node, name);
  }

  function parseRelationships(files, relsPath, baseDir) {
    const rels = new Map();
    const doc = parseXmlDoc(files.get(relsPath));
    if (!doc) return rels;
    for (const rel of descendantsByLocalName(doc.documentElement, 'Relationship')) {
      const id = attrByLocalName(rel, 'Id');
      const target = attrByLocalName(rel, 'Target');
      const mode = attrByLocalName(rel, 'TargetMode');
      if (!id || !target) continue;
      rels.set(id, mode.toLowerCase() === 'external'
        ? { external: true, target }
        : { external: false, target: normalizeZipPath(baseDir, target) });
    }
    return rels;
  }

  function createSafeImageNode(files, zipPath, blobUrls, alt = '内嵌图片') {
    if (!zipPath || !files.has(zipPath)) return null;
    const ext = zipPath.split('.').pop()?.toLowerCase() || '';
    const mime = SAFE_IMAGE_MIMES[ext];
    if (!mime) return null;
    const url = URL.createObjectURL(new Blob([files.get(zipPath)], { type: mime }));
    blobUrls.push(url);
    const img = document.createElement('img');
    img.className = 'dp-embedded-img';
    img.src = url;
    img.alt = alt;
    img.loading = 'lazy';
    return img;
  }

  function isSafeExternalHref(raw) {
    try {
      const u = new URL(String(raw || '').trim());
      return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:';
    } catch {
      return false;
    }
  }

  if (typeof window !== 'undefined') {
    window.HubOfficeZipReader = {
      unzipArchive,
      parseXmlDoc,
      childElements,
      descendantsByLocalName,
      attrByLocalName,
      relAttr,
      parseRelationships,
      createSafeImageNode,
      isSafeExternalHref,
    };
  }
})();
