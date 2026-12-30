(() => {
  'use strict';

  const INLINE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

  function extractPathBasename(rawPath) {
    const cleaned = String(rawPath || '').trim().replace(/^<|>$/g, '').replace(/\\/g, '/');
    const parts = cleaned.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : cleaned;
  }

  function isImageAttachment(att, fallbackPath = '') {
    if (att && typeof att.mime === 'string' && att.mime.toLowerCase().startsWith('image/')) {
      return true;
    }
    const name = (att && (att.filename || att.relativePath)) || fallbackPath || '';
    return INLINE_IMAGE_EXT_RE.test(String(name).split('?')[0]);
  }

  function normalizeFileMatchKey(raw) {
    return String(raw || '')
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      .replace(/[（(]/g, '(')
      .replace(/[）)]/g, ')')
      .replace(/[：:]/g, ':')
      .replace(/\s+/g, '')
      .toLowerCase();
  }

  function defaultCreateNavigationLink(href) {
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function createAttachmentsPreview(deps) {
    const {
      state,
      els,
      sendHostCommand,
      getActiveCapabilities,
      getHostInfo,
      getActiveSession,
      showMsgActionToast,
      createNavigationLink = defaultCreateNavigationLink,
    } = deps;

    let activePreviewImage = null;
    const pendingFileFetches = new Map(); // requestId -> { resolve, reject, timer }
    const fetchedFileCache = new Map(); // cacheKey -> { url, filename, mime, size }
    const inFlightFileFetches = new Map(); // cacheKey -> Promise<att>
    const failedInlineImageFetches = new Map(); // cacheKey -> errorMessage

    function openImagePreview({ url, filename = '图片', size = 0 } = {}) {
      if (!url || !els.imagePreviewModal || !els.imagePreviewImg) return;
      activePreviewImage = { url, filename, size };
      els.imagePreviewImg.src = url;
      els.imagePreviewImg.alt = filename;
      if (els.imagePreviewName) els.imagePreviewName.textContent = filename;
      if (els.imagePreviewOpen) els.imagePreviewOpen.href = url;
      els.imagePreviewModal.classList.remove('hidden');
    }

    function closeImagePreview() {
      if (!els.imagePreviewModal) return;
      els.imagePreviewModal.classList.add('hidden');
      if (els.imagePreviewImg) els.imagePreviewImg.removeAttribute('src');
      activePreviewImage = null;
    }

    function getFileFetchCacheKey(localPath, hostId = '') {
      return `${state.activeSessionId || ''}::${hostId || state.selectedHostId || ''}::${String(localPath || '').trim()}`;
    }

    function triggerAttachmentDownload(url, filename, size = 0) {
      const ext = String(filename || '').split('.').pop()?.slice(0, 16) || '';
      globalThis.hubTelemetry?.record('deliverable.opened', {
        sessionId: state.activeSessionId,
        hostId: state.selectedHostId,
        extension: ext,
        size: Number(size) || 0,
      });
      const useDirectRedirect = Number(size) > 15 * 1024 * 1024;
      const href = useDirectRedirect
        ? (url.includes('?') ? `${url}&redirect=1` : `${url}?redirect=1`)
        : url;
      const a = document.createElement('a');
      a.href = href;
      a.download = filename || 'download';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }

    if (els.imagePreviewClose) {
      els.imagePreviewClose.addEventListener('click', closeImagePreview);
    }
    if (els.imagePreviewDownload) {
      els.imagePreviewDownload.addEventListener('click', () => {
        if (activePreviewImage) {
          triggerAttachmentDownload(activePreviewImage.url, activePreviewImage.filename, activePreviewImage.size);
        }
      });
    }
    if (els.imagePreviewModal) {
      els.imagePreviewModal.addEventListener('click', (e) => {
        if (e.target === els.imagePreviewModal || (e.target && e.target.classList && e.target.classList.contains('image-preview-stage'))) {
          closeImagePreview();
        }
      });
    }

    function buildAttachmentNodes(attachments) {
      if (!Array.isArray(attachments) || attachments.length === 0) return null;
      const wrap = document.createElement('div');
      wrap.className = 'msg-attachments';
      for (const att of attachments) {
        const imageSrc = window.RelayInlineImages
          ? window.RelayInlineImages.resolveAttachmentImageSrc(att)
          : (att?.mime?.startsWith('image/') && att.url ? att.url : '');
        if (imageSrc && window.RelayInlineImages) {
          wrap.appendChild(window.RelayInlineImages.createAttachmentThumbNode(att, imageSrc, openImagePreview));
        } else if (att && att.inline) {
          wrap.appendChild(Object.assign(document.createElement('span'), {
            className: 'attachment-link',
            textContent: `🖼️ ${att.filename || '图片'}（纯中继图片）`,
          }));
        } else if (att && att.url) {
          const useDirectRedirect = Number(att.size) > 15 * 1024 * 1024;
          const href = useDirectRedirect
            ? (att.url.includes('?') ? `${att.url}&redirect=1` : `${att.url}?redirect=1`)
            : att.url;
          const link = createNavigationLink(href);
          link.className = 'attachment-link';
          link.download = att.filename || 'download';
          link.textContent = `📄 ${att.relativePath || att.filename || '下载文件'}`;
          const previewKind = window.HubDocumentPreview?.detectPreviewKind?.(att);
          if (previewKind) {
            const group = document.createElement('span');
            group.className = 'attachment-item-group';
            const previewBtn = document.createElement('button');
            previewBtn.type = 'button';
            previewBtn.className = 'attachment-preview-btn';
            previewBtn.dataset.docPreviewBtn = previewKind;
            previewBtn.textContent = '预览';
            previewBtn.setAttribute('aria-label', `预览 ${att.filename || '文档'}`);
            previewBtn.addEventListener('click', () => {
              void window.HubDocumentPreview.open({
                url: att.url,
                filename: att.filename || att.relativePath || '文档',
                mime: att.mime || '',
                size: att.size || 0,
              });
            });
            group.append(link, previewBtn);
            wrap.appendChild(group);
          } else {
            wrap.appendChild(link);
          }
        }
      }
      return wrap;
    }

    function findPreUploadedAttachment(localPath, attachments, hostId = '') {
      const cacheKey = getFileFetchCacheKey(localPath, hostId);
      if (fetchedFileCache.has(cacheKey)) return fetchedFileCache.get(cacheKey);
      if (fetchedFileCache.has(localPath)) return fetchedFileCache.get(localPath);
      if (!Array.isArray(attachments) || attachments.length === 0) return null;
      const key = normalizeFileMatchKey(localPath);
      if (!key) return null;
      return attachments.find((att) => att && att.url && (
        normalizeFileMatchKey(att.filename) === key || normalizeFileMatchKey(att.relativePath) === key
      )) || null;
    }

    async function fetchHostFile(localPath, attachments, { hostId = '' } = {}) {
      const targetHostId = hostId || state.selectedHostId || '';
      const existing = findPreUploadedAttachment(localPath, attachments, targetHostId);
      if (existing && existing.url) {
        return existing;
      }
      if (!state.wsConnected || !state.activeSessionId || !targetHostId) {
        throw new Error('当前未连接到宿主机，请稍候重连后再试。');
      }

      const cacheKey = getFileFetchCacheKey(localPath, targetHostId);
      if (inFlightFileFetches.has(cacheKey)) {
        return inFlightFileFetches.get(cacheKey);
      }

      const requestId = `ff_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const fetchPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingFileFetches.delete(requestId);
          reject(new Error('拉取文件超时，请确认宿主机在线且插件已更新。'));
        }, 30000);
        pendingFileFetches.set(requestId, { resolve, reject, timer });

        sendHostCommand({
          hostId: targetHostId,
          sessionId: state.activeSessionId,
          type: 'file.fetch',
          payload: { requestId, path: localPath },
        }).catch((error) => {
          const pending = pendingFileFetches.get(requestId);
          if (!pending) return;
          clearTimeout(pending.timer);
          pendingFileFetches.delete(requestId);
          pending.reject(error);
        });
      }).then((att) => {
        fetchedFileCache.set(cacheKey, att);
        failedInlineImageFetches.delete(cacheKey);
        return att;
      }).finally(() => {
        inFlightFileFetches.delete(cacheKey);
      });

      inFlightFileFetches.set(cacheKey, fetchPromise);
      return fetchPromise;
    }

    async function requestHostFileDownload(localPath, attachments, btn, options = {}) {
      const wantPreview = Boolean(options?.preview && window.HubDocumentPreview?.detectPreviewKind?.(null, localPath));
      const existing = findPreUploadedAttachment(localPath, attachments, options.hostId || '');
      if (existing && existing.url) {
        if (wantPreview) {
          void window.HubDocumentPreview.open({ url: existing.url, filename: existing.filename || extractPathBasename(localPath), mime: existing.mime || '', size: existing.size || 0 });
        } else {
          triggerAttachmentDownload(existing.url, existing.filename, existing.size);
        }
        return;
      }
      const activeCaps = typeof getActiveCapabilities === 'function' && typeof getHostInfo === 'function'
        ? getActiveCapabilities(getHostInfo(options.hostId || state.selectedHostId), getActiveSession())
        : null;
      if (activeCaps && !activeCaps.supportsFileFetch) {
        return showMsgActionToast(activeCaps.relayOnly ? 'Pure Relay 模式禁止通过云端拉取本地文件。' : '当前节点不支持本地文件拉取。');
      }
      if (!state.wsConnected || !state.activeSessionId || !(options.hostId || state.selectedHostId)) {
        alert('当前未连接到家里电脑，请稍候重连后再点击下载。');
        return;
      }

      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ 正在获取…';

      try {
        const att = await fetchHostFile(localPath, attachments, options);
        if (wantPreview) {
          void window.HubDocumentPreview.open({ url: att.url, filename: att.filename || extractPathBasename(localPath), mime: att.mime || '', size: att.size || 0 });
        } else {
          triggerAttachmentDownload(att.url, att.filename, att.size);
        }
      } catch (err) {
        alert(`${wantPreview ? '预览' : '下载'}失败：${err.message || err}`);
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    }

    function renderResolvedInlineImage(wrap, att, altText, rawTarget, attachments, options) {
      wrap.textContent = '';
      if (att && att.url && isImageAttachment(att, rawTarget)) {
        const filename = att.filename || extractPathBasename(rawTarget) || altText || '图片';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'md-inline-image-btn';
        btn.title = `点击预览图片：${filename}`;
        btn.setAttribute('aria-label', `预览图片 ${altText || filename}`);

        const img = document.createElement('img');
        img.className = 'md-inline-image';
        img.src = att.url;
        img.alt = altText || filename;
        img.loading = 'lazy';
        btn.appendChild(img);
        btn.addEventListener('click', () => {
          openImagePreview({ url: att.url, filename, size: att.size || 0 });
        });
        wrap.appendChild(btn);

        if (altText && altText !== filename) {
          const cap = document.createElement('span');
          cap.className = 'md-inline-image-caption';
          cap.textContent = altText;
          wrap.appendChild(cap);
        }
        return;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'inline-file-link';
      btn.title = `点击下载本地文件：${rawTarget}`;
      btn.textContent = `📄 ${altText || (att && att.filename) || extractPathBasename(rawTarget) || '下载文件'}`;
      btn.addEventListener('click', () => {
        requestHostFileDownload(rawTarget, attachments, btn, options);
      });
      wrap.appendChild(btn);
    }

    function buildInlineImageNode(altText, rawTarget, attachments, options = {}) {
      const wrap = document.createElement('span');
      wrap.className = 'md-inline-image-wrap';
      const label = altText || extractPathBasename(rawTarget) || '图片';

      // Same-origin hub attachment URL: render directly under CSP img-src 'self'
      if (rawTarget.startsWith('/api/attachments/')) {
        renderResolvedInlineImage(
          wrap,
          { url: rawTarget, filename: label, mime: 'image/png', size: 0 },
          altText,
          rawTarget,
          attachments,
          options,
        );
        return wrap;
      }

      // External URLs are blocked by CSP img-src 'self' data: blob:, so expose a safe external link
      if (/^https?:\/\//i.test(rawTarget)) {
        const a = createNavigationLink(rawTarget);
        a.className = 'inline-file-link';
        a.textContent = `🖼️ ${label}`;
        wrap.appendChild(a);
        return wrap;
      }

      const hostId = options.hostId || state.selectedHostId || '';
      const existing = findPreUploadedAttachment(rawTarget, attachments, hostId);
      if (existing && existing.url) {
        renderResolvedInlineImage(wrap, existing, altText, rawTarget, attachments, options);
        return wrap;
      }

      if (options.isStreaming) {
        const pending = document.createElement('span');
        pending.className = 'md-inline-image-status';
        pending.textContent = `🖼️ ${label}（回复完成后自动加载…）`;
        wrap.appendChild(pending);
        return wrap;
      }

      const cacheKey = getFileFetchCacheKey(rawTarget, hostId);

      const mountRetryButton = (errMsg = '') => {
        wrap.textContent = '';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'inline-file-link';
        btn.title = errMsg ? `加载失败（${errMsg}），点击重试：${rawTarget}` : `点击加载本地图片：${rawTarget}`;
        btn.textContent = errMsg ? `🖼️ ${label}（加载失败，点击重试）` : `🖼️ 点击加载图片：${label}`;
        btn.addEventListener('click', () => {
          failedInlineImageFetches.delete(cacheKey);
          startLoad();
        });
        wrap.appendChild(btn);
      };

      const startLoad = () => {
        wrap.textContent = '';
        const loading = document.createElement('span');
        loading.className = 'md-inline-image-status';
        loading.textContent = `⏳ 正在加载图片：${label}…`;
        wrap.appendChild(loading);

        fetchHostFile(rawTarget, attachments, { hostId })
          .then((att) => {
            renderResolvedInlineImage(wrap, att, altText, rawTarget, attachments, options);
          })
          .catch((err) => {
            const msg = (err && err.message) ? err.message : String(err || '未知错误');
            failedInlineImageFetches.set(cacheKey, msg);
            mountRetryButton(msg);
          });
      };

      if (failedInlineImageFetches.has(cacheKey)) {
        mountRetryButton(failedInlineImageFetches.get(cacheKey));
        return wrap;
      }

      if (state.wsConnected && state.activeSessionId && hostId) {
        startLoad();
      } else {
        mountRetryButton('');
      }
      return wrap;
    }

    function handleFileReady(payload) {
      const requestId = payload && payload.requestId;
      const pending = requestId ? pendingFileFetches.get(requestId) : null;
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingFileFetches.delete(requestId);
      if (payload && payload.error) {
        pending.reject(new Error(payload.error));
      } else if (payload && payload.attachment && payload.attachment.url) {
        pending.resolve(payload.attachment);
      } else {
        pending.reject(new Error('未收到有效的文件下载链接。'));
      }
    }

    return {
      openImagePreview,
      closeImagePreview,
      buildAttachmentNodes,
      extractPathBasename,
      isImageAttachment,
      normalizeFileMatchKey,
      triggerAttachmentDownload,
      findPreUploadedAttachment,
      fetchHostFile,
      requestHostFileDownload,
      buildInlineImageNode,
      handleFileReady,
      pendingFileFetches,
    };
  }

  window.HubAttachmentsPreview = {
    create: createAttachmentsPreview,
    extractPathBasename,
    isImageAttachment,
    normalizeFileMatchKey,
  };
})();
