(() => {
  'use strict';

  const FIELD_LABELS = {
    key: 'Key', region: 'Region', defaultVoice: '默认音色', defaultLanguage: '默认语言',
    appId: 'App ID', token: 'Token', cluster: 'Cluster', asrResourceId: 'ASR Resource ID',
    apiKey: 'API Key', baseUrl: 'Base URL', note: '备注',
  };
  const PLACEHOLDERS = {
    region: '如 eastasia', defaultVoice: '如 zh-CN-XiaoxiaoNeural', defaultLanguage: '如 zh-CN',
    appId: '输入 App ID', cluster: '如 volcano_tts', baseUrl: 'https://api.deepseek.com',
  };
  const BUILT_IN = {
    azure_speech: { label: 'Azure Speech (TTS / STT)', fields: ['key', 'region', 'defaultVoice', 'defaultLanguage'], secret: ['key'] },
    volcengine_speech: { label: '火山豆包语音 (TTS / ASR)', fields: ['appId', 'token', 'cluster', 'defaultVoice', 'asrResourceId'], secret: ['token'] },
    deepseek: { label: 'DeepSeek API', fields: ['apiKey', 'baseUrl'], secret: ['apiKey'] },
  };

  const feedbackByKey = new Map();
  let lastKeys = [];
  let lastHosts = [];
  let inFlight = null;

  function normalizeHosts(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set(), out = [];
    for (const h of raw) {
      const hostId = String(h?.hostId || h?.id || '').trim();
      if (!hostId || seen.has(hostId)) continue;
      seen.add(hostId);
      const label = String(h?.displayName || h?.alias || '').trim();
      out.push({ hostId, label: label && label !== hostId ? `${label} (${hostId})` : hostId, online: Boolean(h?.online) });
    }
    return out;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const getPanel = () => document.getElementById('capability-vault-panel');
  const getNavLinks = () => [...document.querySelectorAll('a[href="#capability-vault-panel"]')];

  function setVisible(visible) {
    const panel = getPanel();
    if (panel) panel.classList.toggle('hidden', !visible);
    for (const link of getNavLinks()) link.classList.toggle('hidden', !visible);
  }

  function resolveFieldSpecs(item) {
    const tpl = BUILT_IN[item.keyId];
    const secretSet = new Set(Array.isArray(item.secretFields) ? item.secretFields : (tpl?.secret || []));
    const names = [];
    const seen = new Set();
    const sources = [
      ...(tpl?.fields || []),
      ...Object.keys(item.fields || {}),
      ...Object.keys(item.maskedFields || {}),
      ...secretSet,
    ];
    for (const name of sources) {
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    if (names.length === 0) { names.push('apiKey'); secretSet.add('apiKey'); }
    return names.map((name) => ({
      name,
      label: FIELD_LABELS[name] || name,
      secret: secretSet.has(name),
      placeholder: PLACEHOLDERS[name] || '',
    }));
  }

  function getFieldVal(item, name, secret) {
    if (secret && item.maskedFields && typeof item.maskedFields[name] === 'string') return item.maskedFields[name];
    if (item.fields && typeof item.fields[name] === 'string') return item.fields[name];
    return '';
  }

  async function mutateKey(keyId, method, payload, feedbackEl, buttons, okText) {
    for (const b of buttons) b.disabled = true;
    feedbackEl.className = 'cv-feedback';
    feedbackEl.textContent = method === 'DELETE' ? '正在清除…' : '正在加密保存…';
    try {
      const opts = { method, credentials: 'same-origin' };
      if (payload !== undefined) {
        opts.headers = { 'Content-Type': 'application/json' };
        opts.body = JSON.stringify(payload);
      }
      const res = await fetch(`/api/capabilities/keys/${encodeURIComponent(keyId)}`, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data.error || data.message || `操作失败（HTTP ${res.status}）`;
        feedbackByKey.set(keyId, { text: msg, kind: 'error' });
        feedbackEl.className = 'cv-feedback is-error';
        feedbackEl.textContent = msg;
        return;
      }
      feedbackByKey.set(keyId, { text: okText, kind: 'ok' });
      await refresh();
    } catch (err) {
      const msg = err?.message || '网络错误，请稍后重试';
      feedbackByKey.set(keyId, { text: msg, kind: 'error' });
      feedbackEl.className = 'cv-feedback is-error';
      feedbackEl.textContent = msg;
    } finally {
      for (const b of buttons) b.disabled = false;
    }
  }

  function buildCard(item) {
    const keyId = String(item.keyId || '').trim();
    const configured = Boolean(item.configured);
    const specs = resolveFieldSpecs(item);
    const card = el('article', 'cv-card');
    card.dataset.keyId = keyId;

    const head = el('div', 'cv-card-head');
    head.append(
      el('h5', 'cv-card-title', item.label || BUILT_IN[keyId]?.label || keyId),
      el('span', `cv-badge${configured ? ' is-configured' : ''}`, configured ? '已配置' : '未配置'),
    );
    card.append(head);

    if (configured) {
      const hints = specs
        .filter((s) => s.secret)
        .map((s) => { const v = getFieldVal(item, s.name, true); return v ? `${s.label}: ${v}` : ''; })
        .filter(Boolean);
      if (hints.length > 0) card.append(el('p', 'cv-masked-hint', hints.join(' · ')));
    }

    const form = el('form', 'cv-form');
    const fieldInputs = [];
    for (const spec of specs) {
      const fieldWrap = el('label', 'cv-field');
      fieldWrap.append(el('span', 'cv-label', spec.label));
      const input = el('input', 'cv-input');
      input.dataset.fieldName = spec.name;
      input.autocomplete = 'off';
      if (spec.secret) {
        input.type = 'password';
        const masked = configured ? getFieldVal(item, spec.name, true) : '';
        input.placeholder = masked ? `已保存：${masked}（留空保留原值）` : '输入密钥';
      } else {
        input.type = 'text';
        input.value = getFieldVal(item, spec.name, false);
        if (spec.placeholder) input.placeholder = spec.placeholder;
      }
      fieldInputs.push({ spec, input, initial: input.value });
      fieldWrap.append(input);
      form.append(fieldWrap);
    }

    const allowLabel = el('label', 'cv-checkbox-label');
    const allowCheckbox = el('input', 'cv-checkbox');
    allowCheckbox.type = 'checkbox';
    allowCheckbox.checked = Boolean(item.allowWorkerFetch);
    allowCheckbox.dataset.cvAllowWorker = 'true';
    allowLabel.append(allowCheckbox, el('span', '', '允许宿主机 Worker 按需拉取'));
    form.append(allowLabel);

    const savedSet = new Set(Array.isArray(item.allowedHosts) ? item.allowedHosts.map((s) => String(s || '').trim()).filter(Boolean) : []);
    const hostOptions = lastHosts.slice();
    for (const savedId of savedSet) {
      if (!hostOptions.some((h) => h.hostId === savedId)) {
        hostOptions.push({ hostId: savedId, label: savedId, online: false });
      }
    }

    const hostsPicker = el('div', `cv-hosts-picker${allowCheckbox.checked ? '' : ' hidden'}`);
    hostsPicker.dataset.cvAllowedHosts = 'true';
    hostsPicker.append(el('span', 'cv-label', '允许拉取的宿主机（多选，留空表示不限制）'));
    const hostCheckboxes = [];
    if (hostOptions.length === 0) {
      hostsPicker.append(el('p', 'cv-hosts-empty', '暂无已注册宿主机'));
    } else {
      const grid = el('div', 'cv-hosts-grid');
      for (const host of hostOptions) {
        const opt = el('label', `cv-host-option${host.online ? ' is-online' : ''}`);
        const cb = el('input', 'cv-checkbox');
        cb.type = 'checkbox';
        cb.value = host.hostId;
        cb.dataset.cvHostId = host.hostId;
        cb.checked = savedSet.has(host.hostId);
        hostCheckboxes.push(cb);
        const dot = el('span', 'cv-host-dot');
        dot.setAttribute('aria-hidden', 'true');
        opt.append(cb, dot, el('span', 'cv-host-name', host.label));
        grid.append(opt);
      }
      hostsPicker.append(grid);
    }
    allowCheckbox.addEventListener('change', () => {
      hostsPicker.classList.toggle('hidden', !allowCheckbox.checked);
    });
    form.append(hostsPicker);

    const actions = el('div', 'cv-actions');
    const saveBtn = el('button', 'cv-btn cv-btn-primary', '保存');
    saveBtn.type = 'submit';
    const buttons = [saveBtn];
    actions.append(saveBtn);
    if (configured) {
      const clearBtn = el('button', 'cv-btn cv-btn-danger', '清除');
      clearBtn.type = 'button';
      buttons.push(clearBtn);
      actions.append(clearBtn);
      clearBtn.addEventListener('click', () => mutateKey(keyId, 'DELETE', undefined, feedbackEl, buttons, '已清除密钥配置'));
    }
    form.append(actions);

    const prev = feedbackByKey.get(keyId);
    const feedbackEl = el('p', `cv-feedback${prev ? ` is-${prev.kind}` : ''}`, prev ? prev.text : '');
    feedbackEl.setAttribute('role', 'status');
    form.append(feedbackEl);

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const fields = {};
      for (const { spec, input, initial } of fieldInputs) {
        const val = input.value.trim();
        if (spec.secret ? Boolean(val) : Boolean(val || initial)) fields[spec.name] = val;
      }
      const allowedHosts = hostCheckboxes.filter((cb) => cb.checked).map((cb) => cb.value);
      mutateKey(
        keyId,
        'PUT',
        { fields, allowWorkerFetch: allowCheckbox.checked, allowedHosts },
        feedbackEl,
        buttons,
        '已加密保存并即时生效',
      );
    });

    card.append(form);
    return card;
  }

  function render(keys = lastKeys) {
    const panel = getPanel();
    if (!panel) return;
    lastKeys = Array.isArray(keys) ? keys : [];
    const head = el('div', 'cv-head');
    head.append(
      el('h4', 'cv-title', '云能力密钥（加密存储 · 只写不读）'),
      el('p', 'cv-desc', '密钥在 Hub 端加密落盘，用于 Hub Speech 热读取与可选的宿主机 Worker 按需拉取，浏览器端绝不回显明文。'),
    );
    const list = el('div', 'cv-list');
    for (const item of lastKeys) {
      if (item && item.keyId) list.append(buildCard(item));
    }
    panel.replaceChildren(head, list);
  }

  async function refresh() {
    if (window.uxFixture?.state?.member && window.uxFixture.state.member.role !== 'owner') {
      setVisible(false);
      return null;
    }
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const [res, hostsRes] = await Promise.all([
          fetch('/api/capabilities/keys', { credentials: 'same-origin' }),
          fetch('/api/hosts', { credentials: 'same-origin' }).catch(() => null),
        ]);
        if (res.status === 401 || res.status === 403 || !res.ok) {
          if (res.status === 401 || res.status === 403) setVisible(false);
          return null;
        }
        const data = await res.json().catch(() => null);
        if (!data || !Array.isArray(data.keys)) { setVisible(false); return null; }
        if (hostsRes && hostsRes.ok) {
          const hostsData = await hostsRes.json().catch(() => null);
          const remoteHosts = normalizeHosts(Array.isArray(hostsData) ? hostsData : hostsData?.hosts);
          if (remoteHosts.length > 0) lastHosts = remoteHosts;
        }
        if (lastHosts.length === 0 && Array.isArray(window.uxFixture?.state?.hosts)) {
          lastHosts = normalizeHosts(window.uxFixture.state.hosts);
        }
        setVisible(true);
        render(data.keys);
        return data.keys;
      } catch {
        return null;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function bindObservers() {
    for (const id of ['admin-modal', 'settings-modal']) {
      const modal = document.getElementById(id);
      if (!modal) continue;
      new MutationObserver(() => { if (!modal.classList.contains('hidden')) refresh(); })
        .observe(modal, { attributes: true, attributeFilter: ['class'] });
    }
    for (const id of ['devices-btn', 'settings-btn', 'tab-btn-auth']) {
      document.getElementById(id)?.addEventListener('click', () => setTimeout(() => refresh(), 0));
    }
    for (const link of getNavLinks()) {
      link.addEventListener('click', (event) => {
        event.preventDefault();
        const panel = getPanel();
        if (panel && !panel.classList.contains('hidden')) {
          panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
          panel.focus();
        }
      });
    }
  }

  window.CapabilityVaultUi = { refresh, render };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindObservers, { once: true });
  else bindObservers();
})();
