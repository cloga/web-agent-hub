(function attachHubModelPicker(globalScope) {
  'use strict';

  const FAVORITES_KEY = 'web_agent_hub_model_favorites_v1';
  const RECENTS_KEY = 'web_agent_hub_model_recents_v1';
  const MAX_RECENTS = 5;
  const MAX_FAVORITES = 20;

  const NON_CHAT_MODEL_RE = /(?:seed3d|hitem3d|hyper3d|seedream|seedance|dall-e|imagen|flux|cogview|wanx|midjourney|stable-diffusion|embedding|rerank|whisper|moderation|(?:^|[-_/])(?:3d|tts|asr|t2i|i2v|t2v|speech|audio|video-gen|image-gen)(?:[-_/]|$))/i;
  const DATED_SUFFIX_RE = /^(.+?)[-_]((?:20\d{2}|[2-9]\d)(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

  function isNonChatModel(id, label = '') {
    const target = `${String(id || '')} ${String(label || '')}`;
    return NON_CHAT_MODEL_RE.test(target);
  }

  function parseDatedSnapshot(label) {
    const text = String(label || '').trim();
    const match = DATED_SUFFIX_RE.exec(text);
    if (!match) return null;
    const baseKey = match[1].trim().toLowerCase();
    if (baseKey.length < 3) return null;
    const digits = match[2];
    const dateNum = Number(digits.length === 6 ? `20${digits}` : digits);
    if (!Number.isFinite(dateNum)) return null;
    return { baseKey, dateNum };
  }

  function classifyModels(items, { selectedId = '' } = {}) {
    const list = Array.isArray(items) ? items : [];
    const latestByProviderBase = new Map();

    const parsed = list.map((item) => {
      const id = String(item?.id || '');
      const label = String(item?.label || id);
      const group = String(item?.group || '');
      const nonChat = Boolean(id) && isNonChatModel(id, label);
      const dated = id ? parseDatedSnapshot(label) : null;
      if (dated && !nonChat) {
        // Scope dated snapshot folding strictly within the same provider group (never cross-provider).
        const key = `${group.toLowerCase()}\0${dated.baseKey}`;
        const prev = latestByProviderBase.get(key) ?? -1;
        if (dated.dateNum > prev) latestByProviderBase.set(key, dated.dateNum);
      }
      return { ...item, id, label, group, nonChat, dated };
    });

    return parsed.map((entry) => {
      let staleSnapshot = false;
      if (entry.dated && !entry.nonChat) {
        const key = `${entry.group.toLowerCase()}\0${entry.dated.baseKey}`;
        const latest = latestByProviderBase.get(key);
        if (latest !== undefined && entry.dated.dateNum < latest) staleSnapshot = true;
      }
      const hiddenByDefault = (entry.nonChat || staleSnapshot) && entry.id !== selectedId;
      return {
        id: entry.id,
        label: entry.label,
        group: entry.group,
        disabled: Boolean(entry.disabled),
        nonChat: entry.nonChat,
        staleSnapshot,
        hiddenByDefault,
      };
    });
  }

  function matchesSearch(item, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    const haystack = `${item.id} ${item.label} ${item.group}`.toLowerCase();
    return q.split(/\s+/).every((token) => haystack.includes(token));
  }

  function readStorageList(storage, key, maxLen) {
    if (!storage || typeof storage.getItem !== 'function') return [];
    try {
      const raw = storage.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((v) => typeof v === 'string' && v.trim()).slice(0, maxLen);
    } catch {
      return [];
    }
  }

  function writeStorageList(storage, key, list, maxLen) {
    if (!storage || typeof storage.setItem !== 'function') return;
    try {
      storage.setItem(key, JSON.stringify(list.slice(0, maxLen)));
    } catch {}
  }

  function recordRecentModel(storage, modelId) {
    const id = String(modelId || '').trim();
    if (!id) return [];
    const next = [id, ...readStorageList(storage, RECENTS_KEY, MAX_RECENTS).filter((x) => x !== id)].slice(0, MAX_RECENTS);
    writeStorageList(storage, RECENTS_KEY, next, MAX_RECENTS);
    return next;
  }

  function toggleFavoriteModel(storage, modelId) {
    const id = String(modelId || '').trim();
    if (!id) return [];
    const current = readStorageList(storage, FAVORITES_KEY, MAX_FAVORITES);
    const exists = current.includes(id);
    const next = exists ? current.filter((x) => x !== id) : [id, ...current].slice(0, MAX_FAVORITES);
    writeStorageList(storage, FAVORITES_KEY, next, MAX_FAVORITES);
    return next;
  }

  function readSelectModelItems(selectEl) {
    if (!selectEl) return { autoOption: null, items: [] };
    let autoOption = null;
    const items = [];
    for (const child of Array.from(selectEl.children || [])) {
      const tag = String(child.tagName || '').toUpperCase();
      if (tag === 'OPTGROUP') {
        const group = String(child.label || '').trim();
        for (const opt of Array.from(child.children || [])) {
          if (String(opt.tagName || '').toUpperCase() !== 'OPTION') continue;
          items.push({ id: opt.value, label: opt.textContent || opt.value, group, disabled: Boolean(opt.disabled) });
        }
      } else if (tag === 'OPTION') {
        if (!child.value) {
          autoOption = { id: '', label: child.textContent || '默认模型（自动）', group: '', disabled: Boolean(child.disabled) };
        } else {
          const slash = child.value.indexOf('/');
          items.push({
            id: child.value,
            label: child.textContent || child.value,
            group: slash >= 1 ? child.value.slice(0, slash) : '',
            disabled: Boolean(child.disabled),
          });
        }
      }
    }
    return { autoOption, items };
  }

  function makeSvg(doc, pathD, { filled = false, size = 15 } = {}) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', filled ? 'currentColor' : 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p = doc.createElementNS(ns, 'path');
    p.setAttribute('d', pathD);
    svg.appendChild(p);
    return svg;
  }

  function attachModelPicker(selectEl, {
    doc = globalScope.document,
    storage = (() => { try { return globalScope.localStorage; } catch { return null; } })(),
  } = {}) {
    if (!selectEl || !doc || !doc.body || selectEl.dataset?.modelPickerBound === '1') return null;
    if (selectEl.dataset) selectEl.dataset.modelPickerBound = '1';

    let isOpen = false;
    let searchQuery = '';
    let activeProvider = '';
    let showAllNoise = false;

    const backdrop = doc.createElement('div');
    backdrop.id = 'model-picker-backdrop';
    backdrop.className = 'model-picker-backdrop hidden';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', '选择模型');

    const sheet = doc.createElement('div');
    sheet.className = 'model-picker-sheet';

    const header = doc.createElement('div');
    header.className = 'model-picker-header';
    const title = doc.createElement('h3');
    title.className = 'model-picker-title';
    title.textContent = '选择模型';
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'model-picker-close';
    closeBtn.setAttribute('aria-label', '关闭模型选择器');
    closeBtn.appendChild(makeSvg(doc, 'M18 6L6 18M6 6l12 12', { size: 16 }));
    header.append(title, closeBtn);

    const searchWrap = doc.createElement('div');
    searchWrap.className = 'model-picker-search-wrap';
    const searchInput = doc.createElement('input');
    searchInput.type = 'search';
    searchInput.id = 'model-picker-search';
    searchInput.className = 'model-picker-search';
    searchInput.placeholder = '搜索模型名或供应商…';
    searchInput.autocomplete = 'off';
    searchInput.spellcheck = false;
    searchWrap.appendChild(searchInput);

    const pillsWrap = doc.createElement('div');
    pillsWrap.className = 'model-picker-pills hidden';
    pillsWrap.setAttribute('role', 'group');
    pillsWrap.setAttribute('aria-label', '按供应商筛选');

    const listEl = doc.createElement('div');
    listEl.className = 'model-picker-list';
    listEl.setAttribute('role', 'listbox');

    const footer = doc.createElement('div');
    footer.className = 'model-picker-footer hidden';
    const toggleNoiseBtn = doc.createElement('button');
    toggleNoiseBtn.type = 'button';
    toggleNoiseBtn.className = 'model-picker-toggle';
    const countSpan = doc.createElement('span');
    countSpan.className = 'model-picker-count';
    footer.append(toggleNoiseBtn, countSpan);

    sheet.append(header, searchWrap, pillsWrap, listEl, footer);
    backdrop.appendChild(sheet);
    doc.body.appendChild(backdrop);

    function chooseModel(id) {
      if (id) recordRecentModel(storage, id);
      const changed = selectEl.value !== id;
      selectEl.value = id;
      close({ restoreFocus: true });
      if (changed) {
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    function appendRow(container, item, { selectedId, favoritesSet, showProviderTag = false } = {}) {
      const row = doc.createElement('div');
      row.className = 'model-picker-row';
      const isSelected = item.id === selectedId;
      if (isSelected) row.dataset.selected = 'true';

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'model-picker-item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(isSelected));
      btn.dataset.modelId = item.id;
      btn.disabled = Boolean(item.disabled);

      const check = doc.createElement('span');
      check.className = 'model-picker-check';
      if (isSelected) check.appendChild(makeSvg(doc, 'M20 6L9 17l-5-5', { size: 15 }));

      const name = doc.createElement('span');
      name.className = 'model-picker-name';
      name.textContent = item.label;
      name.title = item.id || item.label;

      btn.append(check, name);
      if (showProviderTag && item.group) {
        const tag = doc.createElement('span');
        tag.className = 'model-picker-tag';
        tag.textContent = item.group;
        btn.appendChild(tag);
      } else if (item.nonChat || item.staleSnapshot) {
        const tag = doc.createElement('span');
        tag.className = 'model-picker-tag';
        tag.textContent = item.nonChat ? '非对话' : '旧快照';
        btn.appendChild(tag);
      }
      btn.addEventListener('click', () => {
        if (!item.disabled) chooseModel(item.id);
      });
      row.appendChild(btn);

      if (item.id && !item.disabled) {
        const starred = favoritesSet.has(item.id);
        const starBtn = doc.createElement('button');
        starBtn.type = 'button';
        starBtn.className = 'model-picker-star';
        starBtn.setAttribute('aria-pressed', String(starred));
        starBtn.setAttribute('aria-label', starred ? `取消收藏 ${item.label}` : `收藏 ${item.label}`);
        starBtn.appendChild(makeSvg(
          doc,
          'M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14 2 9.27l6.91-1.01L12 2z',
          { filled: starred, size: 14 },
        ));
        starBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          toggleFavoriteModel(storage, item.id);
          render();
        });
        row.appendChild(starBtn);
      }
      container.appendChild(row);
    }

    function render() {
      const selectedId = selectEl.value || '';
      const { autoOption, items: rawItems } = readSelectModelItems(selectEl);
      const classified = classifyModels(rawItems, { selectedId });
      const favorites = readStorageList(storage, FAVORITES_KEY, MAX_FAVORITES);
      const recents = readStorageList(storage, RECENTS_KEY, MAX_RECENTS);
      const favoritesSet = new Set(favorites);

      const providerOrder = [];
      const providerCounts = new Map();
      for (const item of classified) {
        if (!item.group) continue;
        if (!providerCounts.has(item.group)) {
          providerOrder.push(item.group);
          providerCounts.set(item.group, 0);
        }
        if (showAllNoise || !item.hiddenByDefault) {
          providerCounts.set(item.group, providerCounts.get(item.group) + 1);
        }
      }
      if (activeProvider && !providerCounts.has(activeProvider)) activeProvider = '';

      pillsWrap.textContent = '';
      if (providerOrder.length >= 2) {
        pillsWrap.classList.remove('hidden');
        const totalVisible = classified.filter((i) => showAllNoise || !i.hiddenByDefault).length;
        const makePill = (label, value) => {
          const pill = doc.createElement('button');
          pill.type = 'button';
          pill.className = 'model-picker-pill';
          pill.textContent = label;
          pill.setAttribute('aria-pressed', String(activeProvider === value));
          pill.addEventListener('click', () => {
            activeProvider = value;
            render();
          });
          pillsWrap.appendChild(pill);
        };
        makePill(`全部 (${totalVisible})`, '');
        for (const p of providerOrder) {
          makePill(`${p} (${providerCounts.get(p) || 0})`, p);
        }
      } else {
        pillsWrap.classList.add('hidden');
      }

      const searching = Boolean(searchQuery.trim());
      const scoped = classified.filter((item) => {
        if (activeProvider && item.group !== activeProvider) return false;
        if (!searching && !showAllNoise && item.hiddenByDefault) return false;
        return matchesSearch(item, searchQuery);
      });

      listEl.textContent = '';
      if (autoOption && !searching && !activeProvider) {
        appendRow(listEl, autoOption, { selectedId, favoritesSet });
      }

      // Pinned Favorites + Recents section when not searching
      if (!searching) {
        const pinnedIds = [];
        for (const id of [...favorites, ...recents]) {
          if (!pinnedIds.includes(id)) pinnedIds.push(id);
        }
        const pinnedItems = pinnedIds
          .map((id) => classified.find((item) => item.id === id && !item.disabled))
          .filter((item) => item && (!activeProvider || item.group === activeProvider))
          .slice(0, 6);
        if (pinnedItems.length > 0) {
          const sec = doc.createElement('div');
          sec.className = 'model-picker-section-label';
          sec.textContent = '常用';
          listEl.appendChild(sec);
          for (const item of pinnedItems) {
            appendRow(listEl, item, { selectedId, favoritesSet, showProviderTag: providerOrder.length >= 2 });
          }
        }
      }

      // Grouped or flat main list
      const grouped = new Map();
      const flat = [];
      for (const item of scoped) {
        if (item.group && providerOrder.length >= 1) {
          if (!grouped.has(item.group)) grouped.set(item.group, []);
          grouped.get(item.group).push(item);
        } else {
          flat.push(item);
        }
      }

      for (const item of flat) {
        appendRow(listEl, item, { selectedId, favoritesSet });
      }
      for (const [groupName, groupItems] of grouped.entries()) {
        const sec = doc.createElement('div');
        sec.className = 'model-picker-section-label';
        sec.textContent = `${groupName} (${groupItems.length})`;
        listEl.appendChild(sec);
        for (const item of groupItems) {
          appendRow(listEl, item, { selectedId, favoritesSet });
        }
      }

      if (scoped.length === 0 && (searching || !autoOption)) {
        const empty = doc.createElement('div');
        empty.className = 'model-picker-empty';
        empty.textContent = '未找到匹配的模型';
        listEl.appendChild(empty);
      }

      const hiddenCount = classified.filter((item) =>
        item.hiddenByDefault && (!activeProvider || item.group === activeProvider)).length;
      if (hiddenCount > 0 || showAllNoise) {
        footer.classList.remove('hidden');
        toggleNoiseBtn.textContent = showAllNoise
          ? '收起旧版快照与非对话模型'
          : `显示旧版快照与非对话模型 (+${hiddenCount})`;
        countSpan.textContent = `${scoped.length} / ${classified.length}`;
      } else {
        footer.classList.add('hidden');
      }
    }

    function open() {
      if (isOpen || selectEl.disabled || selectEl.classList?.contains('hidden')) return;
      if (!selectEl.options || selectEl.options.length <= 1) return;
      isOpen = true;
      searchQuery = '';
      activeProvider = '';
      searchInput.value = '';
      render();
      backdrop.classList.remove('hidden');
      // Only auto-focus search on desktop so mobile does not immediately pop the soft keyboard over the pinned list.
      const isMobile = typeof globalScope.matchMedia === 'function' && globalScope.matchMedia('(max-width: 768px)').matches;
      if (!isMobile) searchInput.focus();
      else closeBtn.focus();
    }

    function close({ restoreFocus = false } = {}) {
      if (!isOpen) return;
      isOpen = false;
      backdrop.classList.add('hidden');
      if (restoreFocus && typeof selectEl.focus === 'function') selectEl.focus();
    }

    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      render();
    });
    toggleNoiseBtn.addEventListener('click', () => {
      showAllNoise = !showAllNoise;
      render();
    });
    closeBtn.addEventListener('click', () => close({ restoreFocus: true }));
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) close({ restoreFocus: true });
    });
    doc.addEventListener('keydown', (ev) => {
      if (isOpen && ev.key === 'Escape') {
        ev.preventDefault();
        close({ restoreFocus: true });
      }
    });

    // Intercept native dropdown opening on user click/tap/keyboard while keeping programmatic selectOption() intact.
    selectEl.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0 || selectEl.disabled) return;
      if (!selectEl.options || selectEl.options.length <= 1) return;
      ev.preventDefault();
      open();
    });
    let touchStartPos = null;
    selectEl.addEventListener('touchstart', (ev) => {
      if (selectEl.disabled || !ev.touches || ev.touches.length !== 1) return;
      touchStartPos = { x: ev.touches[0].clientX, y: ev.touches[0].clientY };
    }, { passive: true });
    selectEl.addEventListener('touchend', (ev) => {
      if (!touchStartPos || selectEl.disabled || !selectEl.options || selectEl.options.length <= 1) {
        touchStartPos = null;
        return;
      }
      const t = ev.changedTouches && ev.changedTouches[0];
      const moved = t && (Math.abs(t.clientX - touchStartPos.x) > 10 || Math.abs(t.clientY - touchStartPos.y) > 10);
      touchStartPos = null;
      if (!moved) {
        ev.preventDefault();
        open();
      }
    });
    selectEl.addEventListener('keydown', (ev) => {
      if (selectEl.disabled || !selectEl.options || selectEl.options.length <= 1) return;
      if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(ev.key)) {
        ev.preventDefault();
        open();
      }
    });
    selectEl.addEventListener('change', () => {
      if (selectEl.value) recordRecentModel(storage, selectEl.value);
    });

    return { open, close, render };
  }

  const exported = {
    FAVORITES_KEY,
    RECENTS_KEY,
    isNonChatModel,
    parseDatedSnapshot,
    classifyModels,
    matchesSearch,
    recordRecentModel,
    toggleFavoriteModel,
    attachModelPicker,
  };

  globalScope.HubModelPicker = exported;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }

  if (globalScope.document && typeof globalScope.document.getElementById === 'function') {
    const boot = () => {
      const el = globalScope.document.getElementById('model-select');
      if (el) attachModelPicker(el);
    };
    if (globalScope.document.readyState === 'loading') {
      globalScope.document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
