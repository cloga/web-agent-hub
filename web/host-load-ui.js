(() => {
  'use strict';

  function isFiniteNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function formatDurationShort(ms, language = 'zh-CN') {
    const en = language === 'en';
    if (!isFiniteNum(ms) || ms < 0) return '';
    const totalSec = Math.max(1, Math.round(ms / 1000));
    if (totalSec < 60) return en ? `${totalSec}s` : `${totalSec}秒`;
    const totalMin = Math.round(totalSec / 60);
    if (totalMin < 60) return en ? `${totalMin}m` : `${totalMin}分钟`;
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    if (en) return mins ? `${hours}h ${mins}m` : `${hours}h`;
    return mins ? `${hours}小时${mins}分` : `${hours}小时`;
  }

  function evaluateLoadMetrics(load, { resourcePressure = 'none', queuedTurnsCount = null } = {}) {
    if (!load || typeof load !== 'object') return 'unknown';
    const cpu = isFiniteNum(load.cpuPct) ? load.cpuPct : null;
    const mem = isFiniteNum(load.memoryPct) ? load.memoryPct : null;
    const diskPct = isFiniteNum(load.diskFreePct) ? load.diskFreePct : null;
    const diskGb = isFiniteNum(load.diskFreeGb) ? load.diskFreeGb : null;
    const lag = isFiniteNum(load.eventLoopLagMs) ? load.eventLoopLagMs : null;
    const queue = isFiniteNum(queuedTurnsCount) ? queuedTurnsCount : 0;
    const hasAny = cpu !== null || mem !== null || diskPct !== null || diskGb !== null || lag !== null;
    if (!hasAny) return 'unknown';

    const diskCritical = (diskPct !== null && diskPct <= 5) || (diskGb !== null && diskGb < 2);
    if (
      resourcePressure === 'critical'
      || resourcePressure === 'memory_high'
      || resourcePressure === 'disk_low'
      || (mem !== null && mem >= 90)
      || (cpu !== null && cpu >= 90)
      || (lag !== null && lag >= 1000)
      || diskCritical
    ) {
      return 'critical';
    }
    if (
      (mem !== null && mem >= 80)
      || (cpu !== null && cpu >= 80)
      || (lag !== null && lag >= 400)
      || queue >= 2
    ) {
      return 'elevated';
    }
    return 'normal';
  }

  function classifyHostLoad(host) {
    if (!host || typeof host !== 'object') {
      return { level: 'unknown', load: null, offline: false };
    }
    if (!host.online) {
      const lastKnown = host.lastKnownLoad && typeof host.lastKnownLoad === 'object' ? host.lastKnownLoad : null;
      return {
        level: 'offline',
        lastKnownLevel: lastKnown ? evaluateLoadMetrics(lastKnown) : 'unknown',
        load: lastKnown,
        offline: true,
      };
    }
    const load = host.loadSummary && host.loadSummary.freshness === 'fresh' ? host.loadSummary : null;
    if (!load) return { level: 'unknown', load: null, offline: false };
    const level = evaluateLoadMetrics(load, {
      resourcePressure: host.resourcePressure || 'none',
      queuedTurnsCount: host.queuedTurnsCount,
    });
    return { level, load, offline: false };
  }

  function formatCompactLoad(load, { language = 'zh-CN', includeDiskIfLow = true } = {}) {
    if (!load || typeof load !== 'object') return '';
    const en = language === 'en';
    const parts = [];
    if (isFiniteNum(load.cpuPct)) parts.push(`CPU ${load.cpuPct}%`);
    if (isFiniteNum(load.memoryPct)) parts.push(`${en ? 'RAM' : '内存'} ${load.memoryPct}%`);
    if (isFiniteNum(load.eventLoopLagMs) && load.eventLoopLagMs >= 200) {
      parts.push(`${en ? 'Lag' : '卡顿'} ${load.eventLoopLagMs}ms`);
    }
    if (includeDiskIfLow) {
      const lowPct = isFiniteNum(load.diskFreePct) && load.diskFreePct <= 10;
      const lowGb = isFiniteNum(load.diskFreeGb) && load.diskFreeGb < 5;
      if (lowPct || lowGb) {
        const diskStr = isFiniteNum(load.diskFreeGb) ? `${load.diskFreeGb}GB` : `${load.diskFreePct}%`;
        parts.push(`${en ? 'Disk free' : '剩余磁盘'} ${diskStr}`);
      }
    }
    return parts.join(' · ');
  }

  function formatTelemetryDetail(host, { language = 'zh-CN' } = {}) {
    if (!host || typeof host !== 'object') return '';
    const en = language === 'en';
    const info = classifyHostLoad(host);
    const load = info.load;
    if (!load) return '';
    const parts = [];
    if (isFiniteNum(load.cpuPct)) parts.push(`CPU ${load.cpuPct}%`);
    if (isFiniteNum(load.memoryPct)) parts.push(`${en ? 'RAM' : '内存'} ${load.memoryPct}%`);
    if (isFiniteNum(load.diskFreeGb) || isFiniteNum(load.diskFreePct)) {
      const gb = isFiniteNum(load.diskFreeGb) ? `${load.diskFreeGb}GB` : '';
      const pct = isFiniteNum(load.diskFreePct) ? `${load.diskFreePct}%` : '';
      const val = gb && pct ? `${gb} (${pct})` : (gb || pct);
      parts.push(`${en ? 'Disk free' : '磁盘剩余'} ${val}`);
    }
    if (isFiniteNum(load.eventLoopLagMs)) {
      parts.push(`${en ? 'Loop lag' : '事件循环延迟'} ${load.eventLoopLagMs}ms`);
    }
    if (host.online && isFiniteNum(host.queuedTurnsCount) && host.queuedTurnsCount > 0) {
      parts.push(en ? `${host.queuedTurnsCount} queued` : `排队 ${host.queuedTurnsCount}`);
    }
    if (isFiniteNum(load.orphanWorktreesCount) && load.orphanWorktreesCount > 0) {
      parts.push(en ? `${load.orphanWorktreesCount} orphan worktrees` : `孤立 worktree ${load.orphanWorktreesCount}`);
    }
    if (parts.length === 0) return '';
    if (!host.online) {
      const age = isFiniteNum(load.ageMs) ? ` (${formatDurationShort(load.ageMs, language)}${en ? ' ago' : '前'})` : '';
      return `${en ? 'Last load before offline' : '失联前最后负载'}${age}: ${parts.join(' · ')}`;
    }
    return parts.join(' · ');
  }

  function formatRecoverySummary(lastRecovery, { language = 'zh-CN' } = {}) {
    if (!lastRecovery || typeof lastRecovery !== 'object') return '';
    const en = language === 'en';
    const reasonMap = en
      ? {
        suspected_overload_crash: 'Suspected overload crash',
        process_restarted: 'Worker restarted',
        network_or_sleep: 'Network drop or sleep',
      }
      : {
        suspected_overload_crash: '疑似过载崩溃',
        process_restarted: '进程曾重启',
        network_or_sleep: '休眠或网络中断',
      };
    const label = reasonMap[lastRecovery.reason] || (en ? 'Recovered' : '曾离线恢复');
    const dur = formatDurationShort(lastRecovery.offlineDurationMs, language);
    const loadText = formatCompactLoad(lastRecovery.lastLoadBeforeOffline, { language });
    const extras = [];
    if (dur) extras.push(en ? `offline ${dur}` : `离线 ${dur}`);
    if (loadText) extras.push(en ? `prior ${loadText}` : `断连前 ${loadText}`);
    return extras.length ? `${label}（${extras.join(' · ')}）` : label;
  }

  function levelRank(level) {
    if (level === 'normal') return 0;
    if (level === 'unknown') return 1;
    if (level === 'elevated') return 2;
    return 3;
  }

  function pickAlternativeOnlineHost(currentHost, hosts) {
    if (!Array.isArray(hosts) || hosts.length < 2) return null;
    const currentId = currentHost?.hostId || '';
    const currentInfo = classifyHostLoad(currentHost);
    const currentRank = currentHost?.online ? levelRank(currentInfo.level) : 4;
    const candidates = hosts
      .filter((h) => h && h.online && h.hostId && h.hostId !== currentId)
      .map((h) => ({ host: h, info: classifyHostLoad(h) }))
      .filter(({ info }) => info.level !== 'critical' && levelRank(info.level) < currentRank);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const rankDiff = levelRank(a.info.level) - levelRank(b.info.level);
      if (rankDiff !== 0) return rankDiff;
      const activeDiff = (Number(a.host.activeTurnsCount) || 0) - (Number(b.host.activeTurnsCount) || 0);
      if (activeDiff !== 0) return activeDiff;
      const memA = isFiniteNum(a.info.load?.memoryPct) ? a.info.load.memoryPct : 50;
      const memB = isFiniteNum(b.info.load?.memoryPct) ? b.info.load.memoryPct : 50;
      if (memA !== memB) return memA - memB;
      const cpuA = isFiniteNum(a.info.load?.cpuPct) ? a.info.load.cpuPct : 50;
      const cpuB = isFiniteNum(b.info.load?.cpuPct) ? b.info.load.cpuPct : 50;
      return cpuA - cpuB;
    });
    return candidates[0].host;
  }

  function renderTopbarLoadPill(pillEl, host, { language = 'zh-CN' } = {}) {
    if (!pillEl) return;
    const info = classifyHostLoad(host);
    if (!host || !host.online || (info.level !== 'elevated' && info.level !== 'critical')) {
      pillEl.classList.add('hidden');
      pillEl.textContent = '';
      pillEl.removeAttribute('data-level');
      pillEl.removeAttribute('title');
      return;
    }
    const en = language === 'en';
    const compact = formatCompactLoad(info.load, { language });
    pillEl.textContent = compact || (info.level === 'critical' ? (en ? 'High load' : '高负载') : (en ? 'Busy' : '负载偏高'));
    pillEl.dataset.level = info.level;
    pillEl.title = formatTelemetryDetail(host, { language }) || pillEl.textContent;
    pillEl.classList.remove('hidden');
  }

  function renderComposerLoadNotice(containerEl, {
    host,
    hosts = [],
    isRoom = false,
    language = 'zh-CN',
    onSwitchHost,
  } = {}) {
    if (!containerEl) return;
    containerEl.replaceChildren();
    if (isRoom || !host) {
      containerEl.classList.add('hidden');
      containerEl.removeAttribute('data-level');
      return;
    }
    const info = classifyHostLoad(host);
    const showHighLoad = host.online && (info.level === 'elevated' || info.level === 'critical');
    const showOfflineSnapshot = !host.online && Boolean(info.load);
    if (!showHighLoad && !showOfflineSnapshot) {
      containerEl.classList.add('hidden');
      containerEl.removeAttribute('data-level');
      return;
    }

    const en = language === 'en';
    const hostName = String(host.displayName || host.hostId || '');
    const compact = formatCompactLoad(info.load, { language });
    const level = showOfflineSnapshot ? 'offline' : info.level;
    containerEl.dataset.level = level;

    const textEl = document.createElement('span');
    textEl.className = 'host-load-notice-text';
    if (showOfflineSnapshot) {
      textEl.textContent = en
        ? `Host "${hostName}" is offline · Last load: ${compact}`
        : `主机「${hostName}」已离线 · 失联前负载：${compact}`;
    } else if (info.level === 'critical') {
      textEl.textContent = en
        ? `Host "${hostName}" is under heavy load (${compact}). New turns may slow down or disconnect.`
        : `当前主机「${hostName}」高负载（${compact}），继续执行重任务可能变慢或断连。`;
    } else {
      textEl.textContent = en
        ? `Host "${hostName}" load is elevated (${compact}).`
        : `当前主机「${hostName}」负载偏高（${compact}），重任务建议错峰或切换主机。`;
    }
    containerEl.appendChild(textEl);

    const alt = pickAlternativeOnlineHost(host, hosts);
    if (alt && typeof onSwitchHost === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'host-load-notice-switch';
      const altName = String(alt.displayName || alt.hostId);
      btn.textContent = en ? `Switch to ${altName}` : `切换至 ${altName}`;
      btn.addEventListener('click', () => {
        Promise.resolve(onSwitchHost(alt)).catch(() => {});
      });
      containerEl.appendChild(btn);
    }

    containerEl.classList.remove('hidden');
  }

  function appendSettingsTelemetry(containerEl, host, { language = 'zh-CN' } = {}) {
    if (!containerEl || !host) return;
    const detail = formatTelemetryDetail(host, { language });
    const info = classifyHostLoad(host);
    if (detail) {
      const line = document.createElement('div');
      line.className = 'host-telemetry-line';
      line.dataset.level = info.level;
      line.textContent = detail;
      containerEl.appendChild(line);
    }
    const recovery = formatRecoverySummary(host.lastRecovery, { language });
    if (recovery) {
      const badge = document.createElement('div');
      badge.className = 'host-recovery-badge';
      badge.dataset.reason = host.lastRecovery.reason || 'network_or_sleep';
      badge.textContent = recovery;
      containerEl.appendChild(badge);
    }
  }

  function syncHostLoadViews({ pillEl, noticeEl, host, hosts, isRoom, language, onSwitchHost } = {}) {
    renderTopbarLoadPill(pillEl, isRoom ? null : host, { language });
    renderComposerLoadNotice(noticeEl, { host, hosts, isRoom, language, onSwitchHost });
  }

  const MACHINE_OS_LABELS = Object.freeze({
    windows: 'Windows',
    ubuntu: 'Ubuntu',
    linux: 'Linux',
    macos: 'macOS',
    generic: '',
  });

  function resolveMachineOsKind(hosts) {
    const list = Array.isArray(hosts) ? hosts.filter(Boolean) : (hosts ? [hosts] : []);
    for (const h of list) {
      const distro = String(h.osDistro || '').trim().toLowerCase();
      const platform = String(h.osPlatform || '').trim().toLowerCase();
      if (distro === 'ubuntu') return 'ubuntu';
      if (platform === 'win32' || platform === 'windows') return 'windows';
      if (platform === 'darwin' || platform === 'macos') return 'macos';
      if (platform === 'linux') return 'linux';
    }
    for (const h of list) {
      const tree = Array.isArray(h.workspaceTree) ? h.workspaceTree : [];
      for (const ws of tree) {
        const p = String(ws?.path || '').trim();
        if (!p) continue;
        if (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\')) return 'windows';
        if (/^\/Users\//.test(p)) return 'macos';
        if (/^\/(?:home|root|srv|opt|var)\//.test(p)) return 'linux';
      }
    }
    return 'generic';
  }

  function createMachineOsIconSvg(hosts, doc = typeof document !== 'undefined' ? document : null) {
    if (!doc) return null;
    const kind = resolveMachineOsKind(hosts);
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('machine-icon-svg');
    svg.dataset.osKind = kind;

    const addEl = (tag, attrs) => {
      const el = doc.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      svg.appendChild(el);
    };

    if (kind === 'windows') {
      // Crisp 4-pane Windows logo (monochrome currentColor)
      addEl('rect', { x: 2, y: 2, width: 5.2, height: 5.2, rx: 0.9, fill: 'currentColor' });
      addEl('rect', { x: 8.8, y: 2, width: 5.2, height: 5.2, rx: 0.9, fill: 'currentColor' });
      addEl('rect', { x: 2, y: 8.8, width: 5.2, height: 5.2, rx: 0.9, fill: 'currentColor' });
      addEl('rect', { x: 8.8, y: 8.8, width: 5.2, height: 5.2, rx: 0.9, fill: 'currentColor' });
    } else if (kind === 'ubuntu') {
      // Iconic Ubuntu Circle of Friends (ring + 3 nodes at 120 deg)
      addEl('circle', { cx: 8, cy: 8, r: 4.3, stroke: 'currentColor', 'stroke-width': '1.45' });
      addEl('circle', { cx: 12.6, cy: 8, r: 1.55, fill: 'currentColor' });
      addEl('circle', { cx: 5.7, cy: 4.02, r: 1.55, fill: 'currentColor' });
      addEl('circle', { cx: 5.7, cy: 11.98, r: 1.55, fill: 'currentColor' });
    } else if (kind === 'linux') {
      // Minimalist Linux terminal prompt icon (>_)
      addEl('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2, stroke: 'currentColor', 'stroke-width': '1.35' });
      addEl('path', {
        d: 'M4.75 6.25 7 8l-2.25 1.75M8.25 10h3',
        stroke: 'currentColor', 'stroke-width': '1.35', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      });
    } else if (kind === 'macos') {
      // Crisp macOS Command symbol
      addEl('path', {
        d: 'M5.5 5.5v5a1.5 1.5 0 1 1-1.5-1.5h8a1.5 1.5 0 1 1-1.5 1.5v-5a1.5 1.5 0 1 1 1.5 1.5H4a1.5 1.5 0 1 1 1.5-1.5Z',
        stroke: 'currentColor', 'stroke-width': '1.3', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      });
    } else {
      addEl('path', {
        d: 'M2 3.75A1.25 1.25 0 0 1 3.25 2.5h9.5A1.25 1.25 0 0 1 14 3.75v6.5a1.25 1.25 0 0 1-1.25 1.25h-9.5A1.25 1.25 0 0 1 2 10.25v-6.5ZM5.5 13.5h5M8 11.5v2',
        stroke: 'currentColor', 'stroke-width': '1.35', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      });
    }
    return svg;
  }

  function formatMachineOsLabel(hosts) {
    return MACHINE_OS_LABELS[resolveMachineOsKind(hosts)] || '';
  }

  const api = {
    classifyHostLoad,
    formatCompactLoad,
    formatTelemetryDetail,
    formatRecoverySummary,
    pickAlternativeOnlineHost,
    renderTopbarLoadPill,
    renderComposerLoadNotice,
    syncHostLoadViews,
    appendSettingsTelemetry,
    resolveMachineOsKind,
    createMachineOsIconSvg,
    formatMachineOsLabel,
  };

  if (typeof window !== 'undefined') {
    window.HostLoadUi = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
