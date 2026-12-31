(function (root) {
  'use strict';

  const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
  const NO_SPACE_UNIT_RE = /^(?:%|°[CF]|℃|℉)$/;

  const STATELESS_DOMAINS = new Set(['button', 'scene']);
  const TOGGLEABLE_DOMAINS = new Set([
    'light', 'switch', 'fan', 'climate', 'cover', 'media_player', 'humidifier', 'siren', 'script',
  ]);
  const PRIMARY_DOMAINS = new Set([
    'light', 'switch', 'fan', 'climate', 'cover', 'media_player', 'humidifier',
    'vacuum', 'siren', 'scene', 'script', 'lock', 'alarm_control_panel',
  ]);
  const SETTING_DOMAINS = new Set(['number', 'select']);

  const DOMAIN_LABELS = Object.freeze({
    light: '灯光',
    switch: '开关',
    fan: '风扇',
    climate: '空调',
    cover: '窗帘',
    media_player: '媒体播放',
    humidifier: '加湿器',
    vacuum: '扫地机',
    siren: '警报器',
    scene: '场景',
    script: '脚本',
    lock: '门锁',
    alarm_control_panel: '安防',
    number: '数值',
    select: '选项',
    button: '按键',
  });

  const STATE_LABELS = Object.freeze({
    on: { text: '已开启', cls: 'is-on', isOn: true },
    off: { text: '已关闭', cls: '', isOn: false },
    playing: { text: '播放中', cls: 'is-on', isOn: true },
    paused: { text: '已暂停', cls: 'is-on', isOn: true },
    idle: { text: '待机中', cls: 'is-ready', isOn: false },
    standby: { text: '待机', cls: 'is-ready', isOn: false },
    open: { text: '已打开', cls: 'is-on', isOn: true },
    closed: { text: '已关闭', cls: '', isOn: false },
    opening: { text: '打开中', cls: 'is-on', isOn: true },
    closing: { text: '关闭中', cls: '', isOn: false },
    locked: { text: '已上锁', cls: 'is-on', isOn: true },
    unlocked: { text: '已解锁', cls: '', isOn: false },
    cleaning: { text: '清扫中', cls: 'is-on', isOn: true },
    returning: { text: '回充中', cls: 'is-on', isOn: true },
    docked: { text: '充电中', cls: 'is-ready', isOn: false },
    heat: { text: '制热', cls: 'is-on', isOn: true },
    cool: { text: '制冷', cls: 'is-on', isOn: true },
    auto: { text: '自动', cls: 'is-on', isOn: true },
    dry: { text: '除湿', cls: 'is-on', isOn: true },
    fan_only: { text: '送风', cls: 'is-on', isOn: true },
  });

  function resolveDomain(dev) {
    const explicit = String(dev?.domain || '').trim().toLowerCase();
    if (explicit) return explicit;
    const entityId = String(dev?.entityId || '').trim().toLowerCase();
    const dot = entityId.indexOf('.');
    return dot > 0 ? entityId.slice(0, dot) : '';
  }

  function cleanDisplayName(name, fallback = '') {
    const raw = String(name || fallback || '').trim();
    if (!raw) return '';
    return raw.replace(/\s*\*\s*/g, ' · ').replace(/\s{2,}/g, ' ').trim();
  }

  function formatValueWithUnit(raw, unit) {
    const val = String(raw || '').trim();
    const u = String(unit || '').trim();
    if (!val || !u) return val;
    if (val.endsWith(u)) return val;
    return NO_SPACE_UNIT_RE.test(u) ? `${val}${u}` : `${val} ${u}`;
  }

  function formatSmartHomeState(state, dev = null) {
    const domain = resolveDomain(dev);
    const raw = String(state ?? '').trim();
    const s = raw.toLowerCase();

    if (STATELESS_DOMAINS.has(domain)) {
      if (s === 'unavailable') {
        return { text: '离线', cls: 'is-unavailable', isOn: false, unavailable: true, stateless: true };
      }
      const isIso = ISO_TIMESTAMP_RE.test(raw);
      return {
        text: '可触发',
        cls: 'is-ready',
        isOn: false,
        unavailable: false,
        stateless: true,
        ...(isIso ? { lastTriggeredAt: raw } : {}),
      };
    }

    if (s === 'unavailable') {
      return { text: '离线', cls: 'is-unavailable', isOn: false, unavailable: true };
    }
    if (domain === 'script' && (!s || s === 'unknown')) {
      return { text: '可触发', cls: 'is-ready', isOn: false, unavailable: false, stateless: true };
    }
    if (!s || s === 'unknown') {
      return { text: '状态未知', cls: 'is-unavailable', isOn: false, unavailable: true };
    }
    if (domain === 'script' && s === 'on') {
      return { text: '运行中', cls: 'is-on', isOn: true, unavailable: false };
    }

    const mapped = STATE_LABELS[s];
    if (mapped) {
      return { text: mapped.text, cls: mapped.cls, isOn: mapped.isOn, unavailable: false };
    }
    return {
      text: formatValueWithUnit(raw, dev?.unit),
      cls: 'is-value',
      isOn: false,
      unavailable: false,
    };
  }

  function resolveSmartHomeAction(dev, st) {
    const domain = resolveDomain(dev);
    if (domain === 'button') {
      return {
        action: 'press',
        label: '触发',
        primary: false,
        nextState: null,
        successVerb: '已触发',
        ariaVerb: '触发',
      };
    }
    if (domain === 'scene') {
      return {
        action: 'turn_on',
        label: '执行',
        primary: false,
        nextState: null,
        successVerb: '已执行场景',
        ariaVerb: '执行',
      };
    }
    if (TOGGLEABLE_DOMAINS.has(domain)) {
      if (domain === 'cover') {
        return {
          action: st.isOn ? 'turn_off' : 'turn_on',
          label: st.isOn ? '关闭' : '打开',
          primary: !st.isOn,
          nextState: st.isOn ? 'closed' : 'open',
          successVerb: st.isOn ? '已关闭' : '已打开',
          ariaVerb: st.isOn ? '关闭' : '打开',
        };
      }
      return {
        action: st.isOn ? 'turn_off' : 'turn_on',
        label: st.isOn ? '关' : '开',
        primary: !st.isOn,
        nextState: st.isOn ? 'off' : 'on',
        successVerb: st.isOn ? '已关闭' : '已开启',
        ariaVerb: st.isOn ? '关闭' : '开启',
      };
    }
    return null;
  }

  function classifySmartHomeDevice(dev, index = 0) {
    const domain = resolveDomain(dev);
    const st = formatSmartHomeState(dev?.state, dev);
    const tier = PRIMARY_DOMAINS.has(domain) ? 0
      : (SETTING_DOMAINS.has(domain) ? 1 : (domain === 'button' ? 2 : 3));
    const activeRank = st.isOn ? 0 : (st.cls === 'is-ready' ? 1 : 2);
    const displayName = cleanDisplayName(dev?.name, dev?.entityId);
    const domainLabel = DOMAIN_LABELS[domain] || domain || '设备';
    return { dev, index, domain, domainLabel, displayName, st, tier, activeRank };
  }

  function partitionSmartHomeDevices(devices) {
    const list = Array.isArray(devices) ? devices : [];
    const available = [];
    const offline = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = classifySmartHomeDevice(list[i], i);
      if (item.st.unavailable) offline.push(item);
      else available.push(item);
    }
    available.sort((a, b) => (
      a.tier - b.tier
      || (a.tier === 0 ? a.activeRank - b.activeRank : 0)
      || a.index - b.index
    ));
    offline.sort((a, b) => a.tier - b.tier || a.index - b.index);

    const commonCount = available.filter((item) => item.tier < 2).length;
    const buttonCount = available.filter((item) => item.tier === 2).length;
    return { available, offline, commonCount, buttonCount };
  }

  function matchesSearch(item, q) {
    if (!q) return true;
    const hay = `${item.displayName} ${item.dev?.name || ''} ${item.dev?.entityId || ''} ${item.domain} ${item.domainLabel}`.toLowerCase();
    return hay.includes(q);
  }

  function renderDeviceRow({ doc, makeEl, item, pendingEntityIds, onControlDevice, isOffline = false }) {
    const { dev, st, displayName, domainLabel } = item;
    const row = makeEl(doc, 'div', `integration-device-row${isOffline ? ' is-offline' : ''}`);
    row.setAttribute('data-entity-id', String(dev.entityId || ''));

    const info = makeEl(doc, 'div', 'integration-device-info');
    const nameEl = makeEl(doc, 'span', 'integration-device-name', displayName || dev.entityId);
    if (displayName) nameEl.setAttribute('title', displayName);
    const subText = [domainLabel, dev.entityId].filter(Boolean).join(' · ');
    const subEl = makeEl(doc, 'span', 'integration-device-sub', subText);
    if (dev.entityId) subEl.setAttribute('title', String(dev.entityId));
    info.append(nameEl, subEl);

    const controls = makeEl(doc, 'div', 'integration-device-controls');
    const pill = makeEl(doc, 'span', `integration-state-pill ${st.cls}`.trim(), st.text);
    if (st.lastTriggeredAt) pill.setAttribute('title', `上次触发：${st.lastTriggeredAt}`);
    controls.appendChild(pill);

    const actionSpec = resolveSmartHomeAction(dev, st);
    if (actionSpec) {
      const inFlight = Boolean(pendingEntityIds?.has?.(dev.entityId));
      const btnCls = `integration-btn${actionSpec.primary && !st.unavailable ? ' is-primary' : ''}`;
      const btn = makeEl(doc, 'button', btnCls, inFlight ? '处理中…' : actionSpec.label);
      btn.type = 'button';
      btn.disabled = inFlight || st.unavailable || Boolean(dev.protected);
      btn.setAttribute('aria-label', `${actionSpec.ariaVerb} ${displayName || dev.entityId}`);
      btn.addEventListener('click', () => { void onControlDevice(dev); });
      controls.appendChild(btn);
    } else if (dev.protected) {
      controls.appendChild(makeEl(doc, 'span', 'integration-badge integration-badge-subtle', '已保护'));
    }

    row.append(info, controls);
    return row;
  }

  function renderSmartHomeCard({
    doc, makeEl, makeSvg, targetDevice, rpcUnsupported, loading, smartHome, onControlDevice,
  }) {
    const card = makeEl(doc, 'section', 'integration-card');
    card.setAttribute('data-connector', 'smart-home');

    const head = makeEl(doc, 'div', 'integration-card-head');
    const titleGroup = makeEl(doc, 'div', 'integration-card-title-group');
    titleGroup.append(
      makeSvg(doc, ['M3 10.5 12 3l9 7.5', 'M5 9.5V20h14V9.5', 'M9 20v-6h6v6'], 'integration-card-icon'),
      makeEl(doc, 'h3', 'integration-card-title', '小米家居（Home Assistant）'),
    );

    const isReady = Boolean(targetDevice?.online && smartHome.configured && smartHome.enabled);
    const { available, offline, commonCount, buttonCount } = isReady
      ? partitionSmartHomeDevices(smartHome.devices)
      : { available: [], offline: [], commonCount: 0, buttonCount: 0 };

    const meta = makeEl(doc, 'div', 'integration-card-meta');
    let badgeText = '离线';
    let badgeCls = 'is-offline';
    if (targetDevice?.online) {
      if (smartHome.configured && smartHome.enabled) {
        badgeText = '已连接';
        badgeCls = 'is-online';
      } else if (smartHome.configured) {
        badgeText = '未启用';
        badgeCls = 'is-attention';
      } else {
        badgeText = '未配置';
        badgeCls = '';
      }
    }
    meta.appendChild(makeEl(doc, 'span', `integration-badge ${badgeCls}`.trim(), badgeText));
    if (isReady && !rpcUnsupported && smartHome.devices.length > 0) {
      meta.appendChild(makeEl(doc, 'span', `integration-badge${available.length > 0 ? ' is-online' : ''}`, `${available.length} 项可用`));
      if (offline.length > 0) {
        meta.appendChild(makeEl(doc, 'span', 'integration-badge integration-badge-subtle', `${offline.length} 项离线`));
      }
    }
    head.append(titleGroup, meta);
    card.appendChild(head);

    if (!targetDevice?.online) {
      card.appendChild(makeEl(doc, 'p', 'integration-empty', '暂无在线家庭网关设备，请确认网关在线后点击右上角刷新。'));
      return card;
    }
    if (rpcUnsupported) {
      card.appendChild(makeEl(doc, 'p', 'integration-empty', '当前网关版本暂不支持集成控制接口，升级网关后即可管理小米家居设备。'));
      return card;
    }
    if (!smartHome.configured || !smartHome.enabled) {
      card.appendChild(makeEl(doc, 'p', 'integration-empty', '尚未配置或启用 Home Assistant 集成。'));
      return card;
    }
    if (smartHome.devices.length === 0) {
      card.appendChild(makeEl(doc, 'p', 'integration-empty', loading ? '正在加载设备列表…' : '暂未发现可控制的家居设备。'));
      return card;
    }

    const showFilterPills = commonCount > 0 && buttonCount > 0;
    if (!showFilterPills && smartHome.filter !== 'all') smartHome.filter = 'all';
    const showSearch = smartHome.devices.length > 6;
    if (!showSearch && smartHome.query) smartHome.query = '';

    const filterBtns = new Map();
    let searchInput = null;
    const contentHost = makeEl(doc, 'div', 'integration-smart-home-content');

    function syncFilterPillState() {
      const hasQuery = Boolean(String(smartHome.query || '').trim());
      for (const [key, btn] of filterBtns.entries()) {
        const active = !hasQuery && (smartHome.filter || 'all') === key;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }

    function renderContent() {
      syncFilterPillState();
      const nodes = [];
      const q = String(smartHome.query || '').trim().toLowerCase();

      if (q) {
        const onlineHits = available.filter((item) => matchesSearch(item, q));
        const offlineHits = offline.filter((item) => matchesSearch(item, q));
        if (onlineHits.length === 0 && offlineHits.length === 0) {
          nodes.push(makeEl(doc, 'p', 'integration-empty', `未找到匹配「${String(smartHome.query || '').trim()}」的设备或实体。`));
        } else {
          const list = makeEl(doc, 'div', 'integration-device-list');
          for (const item of onlineHits) {
            list.appendChild(renderDeviceRow({ doc, makeEl, item, pendingEntityIds: smartHome.pendingEntityIds, onControlDevice, isOffline: false }));
          }
          if (offlineHits.length > 0 && onlineHits.length > 0) {
            list.appendChild(makeEl(doc, 'p', 'integration-section-divider', `离线匹配（${offlineHits.length}）`));
          }
          for (const item of offlineHits) {
            list.appendChild(renderDeviceRow({ doc, makeEl, item, pendingEntityIds: smartHome.pendingEntityIds, onControlDevice, isOffline: true }));
          }
          nodes.push(list);
        }
        contentHost.replaceChildren(...nodes);
        return;
      }

      const activeFilter = smartHome.filter || 'all';
      const visibleAvailable = activeFilter === 'common'
        ? available.filter((item) => item.tier < 2)
        : (activeFilter === 'buttons' ? available.filter((item) => item.tier === 2) : available);

      if (available.length === 0) {
        nodes.push(makeEl(
          doc,
          'p',
          'integration-empty',
          `Home Assistant 连接正常，当前 ${offline.length} 项设备实体在米家云端或局域网离线（如设备未通电或未连网），上线后刷新即可控制。`,
        ));
      } else if (visibleAvailable.length > 0) {
        const list = makeEl(doc, 'div', 'integration-device-list');
        for (const item of visibleAvailable) {
          list.appendChild(renderDeviceRow({ doc, makeEl, item, pendingEntityIds: smartHome.pendingEntityIds, onControlDevice, isOffline: false }));
        }
        nodes.push(list);
      }

      if (offline.length > 0) {
        const expanded = Boolean(smartHome.showOffline);
        const toggleBtn = makeEl(
          doc,
          'button',
          'integration-offline-toggle',
          expanded ? `收起离线设备（${offline.length}）` : `展开离线设备（${offline.length}）`,
        );
        toggleBtn.type = 'button';
        toggleBtn.setAttribute('data-action', 'toggle-offline');
        toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        toggleBtn.addEventListener('click', () => {
          smartHome.showOffline = !smartHome.showOffline;
          renderContent();
        });
        nodes.push(toggleBtn);

        if (expanded) {
          const offList = makeEl(doc, 'div', 'integration-device-list is-offline-list');
          for (const item of offline) {
            offList.appendChild(renderDeviceRow({ doc, makeEl, item, pendingEntityIds: smartHome.pendingEntityIds, onControlDevice, isOffline: true }));
          }
          nodes.push(offList);
        }
      }

      contentHost.replaceChildren(...nodes);
    }

    if (showFilterPills || showSearch) {
      const toolbar = makeEl(doc, 'div', 'integration-filter-bar');
      if (showFilterPills) {
        const pillGroup = makeEl(doc, 'div', 'integration-filter-pills');
        pillGroup.setAttribute('role', 'group');
        pillGroup.setAttribute('aria-label', '设备筛选');
        for (const [key, label] of [
          ['all', `全部可用 (${available.length})`],
          ['common', `常用控制 (${commonCount})`],
          ['buttons', `按键 (${buttonCount})`],
        ]) {
          const btn = makeEl(doc, 'button', 'integration-filter-pill', label);
          btn.type = 'button';
          btn.setAttribute('data-filter', key);
          btn.addEventListener('click', () => {
            smartHome.query = '';
            if (searchInput) searchInput.value = '';
            smartHome.filter = key;
            renderContent();
          });
          filterBtns.set(key, btn);
          pillGroup.appendChild(btn);
        }
        toolbar.appendChild(pillGroup);
      }
      if (showSearch) {
        searchInput = makeEl(doc, 'input', 'integration-search-input');
        searchInput.type = 'search';
        searchInput.placeholder = '筛选设备或实体…';
        searchInput.value = String(smartHome.query || '');
        searchInput.setAttribute('aria-label', '筛选智能家居设备');
        searchInput.addEventListener('input', (e) => {
          smartHome.query = String(e.target?.value ?? searchInput.value ?? '');
          renderContent();
        });
        toolbar.appendChild(searchInput);
      }
      card.appendChild(toolbar);
    }

    renderContent();
    card.appendChild(contentHost);
    return card;
  }

  const api = {
    DOMAIN_LABELS,
    cleanDisplayName,
    formatSmartHomeState,
    resolveSmartHomeAction,
    classifySmartHomeDevice,
    partitionSmartHomeDevices,
    renderSmartHomeCard,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.IntegrationsSmartHomeCard = api;
})(typeof window !== 'undefined' ? window : globalThis);
