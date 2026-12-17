(() => {
  'use strict';

  const defaults = {
    brand: { en: 'Manifest', zh: '妄想成真', subtitle: '画饼输入，现实输出' },
    roles: {
      chief: { en: 'Chief', zh: '赛博智囊' },
      lead: { en: 'Lead', zh: '赛博灯神' },
      builder: { en: 'Builder', zh: '赛博牛马' },
      reviewer: { en: 'Reviewer', zh: '审校员' },
    },
  };
  const roleKeys = Object.keys(defaults.roles);

  function resolve(value) {
    const fill = (source, fallback) => Object.fromEntries(Object.entries(fallback).map(([key, text]) => [
      key, typeof source?.[key] === 'string' && (source[key] || key === 'subtitle') ? source[key] : text,
    ]));
    return {
      brand: fill(value?.brand, defaults.brand),
      roles: Object.fromEntries(roleKeys.map(key => [key, fill(value?.roles?.[key], defaults.roles[key])])),
    };
  }

  function localized(labels, language) {
    return labels[language === 'en' ? 'en' : 'zh'];
  }

  function createEditor(root, { save, t }) {
    const form = root.querySelector('form');
    const fieldset = form.querySelector('fieldset');
    const preview = form.querySelector('.branding-preview');
    const status = form.querySelector('.branding-status');
    const reset = form.querySelector('[data-branding-reset]');
    const fields = [];
    let saved;

    function addField(container, group, key, caption, maxLength, role) {
      const label = document.createElement('label');
      const name = document.createElement('span');
      const input = document.createElement('input');
      input.type = 'text';
      input.name = [group, role, key].filter(Boolean).join('.');
      input.className = 'text-input';
      input.required = key !== 'subtitle';
      input.maxLength = maxLength;
      if (role) input.placeholder = defaults.roles[role][key];
      label.append(name, input);
      container.append(label);
      fields.push({ input, name, role, caption, read: config => (role ? config.roles[role] : config.brand)[key],
        write: (config, value) => {
          const target = role ? ((config.roles ||= {})[role] ||= {}) : (config.brand ||= {});
          target[key] = value;
        } });
    }

    const container = form.querySelector('.branding-fields');
    addField(container, 'brand', 'en', 'brandingNameEn', 48);
    addField(container, 'brand', 'zh', 'brandingNameZh', 48);
    addField(container, 'brand', 'subtitle', 'brandingSubtitle', 100);
    for (const role of roleKeys) {
      addField(container, 'roles', 'en', 'EN', 32, role);
      addField(container, 'roles', 'zh', '中文', 32, role);
    }

    function renderPreview() {
      const draft = {};
      for (const field of fields) field.write(draft, field.input.value.trim());
      const { brand, roles } = resolve(draft);
      preview.querySelector('strong').textContent = `${brand.en} · ${brand.zh}`;
      const subtitle = preview.querySelector('p');
      subtitle.textContent = brand.subtitle;
      subtitle.hidden = !brand.subtitle;
      preview.querySelector('ul').replaceChildren(...roleKeys.map(key => {
        const item = document.createElement('li');
        item.textContent = `${roles[key].en} · ${roles[key].zh}`;
        return item;
      }));
    }

    function open(config) {
      if (fieldset.disabled) return;
      saved = config;
      for (const field of fields) {
        field.name.textContent = field.role
          ? `${t(`brandingRole_${field.role}`)} · ${field.caption}` : t(field.caption);
        field.input.value = field.read(saved);
      }
      for (const node of root.querySelectorAll('[data-branding-copy]')) {
        node.textContent = t(node.dataset.brandingCopy);
      }
      status.textContent = '';
      renderPreview();
    }

    async function commit(update) {
      fieldset.disabled = true;
      status.textContent = t('brandingSaving');
      try {
        const config = await save(update);
        fieldset.disabled = false;
        open(config);
        status.textContent = t(update.reset ? 'brandingResetDone' : 'brandingSaved');
      } catch (error) {
        status.textContent = `${t('brandingSaveFailed')} ${error.message}`;
      } finally {
        fieldset.disabled = false;
      }
    }

    form.addEventListener('input', renderPreview);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (fieldset.disabled || !saved) return;
      const patch = {};
      for (const field of fields) {
        const value = field.input.value.trim();
        if (value !== field.read(saved)) field.write(patch, value);
      }
      if (Object.keys(patch).length) void commit(patch);
    });
    reset.addEventListener('click', () => { if (!fieldset.disabled) void commit({ reset: true }); });
    return { open };
  }

  function create({ api, i18n, getSession, isWorkOrderExecutionSession, onSave }) {
    const byId = id => document.getElementById(id);
    const settings = byId('branding-settings');
    const t = i18n.t;
    let config = resolve();

    function displayRole(key) {
      return localized(config.roles[key], i18n.getLanguage());
    }

    function setDisplayRole(node, key, suffix = '') {
      node.dataset.hubRole = key;
      node.dataset.hubRoleSuffix = suffix;
      node.textContent = `${displayRole(key)}${suffix}`;
    }

    function renderActiveRole(session) {
      const badge = byId('chat-role-badge');
      let role;
      if (session?.sessionRole === 'super_master_verifier') role = 'reviewer';
      else if (session?.sessionRole === 'super_master_lead_triage') role = 'lead';
      else if (isWorkOrderExecutionSession(session)) role = 'builder';
      else if (session?.isSuperMaster && (!session.sessionRole || session.sessionRole === 'super_master')) role = 'chief';
      const useChiefTitle = role === 'chief' && !session.titleCustom && (!session.title || session.title === 'Super Master');
      if (useChiefTitle) byId('chat-title').textContent = displayRole('chief');
      badge.classList.toggle('hidden', !role || useChiefTitle);
      if (role && !useChiefTitle) setDisplayRole(badge, role);
      else delete badge.dataset.hubRole;
    }

    function renderRoomStatus(prefix, lead) {
      const status = byId('host-status-text');
      status.textContent = prefix;
      if (lead) {
        const label = document.createElement('span');
        setDisplayRole(label, 'lead');
        status.append(' · ', label, `: ${lead}`);
      }
    }

    function renderMemberBadge(member) {
      if (!member) return;
      const { displayName, memberId, role } = member;
      const roleName = t(role === 'owner' ? 'owner' : role === 'kid' ? 'kid' : 'member');
      const name = displayName || memberId;
      byId('member-badge').textContent = name ? `${name} · ${roleName}` : roleName;
    }

    function render() {
      const name = localized(config.brand, i18n.getLanguage());
      const title = byId('brand-title');
      title.textContent = name;
      title.title = name;
      document.title = window.location.host ? `${name} · ${window.location.host}` : name;
      byId('login-brand-title').textContent = name;
      const subtitle = byId('login-brand-subtitle');
      subtitle.textContent = config.brand.subtitle;
      subtitle.hidden = !config.brand.subtitle;
      const chiefSettings = t('brandingChiefSettings', displayRole('chief'));
      byId('sm-policy-btn').title = chiefSettings;
      byId('sm-policy-btn').setAttribute('aria-label', chiefSettings);
      byId('sm-policy-modal-title').textContent = chiefSettings;
      for (const node of document.querySelectorAll('[data-hub-role]')) {
        setDisplayRole(node, node.dataset.hubRole, node.dataset.hubRoleSuffix);
      }
      renderActiveRole(getSession());
    }

    function apply(value) {
      config = resolve(value);
      render();
    }

    const editor = createEditor(settings, {
      t,
      async save(update) {
        const data = await api('/api/settings/branding', {
          method: 'PATCH', body: JSON.stringify(update), timeoutMs: 12000,
        });
        if (!data.branding) throw new Error('Missing branding in the settings response.');
        apply(data.branding);
        onSave();
        return config;
      },
    });
    return {
      apply, render, displayRole, setDisplayRole, renderActiveRole, renderRoomStatus, renderMemberBadge,
      openEditor(isOwner) {
        settings.classList.toggle('hidden', !isOwner);
        if (isOwner) editor.open(config);
      },
    };
  }

  window.HubBranding = { create };
})();
