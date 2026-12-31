(function attachCloudAgentUi(globalScope) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ADAPTER_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
  const DEFAULT_ATTACH_TITLE = '上传图片、文档、代码/日志或 ZIP（支持拖拽或粘贴，最大 100 MB）';
  const DEFAULT_ATTACH_ARIA = '上传图片或文件';
  const RELAY_ATTACH_TITLE = 'Relay-only: cloud upload disabled';
  const RELAY_IMAGE_ATTACH_TITLE = 'Pure Relay 模式：仅支持纯中继图片（不写入云端存储，自动压缩，支持拖拽或粘贴）';
  const RELAY_IMAGE_ATTACH_ARIA = '添加纯中继图片';
  const RELAY_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';
  const RELAY_BADGE_TITLE = 'Pure Relay Mode — messages stay on your host and are not stored in cloud storage';

  function trimString(value, maxLen = 0) {
    const str = typeof value === 'string' ? value.trim() : '';
    return maxLen > 0 && str.length > maxLen ? str.slice(0, maxLen) : str;
  }

  function sanitizeSafeHttpUrl(raw) {
    const value = trimString(raw, 2048);
    if (!value) return '';
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch {}
    return '';
  }

  function resolveHostCapabilities(host, session) {
    const rawAdapter = trimString(host?.adapterType || session?.agentType || 'dsh', 64).toLowerCase() || 'dsh';
    const caps = (host && host.capabilities && typeof host.capabilities === 'object') ? host.capabilities : {};
    const workspaceMode = caps.workspaceMode === 'cloud' || caps.workspaceMode === 'none'
      ? caps.workspaceMode
      : 'local';
    const isLocalWorkspace = workspaceMode === 'local';
    const relayOnly = Boolean(session?.relayOnly || host?.relayOnly || caps.relayOnly);
    const rawSupportsFileFetch = typeof caps.supportsFileFetch === 'boolean'
      ? caps.supportsFileFetch
      : (typeof caps.supportsFiles === 'boolean' ? caps.supportsFiles : isLocalWorkspace);
    const rawSupportsFiles = typeof caps.supportsFiles === 'boolean'
      ? caps.supportsFiles
      : (typeof caps.supportsFileFetch === 'boolean' ? caps.supportsFileFetch : isLocalWorkspace);
    const subModes = Array.isArray(caps.subModes)
      ? caps.subModes
        .filter((entry) => entry && trimString(entry.id, 64))
        .map((entry) => {
          const id = trimString(entry.id, 64);
          const label = trimString(entry.label || id, 64) || id;
          const group = trimString(entry.group, 48);
          const hasModelSwitch = typeof entry.supportsModelSwitch === 'boolean';
          return {
            id,
            label,
            ...(group ? { group } : {}),
            ...(hasModelSwitch ? { supportsModelSwitch: entry.supportsModelSwitch } : {}),
          };
        })
      : [];

    return {
      adapterType: rawAdapter,
      adapterLabel: formatAdapterLabel(host, session),
      workspaceMode,
      isCloudOrStateless: !isLocalWorkspace,
      allowLocalWorkspace: isLocalWorkspace,
      relayOnly,
      subModes,
      supportsFileFetch: !relayOnly && rawSupportsFileFetch,
      supportsFiles: !relayOnly && rawSupportsFiles,
      supportsAttachments: typeof caps.supportsAttachments === 'boolean' ? caps.supportsAttachments : true,
      supportsModelSwitch: typeof caps.supportsModelSwitch === 'boolean' ? caps.supportsModelSwitch : true,
      supportsRepoInit: typeof caps.supportsRepoInit === 'boolean' ? caps.supportsRepoInit : isLocalWorkspace,
      supportsMcp: typeof caps.supportsMcp === 'boolean' ? caps.supportsMcp : isLocalWorkspace,
      supportsSteer: typeof caps.supportsSteer === 'boolean' ? caps.supportsSteer : true,
      supportsApprovals: typeof caps.supportsApprovals === 'boolean' ? caps.supportsApprovals : true,
      supportsQuestions: typeof caps.supportsQuestions === 'boolean' ? caps.supportsQuestions : true,
      supportsCitations: Boolean(caps.supportsCitations),
      supportsExternalArtifacts: Boolean(caps.supportsExternalArtifacts),
      supportsNamedAgents: Boolean(caps.supportsNamedAgents),
      supportsContextFileUrls: Boolean(caps.supportsContextFileUrls),
      hideFolderPicker: !isLocalWorkspace || relayOnly,
      allowLocalFolderPicker: isLocalWorkspace && !relayOnly,
      allowCloudUpload: !relayOnly && (typeof caps.supportsAttachments === 'boolean' ? caps.supportsAttachments : true),
      allowRelayInlineImages: relayOnly && (typeof caps.supportsAttachments === 'boolean' ? caps.supportsAttachments : true),
      allowQueue: typeof caps.allowQueue === 'boolean' ? caps.allowQueue : true,
      allowShare: !relayOnly,
    };
  }

  function formatAdapterLabel(hostOrType, session) {
    if (hostOrType && typeof hostOrType === 'object') {
      const explicit = trimString(hostOrType.adapterLabel || session?.adapterLabel, 48);
      if (explicit) return explicit;
      return formatAdapterLabel(hostOrType.adapterType || session?.agentType || '', null);
    }
    const sessionLabel = trimString(session?.adapterLabel, 48);
    if (sessionLabel) return sessionLabel;
    const raw = trimString(hostOrType || session?.agentType || '', 48);
    if (!raw) return 'DSH';
    const lower = raw.toLowerCase();
    if (lower === 'dsh') return 'DSH';
    if (lower === 'copilot-cli') return 'Copilot CLI';
    if (lower === 'other') return 'Other';
    return raw;
  }

  function createSvgEl(doc, tag, attrs = {}) {
    const el = doc.createElementNS(SVG_NS, tag);
    for (const [key, val] of Object.entries(attrs)) {
      el.setAttribute(key, String(val));
    }
    return el;
  }

  function createAdapterIconSvg(adapterType, hostOrCaps, doc = globalScope.document) {
    const type = trimString(
      (adapterType && typeof adapterType === 'object') ? adapterType.adapterType : adapterType,
      64,
    ).toLowerCase();
    const caps = hostOrCaps && typeof hostOrCaps === 'object'
      ? (hostOrCaps.capabilities && typeof hostOrCaps.capabilities === 'object' ? hostOrCaps.capabilities : hostOrCaps)
      : {};
    const workspaceMode = caps.workspaceMode;
    const svg = createSvgEl(doc, 'svg', {
      viewBox: '0 0 16 16',
      width: '15',
      height: '15',
      'aria-hidden': 'true',
      class: 'agent-host-svg',
    });

    if (type === 'copilot-cli' || type === 'copilot') {
      svg.setAttribute('fill', 'currentColor');
      svg.appendChild(createSvgEl(doc, 'path', {
        d: 'M7.998 15.035c-4.562 0-7.873-2.914-7.998-3.749V9.338c.085-.628.677-1.686 1.588-2.065.013-.07.024-.143.036-.218.029-.183.06-.384.126-.612-.201-.508-.254-1.084-.254-1.656 0-.87.128-1.769.693-2.484.579-.733 1.494-1.124 2.724-1.261 1.206-.134 2.262.034 2.944.765.05.053.096.108.139.165.044-.057.094-.112.143-.165.682-.731 1.738-.899 2.944-.765 1.23.137 2.145.528 2.724 1.261.566.715.693 1.614.693 2.484 0 .572-.053 1.148-.254 1.656.066.228.098.429.126.612.012.076.024.148.037.218.924.385 1.522 1.471 1.591 2.095v1.872c0 .766-3.351 3.795-8.002 3.795Zm0-1.485c2.28 0 4.584-1.11 5.002-1.433V7.862l-.023-.116c-.49.21-1.075.291-1.727.291-1.146 0-2.059-.327-2.71-.991A3.222 3.222 0 0 1 8 6.303a3.24 3.24 0 0 1-.544.743c-.65.664-1.563.991-2.71.991-.652 0-1.236-.081-1.727-.291l-.023.116v4.255c.419.323 2.722 1.433 5.002 1.433ZM6.762 2.83c-.193-.206-.637-.413-1.682-.297-1.019.113-1.479.404-1.713.7-.247.312-.369.789-.369 1.554 0 .793.129 1.171.308 1.371.162.181.519.379 1.442.379.853 0 1.339-.235 1.638-.54.315-.322.527-.827.617-1.553.117-.935-.037-1.395-.241-1.614Zm4.155-.297c-1.044-.116-1.488.091-1.681.297-.204.219-.359.679-.242 1.614.091.726.303 1.231.618 1.553.299.305.784.54 1.638.54.922 0 1.28-.198 1.442-.379.179-.2.308-.578.308-1.371 0-.765-.123-1.242-.37-1.554-.233-.296-.693-.587-1.713-.7Z',
      }));
      svg.appendChild(createSvgEl(doc, 'path', {
        d: 'M6.25 9.037a.75.75 0 0 1 .75.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 .75-.75Zm4.25.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 1.5 0Z',
      }));
      return svg;
    }

    if (type === 'dsh') {
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'currentColor');
      svg.setAttribute('fill-rule', 'evenodd');
      svg.appendChild(createSvgEl(doc, 'path', {
        d: 'M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z',
      }));
      return svg;
    }

    svg.setAttribute('fill', 'none');
    if (workspaceMode === 'cloud' || workspaceMode === 'none' || (type && type !== 'other')) {
      // Monochrome cloud-agent fallback icon for cloud/stateless or custom adapter slugs.
      svg.appendChild(createSvgEl(doc, 'path', {
        d: 'M4.7 12.2h6.8a2.5 2.5 0 0 0 .35-4.97A3.6 3.6 0 0 0 4.9 6.2a2.8 2.8 0 0 0-.2 6Z',
        stroke: 'currentColor',
        'stroke-width': '1.35',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }));
      svg.appendChild(createSvgEl(doc, 'circle', { cx: '8', cy: '9.2', r: '1.05', fill: 'currentColor' }));
      return svg;
    }

    // Fallback monochrome Bot / AI Agent icon for generic local adapters.
    svg.appendChild(createSvgEl(doc, 'path', {
      d: 'M8 2.25v2M3.25 6A1.75 1.75 0 0 1 5 4.25h6A1.75 1.75 0 0 1 12.75 6v5.25A1.75 1.75 0 0 1 11 13H5a1.75 1.75 0 0 1-1.75-1.75V6ZM1.75 8.5h1.5M12.75 8.5h1.5',
      stroke: 'currentColor',
      'stroke-width': '1.35',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
    svg.appendChild(createSvgEl(doc, 'circle', { cx: '6.25', cy: '8.5', r: '0.95', fill: 'currentColor' }));
    svg.appendChild(createSvgEl(doc, 'circle', { cx: '9.75', cy: '8.5', r: '0.95', fill: 'currentColor' }));
    return svg;
  }

  const selectors = globalScope.CloudAgentSelectors
    || (typeof require === 'function' ? require('./cloud-agent-selectors.js') : null);
  const { normalizeHostModels, extractHostModelIds, resolveHostDefaultModel, readSessionModelPreference, filterModelsForSubMode, partitionHostModels } = selectors;

  function populateSubModeSelect(selectEl, opts = {}) {
    return selectors.populateSubModeSelect(selectEl, { ...opts, resolveHostCapabilities });
  }

  function populateModelSelect(selectEl, opts = {}) {
    return selectors.populateModelSelect(selectEl, { ...opts, resolveHostCapabilities });
  }

  function hostnameFromUrl(url) {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  }

  function renderCitationsList(citations, doc = globalScope.document) {
    if (!Array.isArray(citations) || citations.length === 0) return null;
    const valid = [];
    for (const item of citations) {
      if (!item || typeof item !== 'object') continue;
      const safeUrl = sanitizeSafeHttpUrl(item.url);
      const title = trimString(item.title, 200);
      const source = trimString(item.source, 80);
      const label = trimString(item.label, 48);
      const snippet = trimString(item.snippet, 300);
      if (!title && !safeUrl && !source && !label) continue;
      valid.push({
        url: safeUrl,
        title: title || source || hostnameFromUrl(safeUrl) || 'Reference',
        source,
        label,
        snippet,
      });
    }
    if (valid.length === 0) return null;

    const section = doc.createElement('div');
    section.className = 'msg-citations';
    section.setAttribute('role', 'region');
    section.setAttribute('aria-label', 'References');

    const head = doc.createElement('div');
    head.className = 'msg-citations-heading';
    head.textContent = `References (${valid.length})`;
    section.appendChild(head);

    const list = doc.createElement('div');
    list.className = 'msg-citations-list';
    valid.forEach((cit, idx) => {
      const chip = doc.createElement('div');
      chip.className = 'msg-citation-chip';
      if (cit.snippet) chip.title = cit.snippet;

      const idxEl = doc.createElement('span');
      idxEl.className = 'msg-citation-idx';
      idxEl.textContent = String(idx + 1);
      chip.appendChild(idxEl);

      if (cit.url) {
        const link = doc.createElement('a');
        link.className = 'msg-citation-link';
        link.href = cit.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = cit.title;
        if (cit.snippet) link.title = cit.snippet;
        chip.appendChild(link);
      } else {
        const text = doc.createElement('span');
        text.className = 'msg-citation-title';
        text.textContent = cit.title;
        chip.appendChild(text);
      }

      if (cit.source && cit.source !== cit.title) {
        const src = doc.createElement('span');
        src.className = 'msg-citation-source';
        src.textContent = cit.source;
        chip.appendChild(src);
      }
      if (cit.label) {
        const lbl = doc.createElement('span');
        lbl.className = 'msg-citation-label';
        lbl.textContent = cit.label;
        chip.appendChild(lbl);
      }
      if (cit.snippet) {
        const snip = doc.createElement('span');
        snip.className = 'msg-citation-snippet';
        snip.textContent = cit.snippet;
        chip.appendChild(snip);
      }
      list.appendChild(chip);
    });
    section.appendChild(list);
    return section;
  }

  function createExternalLinkSvg(doc) {
    const svg = createSvgEl(doc, 'svg', {
      viewBox: '0 0 16 16',
      width: '13',
      height: '13',
      fill: 'none',
      class: 'msg-artifact-icon',
      'aria-hidden': 'true',
    });
    svg.appendChild(createSvgEl(doc, 'path', {
      d: 'M9.5 2.5h4v4M13.5 2.5L7.5 8.5M12 9v3.2a1.3 1.3 0 0 1-1.3 1.3H3.8a1.3 1.3 0 0 1-1.3-1.3V5.3A1.3 1.3 0 0 1 3.8 4H7',
      stroke: 'currentColor',
      'stroke-width': '1.35',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
    return svg;
  }

  function renderExternalArtifacts(artifacts, doc = globalScope.document) {
    if (!Array.isArray(artifacts) || artifacts.length === 0) return null;
    const valid = [];
    for (const item of artifacts) {
      if (!item || typeof item !== 'object') continue;
      const safeUrl = sanitizeSafeHttpUrl(item.url);
      if (!safeUrl) continue;
      const title = trimString(item.title, 200) || hostnameFromUrl(safeUrl) || 'External resource';
      const subtitle = trimString(item.subtitle, 200);
      const badge = trimString(item.badge || item.kind, 48);
      valid.push({ url: safeUrl, title, subtitle, badge });
    }
    if (valid.length === 0) return null;

    const wrap = doc.createElement('div');
    wrap.className = 'msg-external-artifacts';
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', 'External resources');

    for (const art of valid) {
      const card = doc.createElement('a');
      card.className = 'msg-artifact-card';
      card.href = art.url;
      card.target = '_blank';
      card.rel = 'noopener noreferrer';

      const head = doc.createElement('div');
      head.className = 'msg-artifact-head';

      const titleEl = doc.createElement('span');
      titleEl.className = 'msg-artifact-title';
      titleEl.textContent = art.title;
      head.appendChild(titleEl);

      if (art.badge) {
        const badgeEl = doc.createElement('span');
        badgeEl.className = 'msg-artifact-badge';
        badgeEl.textContent = art.badge;
        head.appendChild(badgeEl);
      }

      head.appendChild(createExternalLinkSvg(doc));
      card.appendChild(head);

      if (art.subtitle) {
        const subEl = doc.createElement('div');
        subEl.className = 'msg-artifact-subtitle';
        subEl.textContent = art.subtitle;
        card.appendChild(subEl);
      }
      wrap.appendChild(card);
    }
    return wrap;
  }

  function sanitizeRichList(list) {
    return Array.isArray(list) && list.length > 0 ? list.slice() : undefined;
  }

  function normalizeRelayMessage(raw, fallbackSessionId = '') {
    if (!raw || typeof raw !== 'object') return null;
    const role = raw.role === 'user' || raw.role === 'assistant' || raw.role === 'system' ? raw.role : 'assistant';
    const content = typeof raw.content === 'string' ? raw.content : '';
    const citations = sanitizeRichList(raw.citations);
    const externalArtifacts = sanitizeRichList(raw.externalArtifacts);
    const attachments = Array.isArray(raw.attachments) ? raw.attachments.slice() : [];
    if (!content && !attachments.length && !citations?.length && !externalArtifacts?.length) return null;
    return {
      ...raw,
      sessionId: raw.sessionId || fallbackSessionId,
      role,
      content,
      attachments,
      ...(citations ? { citations } : {}),
      ...(externalArtifacts ? { externalArtifacts } : {}),
      createdAt: raw.createdAt || new Date().toISOString(),
      relayOnly: true,
    };
  }

  function normalizeRelayContent(text) {
    return String(text || '').replace(/\r\n?/g, '\n').trim();
  }

  function isMatchingRelayContent(role, aText, bText, { truncated = false } = {}) {
    const a = normalizeRelayContent(aText);
    const b = normalizeRelayContent(bText);
    if (!a || !b) return false;
    if (a === b) return true;
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    if (role === 'user') return (truncated || shorter.length >= 200) && shorter.length >= 40 && longer.startsWith(shorter);
    if (role !== 'assistant') return false;
    if (shorter.length >= 40 && (longer.endsWith(shorter) || longer.startsWith(shorter))) return true;
    if (shorter.length >= 200 && longer.includes(shorter)) return true;
    if (a.includes('[REDACTED]') === b.includes('[REDACTED]')) return false;
    const redacted = a.includes('[REDACTED]') ? a : b;
    const plain = redacted === a ? b : a;
    const parts = redacted.split('[REDACTED]').filter(Boolean);
    let cursor = 0;
    for (const part of parts) {
      const pos = plain.indexOf(part, cursor);
      if (pos < 0) return false;
      cursor = pos + part.length;
    }
    return parts.reduce((sum, p) => sum + p.length, 0) >= 32;
  }

  function insertRelayMessageChronologically(list, entry) {
    const entryTs = Date.parse(entry?.createdAt || '');
    if (!Number.isFinite(entryTs)) { list.push(entry); return; }
    let insertAt = list.length;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const ts = Date.parse(list[i]?.createdAt || '');
      if (!Number.isFinite(ts)) continue;
      if (ts > entryTs) insertAt = i;
      else break;
    }
    list.splice(insertAt, 0, entry);
  }

  function findRelayMatchIndex(list, candidate, { usedIndices = null, reverse = false, allowCrossIdContent = false } = {}) {
    const isAvailable = (idx) => !usedIndices || !usedIndices.has(idx);
    const scan = (predicate) => {
      if (reverse) {
        for (let i = list.length - 1; i >= 0; i -= 1) if (isAvailable(i) && predicate(list[i])) return i;
      } else {
        for (let i = 0; i < list.length; i += 1) if (isAvailable(i) && predicate(list[i])) return i;
      }
      return -1;
    };
    if (candidate.messageId) {
      const byId = scan((item) => item.messageId && item.messageId === candidate.messageId);
      if (byId >= 0) return byId;
    }
    if (candidate.turnId) {
      const byTurn = scan((item) => item.turnId && item.turnId === candidate.turnId && item.role === candidate.role);
      if (byTurn >= 0) return byTurn;
    }
    if (allowCrossIdContent) {
      return scan((item) => item.role === candidate.role && isMatchingRelayContent(candidate.role, item.content, candidate.content, {
        truncated: Boolean(item.contentTruncated || candidate.contentTruncated),
      }));
    }
    return scan((item) => !item.messageId && !candidate.messageId
      && item.role === candidate.role && item.content === candidate.content);
  }

  function mergeRichFields(base, incoming) {
    const merged = { ...base, ...incoming, relayOnly: true };
    if (Array.isArray(base.attachments) && base.attachments.length > 0) {
      merged.attachments = !Array.isArray(incoming.attachments) || incoming.attachments.length === 0
        ? base.attachments
        : (globalScope.RelayInlineImages?.mergeInlineAttachmentPreviews
          ? globalScope.RelayInlineImages.mergeInlineAttachmentPreviews(base.attachments, incoming.attachments)
          : incoming.attachments.map((att, idx) => (att?.inline && !att.dataBase64 && base.attachments[idx]?.dataBase64 ? { ...att, dataBase64: base.attachments[idx].dataBase64 } : att)));
    }
    if (!incoming.citations?.length && base.citations?.length) merged.citations = base.citations;
    if (!incoming.externalArtifacts?.length && base.externalArtifacts?.length) merged.externalArtifacts = base.externalArtifacts;
    if (!incoming.toolEvents?.length && base.toolEvents?.length) merged.toolEvents = base.toolEvents;
    if (!incoming.replyTo && base.replyTo) merged.replyTo = base.replyTo;
    if (!incoming.durationMs && base.durationMs) merged.durationMs = base.durationMs;
    if (!incoming.effectiveModel && base.effectiveModel) merged.effectiveModel = base.effectiveModel;
    if (!incoming.reasoningMeta && base.reasoningMeta && typeof base.reasoningMeta === 'object' && !Array.isArray(base.reasoningMeta)) merged.reasoningMeta = base.reasoningMeta;
    if (!incoming.messageId && base.messageId) merged.messageId = base.messageId;
    if (!incoming.turnId && base.turnId) merged.turnId = base.turnId;
    if (typeof base.content === 'string' && typeof incoming.content === 'string' && base.content.length > incoming.content.length) {
      merged.content = base.content;
      delete merged.contentTruncated;
    }
    delete merged._optimistic;
    delete merged._provisionalFinal;
    return merged;
  }

  function createRelaySessionStore() {
    const bySession = new Map();

    function ensureEntry(sessionId) {
      let entry = bySession.get(sessionId);
      if (!entry) {
        entry = { messages: [], externalSessionId: '', historyRevision: '' };
        bySession.set(sessionId, entry);
      }
      return entry;
    }

    function upsertMessage(sessionId, rawMsg) {
      if (!sessionId) return null;
      const msg = normalizeRelayMessage(rawMsg, sessionId);
      if (!msg) return null;
      const entry = ensureEntry(sessionId);
      const idx = findRelayMatchIndex(entry.messages, msg);
      if (idx >= 0) {
        entry.messages[idx] = mergeRichFields(entry.messages[idx], msg);
        return entry.messages[idx];
      }
      entry.messages.push(msg);
      return msg;
    }

    return {
      hasMessages(sessionId) {
        const entry = bySession.get(sessionId);
        return Boolean(entry && entry.messages.length > 0);
      },
      getMessages(sessionId) {
        const entry = bySession.get(sessionId);
        return entry ? entry.messages.map((item) => ({ ...item })) : [];
      },
      getExternalSessionId(sessionId, session) {
        const entry = bySession.get(sessionId);
        return trimString(entry?.externalSessionId || session?.dshSessionId || '', 200);
      },
      setExternalSessionId(sessionId, externalSessionId) {
        const clean = trimString(externalSessionId, 200);
        if (!sessionId || !clean) return '';
        ensureEntry(sessionId).externalSessionId = clean;
        return clean;
      },
      recordUserMessage(sessionId, message) {
        if (!sessionId) return [];
        upsertMessage(sessionId, { ...message, role: 'user', _localSent: true });
        return this.getMessages(sessionId);
      },
      finalizeAssistantTurn(sessionId, env, { stream = null, host = null } = {}) {
        const payload = (env && env.payload && typeof env.payload === 'object') ? env.payload : {};
        const extId = trimString(payload.externalSessionId, 200);
        if (extId) this.setExternalSessionId(sessionId, extId);
        const text = typeof payload.text === 'string' && payload.text.length > 0 ? payload.text : (typeof stream?.text === 'string' ? stream.text : '');
        const citations = sanitizeRichList(payload.citations);
        const externalArtifacts = sanitizeRichList(payload.externalArtifacts);
        const attachments = Array.isArray(payload.attachments) ? payload.attachments.slice() : [];
        const toolEvents = Array.isArray(payload.toolEvents) && payload.toolEvents.length > 0 ? payload.toolEvents.slice()
          : (Array.isArray(stream?.toolEvents) && stream.toolEvents.length > 0 ? stream.toolEvents.slice() : null);
        const replyTo = (payload.replyTo && typeof payload.replyTo === 'object') ? payload.replyTo
          : (stream?.replyTo && typeof stream.replyTo === 'object' ? stream.replyTo : null);
        const reasoningMeta = (payload.reasoningMeta && typeof payload.reasoningMeta === 'object' && !Array.isArray(payload.reasoningMeta)) ? payload.reasoningMeta : null;
        const messageId = trimString(payload.messageId, 160) || (env?.turnId ? `relay_asst_${env.turnId}` : `relay_asst_${Date.now()}`);
        const hostId = stream?.hostId || env?.hostId || host?.hostId || '';
        const message = upsertMessage(sessionId, {
          sessionId,
          messageId,
          turnId: env?.turnId || '',
          role: 'assistant',
          content: text,
          attachments,
          ...(citations ? { citations } : {}),
          ...(externalArtifacts ? { externalArtifacts } : {}),
          ...(toolEvents ? { toolEvents } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(typeof payload.durationMs === 'number' ? { durationMs: payload.durationMs } : {}),
          ...(payload.effectiveModel || stream?.effectiveModel ? { effectiveModel: payload.effectiveModel || stream.effectiveModel } : {}),
          ...(payload.requestedModel ? { requestedModel: payload.requestedModel } : {}),
          ...(typeof payload.modelConfirmed === 'boolean' ? { modelConfirmed: payload.modelConfirmed } : {}),
          ...(reasoningMeta ? { reasoningMeta } : {}),
          ...(extId ? { externalSessionId: extId } : {}),
          ...(hostId ? { senderHostId: hostId, senderId: hostId } : {}),
          ...(host?.displayName || stream?.displayName ? { senderName: stream?.displayName || host.displayName } : {}),
          ...(host?.adapterType || stream?.adapterType ? { senderAdapterType: stream?.adapterType || host.adapterType } : {}),
          createdAt: env?.ts || new Date().toISOString(),
          relayOnly: true,
        });
        return { message, messages: this.getMessages(sessionId), externalSessionId: this.getExternalSessionId(sessionId) };
      },
      recordTurnError(sessionId, errMessage, meta = {}) {
        if (!sessionId) return [];
        const base = (errMessage && typeof errMessage === 'object')
          ? { ...errMessage }
          : {
            turnId: trimString(meta?.turnId, 120),
            ...(trimString(meta?.hostId, 120) ? { senderHostId: trimString(meta.hostId, 120) } : {}),
            content: trimString(String(errMessage || '执行出错，请稍后重试。'), 4000),
            createdAt: meta?.createdAt || new Date().toISOString(),
          };
        upsertMessage(sessionId, { ...base, role: 'system', status: 'failed', relayOnly: true });
        return this.getMessages(sessionId);
      },
      reconcileHistory(sessionId, payload) {
        if (!sessionId) return [];
        const entry = ensureEntry(sessionId);
        const extId = trimString(payload?.dshSessionId || payload?.externalSessionId, 200);
        if (extId) entry.externalSessionId = extId;
        if (payload?.historyRevision) entry.historyRevision = String(payload.historyRevision);

        const incomingRaw = Array.isArray(payload?.messages) ? payload.messages : [];
        const incoming = incomingRaw
          .map((item) => normalizeRelayMessage(item, sessionId))
          .filter(Boolean);

        if (incoming.length === 0) {
          return this.getMessages(sessionId);
        }

        const usedExisting = new Set();
        const merged = new Array(incoming.length);
        // Match right-to-left so newer live in-memory turns pair with the newest matching replay entry.
        for (let i = incoming.length - 1; i >= 0; i -= 1) {
          const msg = incoming[i];
          const prevIdx = findRelayMatchIndex(entry.messages, msg, {
            usedIndices: usedExisting,
            reverse: true,
            allowCrossIdContent: true,
          });
          if (prevIdx >= 0) {
            usedExisting.add(prevIdx);
            merged[i] = mergeRichFields(entry.messages[prevIdx], msg);
          } else {
            merged[i] = msg;
          }
        }
        // Keep any unmatched in-memory messages in chronological order so older turns never jump after newer ones.
        for (let i = 0; i < entry.messages.length; i += 1) {
          if (!usedExisting.has(i)) {
            insertRelayMessageChronologically(merged, entry.messages[i]);
          }
        }
        entry.messages = merged;
        return this.getMessages(sessionId);
      },
      mergeCloudMessages(sessionId, cloudMessages) {
        const entry = bySession.get(sessionId);
        const cloud = Array.isArray(cloudMessages) ? cloudMessages : [];
        if (cloud.length === 0) {
          return entry ? this.getMessages(sessionId) : [];
        }
        for (const item of cloud) {
          upsertMessage(sessionId, item);
        }
        return this.getMessages(sessionId);
      },
    };
  }

  function syncCapabilityControls(els, caps, { sessionId = '', hasActiveSession = false, draftRelayArmed = false } = {}) {
    if (!els || !caps) return;
    const showDraftRelay = !hasActiveSession && Boolean(draftRelayArmed);
    const effectiveRelay = Boolean(caps.relayOnly || showDraftRelay);
    if (els.relayModeBadge) {
      els.relayModeBadge.classList.toggle('hidden', !effectiveRelay);
      if (effectiveRelay) {
        els.relayModeBadge.textContent = 'Relay';
        els.relayModeBadge.title = showDraftRelay && !caps.relayOnly
          ? 'Pure Relay Mode armed — the next new session will not store messages in cloud storage'
          : RELAY_BADGE_TITLE;
      }
    }
    const relayImageMode = effectiveRelay && caps.supportsAttachments !== false;
    if (els.attachBtn) {
      const blocked = !caps.allowCloudUpload && !relayImageMode;
      els.attachBtn.disabled = blocked;
      els.attachBtn.classList.toggle('is-capability-disabled', blocked);
      els.attachBtn.title = blocked ? RELAY_ATTACH_TITLE : (relayImageMode ? RELAY_IMAGE_ATTACH_TITLE : DEFAULT_ATTACH_TITLE);
      els.attachBtn.setAttribute('aria-label', blocked ? RELAY_ATTACH_TITLE : (relayImageMode ? RELAY_IMAGE_ATTACH_ARIA : DEFAULT_ATTACH_ARIA));
    }
    if (els.fileInput) {
      if (els.fileInput.dataset && els.fileInput.dataset.defaultAccept === undefined) {
        els.fileInput.dataset.defaultAccept = els.fileInput.getAttribute('accept') || '';
      }
      if (relayImageMode) {
        els.fileInput.setAttribute('accept', RELAY_IMAGE_ACCEPT);
      } else if (els.fileInput.dataset && els.fileInput.dataset.defaultAccept !== undefined) {
        els.fileInput.setAttribute('accept', els.fileInput.dataset.defaultAccept);
      }
    }
    if (els.folderBtn) {
      els.folderBtn.classList.toggle('hidden', Boolean(caps.hideFolderPicker || effectiveRelay));
    }
    if (els.mcpSettingsBtn) {
      els.mcpSettingsBtn.classList.toggle('hidden', !caps.supportsMcp);
    }
    if (els.shareSessionBtn) {
      els.shareSessionBtn.classList.toggle('hidden', !sessionId || !caps.allowShare);
    }
    if (els.modelSelect) {
      const noSwitch = caps.supportsModelSwitch === false;
      if (noSwitch) {
        if (els.modelSelect.dataset && els.modelSelect.dataset.capabilityDisabled !== '1') {
          if (els.modelSelect.dataset.baseDisabled === undefined) els.modelSelect.dataset.baseDisabled = els.modelSelect.disabled ? '1' : '0';
          if (els.modelSelect.dataset.baseHidden === undefined) els.modelSelect.dataset.baseHidden = els.modelSelect.classList?.contains('hidden') ? '1' : '0';
        }
        els.modelSelect.disabled = true;
        els.modelSelect.classList.add('hidden');
        if (els.modelSelect.dataset) els.modelSelect.dataset.capabilityDisabled = '1';
      } else if (els.modelSelect.dataset?.capabilityDisabled === '1') {
        els.modelSelect.disabled = els.modelSelect.dataset.baseDisabled === '1';
        els.modelSelect.classList.toggle('hidden', els.modelSelect.dataset.baseHidden === '1');
        delete els.modelSelect.dataset.capabilityDisabled;
      }
    }
  }

  function bindAdminAdapterControls(els) {
    if (!els?.agentTypeSelect || !els?.agentCustomAdapterRow) return;
    const sync = () => {
      const val = els.agentTypeSelect.value;
      const showCustom = val === 'custom' || val === 'other';
      els.agentCustomAdapterRow.classList.toggle('hidden', !showCustom);
    };
    els.agentTypeSelect.addEventListener('change', sync);
    sync();
  }

  function readAdminAdapterPayload(els) {
    const selected = trimString(els?.agentTypeSelect?.value, 40) || 'dsh';
    const customSlug = trimString(els?.agentCustomTypeInput?.value, 40).toLowerCase();
    const adapterLabel = trimString(els?.agentLabelInput?.value, 48);
    if (selected === 'custom') {
      if (!ADAPTER_SLUG_RE.test(customSlug)) {
        return { error: '自定义适配器标识需为 2–32 位小写字母、数字或短横线，且以字母开头（如 cloud-assistant）。' };
      }
      return { adapterType: customSlug, ...(adapterLabel ? { adapterLabel } : {}) };
    }
    const adapterType = (selected === 'other' && ADAPTER_SLUG_RE.test(customSlug)) ? customSlug : selected;
    return { adapterType, ...(adapterLabel ? { adapterLabel } : {}) };
  }

  function mountAdminEditAction({ agent, actionsEl, listRowEl, api, onSaved, onError, doc = globalScope.document }) {
    if (!agent || !actionsEl || !listRowEl) return;
    const editBtn = doc.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-ghost';
    editBtn.textContent = '编辑';
    let formEl = null;
    const makeInput = (maxLength, value, placeholder, ariaLabel) => {
      const input = Object.assign(doc.createElement('input'), { type: 'text', maxLength, className: 'text-input', value, placeholder });
      input.setAttribute('aria-label', ariaLabel);
      return input;
    };

    editBtn.addEventListener('click', () => {
      if (formEl) { formEl.remove(); formEl = null; return; }
      formEl = doc.createElement('form');
      formEl.className = 'agent-edit-form';
      const nameInput = makeInput(60, agent.displayName || '', 'Agent 名称', 'Agent 名称');
      const typeInput = makeInput(32, agent.adapterType || 'dsh', '适配器类型（如 dsh、copilot-cli、cloud-agent）', '适配器类型');
      const labelInput = makeInput(48, agent.adapterLabel || '', '显示标签（可选，如 Cloud Assistant）', '适配器显示标签');
      const btnRow = doc.createElement('div');
      btnRow.className = 'agent-edit-actions';
      const saveBtn = Object.assign(doc.createElement('button'), { type: 'submit', className: 'btn-primary', textContent: '保存' });
      const cancelBtn = Object.assign(doc.createElement('button'), { type: 'button', className: 'btn-ghost', textContent: '取消' });
      cancelBtn.addEventListener('click', () => { if (formEl) { formEl.remove(); formEl = null; } });
      btnRow.append(saveBtn, cancelBtn);
      formEl.append(nameInput, typeInput, labelInput, btnRow);

      formEl.addEventListener('submit', async (e) => {
        e.preventDefault();
        const nextName = trimString(nameInput.value, 60);
        const nextType = trimString(typeInput.value, 32).toLowerCase() || agent.adapterType || 'dsh';
        const nextLabel = trimString(labelInput.value, 48);
        if (!nextName) { onError?.('Agent 名称不能为空。'); return; }
        if (nextType !== 'dsh' && nextType !== 'copilot-cli' && nextType !== 'other' && !ADAPTER_SLUG_RE.test(nextType)) {
          onError?.('适配器类型需为 2–32 位小写字母、数字或短横线，且以字母开头。');
          return;
        }
        saveBtn.disabled = true;
        try {
          await api(`/api/agents/manage/${encodeURIComponent(agent.agentId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ displayName: nextName, adapterType: nextType, adapterLabel: nextLabel }),
          });
          if (formEl) { formEl.remove(); formEl = null; }
          await onSaved?.();
        } catch (err) {
          onError?.(err?.message || '保存失败');
        } finally {
          saveBtn.disabled = false;
        }
      });

      listRowEl.insertAdjacentElement('afterend', formEl);
    });
    actionsEl.prepend(editBtn);
  }

  function appendMessageRichMetadata(row, message, doc = globalScope.document) {
    const citNode = renderCitationsList(message?.citations, doc);
    if (citNode) row.appendChild(citNode);
    const artNode = renderExternalArtifacts(message?.externalArtifacts, doc);
    if (artNode) row.appendChild(artNode);
  }

  const exported = {
    ADAPTER_SLUG_RE, RELAY_ATTACH_TITLE, RELAY_IMAGE_ATTACH_TITLE, RELAY_IMAGE_ATTACH_ARIA, RELAY_IMAGE_ACCEPT, RELAY_BADGE_TITLE, sanitizeSafeHttpUrl,
    resolveHostCapabilities, formatAdapterLabel, createAdapterIconSvg,
    normalizeHostModels, extractHostModelIds, resolveHostDefaultModel, readSessionModelPreference, filterModelsForSubMode, partitionHostModels, populateSubModeSelect, populateModelSelect,
    renderCitationsList, renderExternalArtifacts, appendMessageRichMetadata,
    createRelaySessionStore, syncCapabilityControls,
    bindAdminAdapterControls, readAdminAdapterPayload, mountAdminEditAction,
  };

  globalScope.CloudAgentUi = exported;
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
})(typeof globalThis !== 'undefined' ? globalThis : window);
