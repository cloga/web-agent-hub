(function initRelayInlineImages(globalScope) {
  'use strict';

  const RELAY_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const MAX_RELAY_INLINE_ATTACHMENTS = 4;
  const MAX_RELAY_INLINE_IMAGE_BASE64_CHARS = 680 * 1000;
  const MAX_RELAY_INLINE_TOTAL_BASE64_CHARS = 700 * 1000;

  function readBlobAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('无法读取本地图片'));
      reader.readAsDataURL(blob);
    });
  }

  function splitDataUrl(dataUrl) {
    const idx = dataUrl.indexOf(',');
    if (idx < 0) return { mime: '', base64: '' };
    const header = dataUrl.slice(0, idx);
    const match = /^data:([^;]+);base64$/i.exec(header);
    return { mime: match ? match[1].toLowerCase() : '', base64: dataUrl.slice(idx + 1) };
  }

  function replaceFilenameExtension(name, mime) {
    const extMap = { 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/png': '.png', 'image/gif': '.gif' };
    const ext = extMap[mime] || '.jpg';
    const base = String(name || 'image').replace(/\.[^./\\]+$/, '');
    return `${base || 'image'}${ext}`;
  }

  function loadImageElement(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片解码失败，无法纯中继传输')); };
      img.src = url;
    });
  }

  function canvasToBlob(canvas, mime, quality) {
    return new Promise((resolve) => {
      if (typeof canvas.toBlob !== 'function') { resolve(null); return; }
      canvas.toBlob((blob) => resolve(blob || null), mime, quality);
    });
  }

  async function compressImageForRelay(file, maxBase64Chars) {
    const img = await loadImageElement(file);
    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const maxDims = [1600, 1280, 960, 720];
    const formats = ['image/webp', 'image/jpeg'];
    const qualities = [0.82, 0.68, 0.54, 0.42];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 Canvas 图片压缩');

    for (const maxDim of maxDims) {
      const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
      canvas.width = Math.max(1, Math.round(srcW * scale));
      canvas.height = Math.max(1, Math.round(srcH * scale));
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const fmt of formats) {
        for (const q of qualities) {
          const blob = await canvasToBlob(canvas, fmt, q);
          if (!blob || !RELAY_INLINE_IMAGE_MIMES.has(blob.type)) continue;
          const parsed = splitDataUrl(await readBlobAsDataUrl(blob));
          if (parsed.base64 && parsed.base64.length <= maxBase64Chars) {
            return { mime: parsed.mime || blob.type, base64: parsed.base64, size: blob.size };
          }
        }
      }
    }
    throw new Error('图片体积过大，压缩后仍超过纯中继实时消息上限（约 500 KB）');
  }

  async function prepareRelayInlineImage(file, remainingBudgetChars) {
    const rawMime = String(file.type || '').toLowerCase();
    if (!RELAY_INLINE_IMAGE_MIMES.has(rawMime)) {
      throw new Error('纯中继模式仅支持 PNG / JPEG / WebP / GIF 图片（不落云端存储）');
    }
    const maxBase64 = Math.min(MAX_RELAY_INLINE_IMAGE_BASE64_CHARS, remainingBudgetChars);
    if (maxBase64 < 4000) {
      throw new Error('本轮纯中继图片总大小已接近上限，请减少图片数量或分轮发送');
    }
    const parsed = splitDataUrl(await readBlobAsDataUrl(file));
    if (parsed.base64 && parsed.base64.length <= maxBase64) {
      return {
        inline: true,
        filename: String(file.name || 'image.png').slice(0, 120),
        mime: rawMime,
        size: Number(file.size || Math.floor(parsed.base64.length * 0.75)),
        dataBase64: parsed.base64,
      };
    }
    const compressed = await compressImageForRelay(file, maxBase64);
    return {
      inline: true,
      filename: replaceFilenameExtension(file.name || 'image', compressed.mime).slice(0, 120),
      mime: compressed.mime,
      size: compressed.size,
      dataBase64: compressed.base64,
    };
  }

  function mergeInlineAttachmentPreviews(existingAttachments, incomingAttachments) {
    if (!Array.isArray(existingAttachments) || existingAttachments.length === 0) return incomingAttachments;
    if (!Array.isArray(incomingAttachments) || incomingAttachments.length === 0) return existingAttachments;
    return incomingAttachments.map((att, idx) => {
      if (att && att.inline === true && !att.dataBase64) {
        const prev = existingAttachments[idx];
        if (prev && prev.inline === true && typeof prev.dataBase64 === 'string' && prev.dataBase64
          && (!att.filename || !prev.filename || att.filename === prev.filename)) {
          return { ...att, dataBase64: prev.dataBase64 };
        }
      }
      return att;
    });
  }

  function resolveAttachmentImageSrc(att) {
    if (!att || !att.mime || !att.mime.startsWith('image/')) return '';
    if (att.url) return att.url;
    if (att.inline && att.dataBase64) return `data:${att.mime};base64,${att.dataBase64}`;
    return '';
  }

  function createAttachmentThumbNode(att, imageSrc, onPreview) {
    const label = att.filename || '图片';
    const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'attachment-thumb-btn', title: `点击预览图片：${label}` });
    btn.setAttribute('aria-label', `预览图片 ${label}`);
    btn.appendChild(Object.assign(document.createElement('img'), { className: 'attachment-thumb', loading: 'lazy', src: imageSrc, alt: label }));
    btn.addEventListener('click', () => onPreview({ url: imageSrc, filename: label, size: att.size || 0 }));
    return btn;
  }

  function prepareNextRelayAttachment(file, pendingAttachments) {
    const used = Array.isArray(pendingAttachments)
      ? pendingAttachments.reduce((sum, att) => sum + (att?.inline && typeof att.dataBase64 === 'string' ? att.dataBase64.length : 0), 0)
      : 0;
    return prepareRelayInlineImage(file, MAX_RELAY_INLINE_TOTAL_BASE64_CHARS - used);
  }

  const api = {
    RELAY_INLINE_IMAGE_MIMES,
    MAX_RELAY_INLINE_ATTACHMENTS,
    MAX_RELAY_INLINE_IMAGE_BASE64_CHARS,
    MAX_RELAY_INLINE_TOTAL_BASE64_CHARS,
    prepareRelayInlineImage,
    prepareNextRelayAttachment,
    resolveAttachmentImageSrc,
    createAttachmentThumbNode,
    mergeInlineAttachmentPreviews,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (globalScope && typeof globalScope === 'object') {
    globalScope.RelayInlineImages = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
