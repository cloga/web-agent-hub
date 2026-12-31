(function attachCloudAgentSelectors(globalScope) {
  'use strict';

  function trimString(value, maxLen = 0) {
    const str = typeof value === 'string' ? value.trim() : '';
    return maxLen > 0 && str.length > maxLen ? str.slice(0, maxLen) : str;
  }

  function createOptionEl(doc, label, value, { disabled = false, title = '' } = {}) {
    const opt = doc.createElement('option');
    opt.value = value;
    opt.textContent = label;
    if (disabled) opt.disabled = true;
    if (title) opt.title = title;
    return opt;
  }

  function normalizeHostModels(rawModels) {
    if (!Array.isArray(rawModels)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of rawModels) {
      let id = '';
      let label = '';
      let group = '';
      let subModes = null;
      if (typeof entry === 'string') {
        id = trimString(entry, 160);
      } else if (entry && typeof entry === 'object') {
        id = trimString(entry.id || entry.name, 160);
        label = trimString(entry.label || entry.name, 160);
        group = trimString(entry.group, 80);
        if (Array.isArray(entry.subModes)) {
          const filtered = entry.subModes.map((m) => trimString(m, 64)).filter(Boolean);
          if (filtered.length) subModes = Array.from(new Set(filtered));
        }
      }
      if (!id || id.toLowerCase() === 'auto' || seen.has(id)) continue;
      seen.add(id);
      if (!group) {
        const slash = id.indexOf('/');
        if (slash >= 1) {
          group = id.slice(0, slash);
          if (!label) label = id.slice(slash + 1);
        }
      }
      out.push({
        id,
        label: label || id,
        group,
        ...(subModes ? { subModes } : {}),
      });
    }
    return out;
  }

  function filterModelsForSubMode(rawModels, subModeId = '', subModes = []) {
    const normalized = normalizeHostModels(rawModels);
    const activeId = trimString(subModeId, 64);
    if (!activeId) return normalized;
    const modeList = Array.isArray(subModes) ? subModes : [];
    const activeMode = modeList.find((m) => m && m.id === activeId);
    if (activeMode && activeMode.supportsModelSwitch === false) return [];
    return normalized.filter((item) => !Array.isArray(item.subModes) || item.subModes.includes(activeId));
  }

  function partitionItemsByGroup(items) {
    const hasGroups = items.some((item) => Boolean(item.group));
    const flat = [];
    const groups = [];
    const groupMap = new Map();
    for (const item of items) {
      if (!hasGroups || !item.group) {
        flat.push(item);
        continue;
      }
      let bucket = groupMap.get(item.group);
      if (!bucket) {
        bucket = { label: item.group, items: [] };
        groupMap.set(item.group, bucket);
        groups.push(bucket);
      }
      bucket.items.push(item);
    }
    return { flat, groups };
  }

  function partitionHostModels(rawModels) {
    const normalized = normalizeHostModels(rawModels);
    return { normalized, ...partitionItemsByGroup(normalized) };
  }

  function appendGroupedOptions(selectEl, doc, flat, groups) {
    for (const item of flat) {
      selectEl.appendChild(createOptionEl(doc, item.label, item.id));
    }
    for (const bucket of groups) {
      const optgroup = doc.createElement('optgroup');
      optgroup.label = bucket.label;
      for (const item of bucket.items) {
        optgroup.appendChild(createOptionEl(doc, item.label, item.id));
      }
      selectEl.appendChild(optgroup);
    }
  }

  function populateSubModeSelect(selectEl, {
    host,
    session,
    selected = '',
    subModes = null,
    resolveHostCapabilities = null,
    doc = globalScope.document,
  } = {}) {
    if (!selectEl) return { selectedSubMode: '', activeSubMode: null, subModes: [] };
    const resolved = Array.isArray(subModes)
      ? subModes
      : (typeof resolveHostCapabilities === 'function' ? resolveHostCapabilities(host, session).subModes : []);
    selectEl.textContent = '';
    if (!resolved.length) {
      if (selectEl.classList) selectEl.classList.add('hidden');
      return { selectedSubMode: '', activeSubMode: null, subModes: [] };
    }
    const { flat, groups } = partitionItemsByGroup(resolved);
    appendGroupedOptions(selectEl, doc, flat, groups);
    const requested = trimString(selected, 64);
    const activeSubMode = resolved.find((m) => m.id === requested) || resolved[0];
    const selectedSubMode = activeSubMode ? activeSubMode.id : '';
    selectEl.value = selectedSubMode;
    selectEl.disabled = Boolean(host && host.online === false);
    if (selectEl.classList) selectEl.classList.remove('hidden');
    return { selectedSubMode, activeSubMode, subModes: resolved };
  }

  function populateModelSelect(selectEl, {
    host,
    session,
    editable = false,
    pending = false,
    pref = null,
    selected = '',
    subMode = '',
    subModes = null,
    resolveHostCapabilities = null,
    doc = globalScope.document,
  } = {}) {
    if (!selectEl) return { selectedModel: '', validIds: new Set() };
    const online = Boolean(host && host.online !== false);
    const resolvedSubModes = Array.isArray(subModes)
      ? subModes
      : (typeof resolveHostCapabilities === 'function' ? resolveHostCapabilities(host, session).subModes : []);
    const activeSubMode = subMode ? resolvedSubModes.find((m) => m.id === subMode) : null;
    const subModeBlocksModels = Boolean(activeSubMode && activeSubMode.supportsModelSwitch === false);
    const scopedModels = subMode && resolvedSubModes.length
      ? filterModelsForSubMode(host?.models, subMode, resolvedSubModes)
      : host?.models;
    const partitioned = (online && !subModeBlocksModels)
      ? partitionHostModels(scopedModels)
      : { normalized: [], flat: [], groups: [] };
    const validIds = new Set(partitioned.normalized.map((item) => item.id));

    selectEl.textContent = '';
    const baseDisabled = Boolean(pending) || subModeBlocksModels || (!editable && !validIds.size);
    const capDisabled = Boolean(selectEl.dataset?.capabilityDisabled === '1');
    selectEl.disabled = capDisabled || baseDisabled;
    if (selectEl.dataset) selectEl.dataset.baseDisabled = baseDisabled ? '1' : '0';
    selectEl.appendChild(createOptionEl(doc, '默认模型（自动）', ''));
    appendGroupedOptions(selectEl, doc, partitioned.flat, partitioned.groups);

    let status = pending ? '正在保存' : pref ? '已生效' : '';
    const offline = !host || host.online === false;
    const isSubModeScoped = Boolean(subMode && resolvedSubModes.length);
    const rawSelected = subModeBlocksModels ? '' : selected;
    const effectiveSelected = (isSubModeScoped && online && rawSelected && !validIds.has(rawSelected))
      ? ''
      : rawSelected;
    if (effectiveSelected && !validIds.has(effectiveSelected)) {
      status = offline ? '宿主机离线' : '当前宿主未上报该模型';
      selectEl.appendChild(createOptionEl(doc, `${offline ? '离线' : '不可用'} · ${effectiveSelected}`, effectiveSelected, {
        disabled: true,
        title: status,
      }));
    } else if (offline) {
      status = '宿主机离线';
    } else if (!partitioned.normalized.length) {
      status = '模型列表不可用';
    }
    const selectedModel = validIds.has(effectiveSelected) ? effectiveSelected : '';
    selectEl.value = effectiveSelected;
    const hideForSubMode = Boolean(isSubModeScoped && (subModeBlocksModels || (!validIds.size && !effectiveSelected)));
    const baseHidden = (!host && !session) || hideForSubMode;
    if (selectEl.dataset) {
      selectEl.dataset.preferenceStatus = status;
      selectEl.dataset.baseHidden = baseHidden ? '1' : '0';
    }
    if (selectEl.classList) selectEl.classList.toggle('hidden', capDisabled || baseHidden);
    return { selectedModel, validIds, status };
  }

  function extractHostModelIds(host, { includeAvailableModels = false } = {}) {
    if (!host || typeof host !== 'object') return [];
    const rawList = includeAvailableModels
      ? [
        ...(Array.isArray(host.availableModels) ? host.availableModels : []),
        ...(Array.isArray(host.models) ? host.models : []),
      ]
      : (Array.isArray(host.models) ? host.models : []);
    const ids = normalizeHostModels(rawList).map((item) => item.id);
    if (includeAvailableModels) {
      const def = resolveHostDefaultModel(host);
      if (def && !ids.includes(def)) ids.unshift(def);
    }
    return ids;
  }

  function resolveHostDefaultModel(host) {
    const explicit = trimString(host && typeof host === 'object' ? host.defaultModel : '', 160);
    if (!explicit || explicit.toLowerCase() === 'auto') return '';
    return explicit;
  }

  function readSessionModelPreference(session) {
    const pref = session && typeof session === 'object' ? session.chatPreferences?.model?.value : null;
    if (pref && typeof pref === 'object') {
      if (pref.mode === 'automatic') return { mode: 'automatic', id: '' };
      if (pref.mode === 'pinned') {
        const id = trimString(pref.id, 160);
        if (id && id.toLowerCase() !== 'auto') return { mode: 'pinned', id };
        if (id) return { mode: 'automatic', id: '' };
      }
    }
    const legacy = trimString(session && typeof session === 'object' ? session.preferredModel : '', 160);
    if (legacy && legacy.toLowerCase() !== 'auto') return { mode: 'pinned', id: legacy };
    if (legacy) return { mode: 'automatic', id: '' };
    return { mode: 'unset', id: '' };
  }

  const exported = {
    normalizeHostModels,
    extractHostModelIds,
    resolveHostDefaultModel,
    readSessionModelPreference,
    filterModelsForSubMode,
    partitionHostModels,
    populateSubModeSelect,
    populateModelSelect,
  };

  globalScope.CloudAgentSelectors = exported;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
