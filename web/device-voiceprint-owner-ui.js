(() => {
  'use strict';

  const categories = {
    log_inspection: '日志排查', host_service_diagnostics: '宿主机与服务诊断',
    device_asr_diagnostics: '设备与语音诊断', work_order_pr_status: '工单与 PR 状态',
    code_config_readonly: '代码与配置只读分析',
  };
  const reasons = {
    auto_handoff_disabled: '自动直转已关闭', owner_not_bound: 'Owner 绑定缺失或已变更',
    voiceprint_unverified: '本轮声纹未通过或已过期', voiceprint_replayed: '本轮证明已使用',
    category_not_allowlisted: '未提供白名单分类', write_intent: '可能涉及写操作',
    privacy_sensitive: '涉及隐私', action_requires_approval: '写操作须人工批准',
    device_registry_unavailable: '无法确认设备绑定', invalid_voice_request: '请求格式或长度不符',
  };

  function renderAudit(audit) {
    const card = document.createElement('div');
    card.className = 'voice-handoff-audit';
    card.dataset.voiceprintAudit = audit.auditId;
    const heading = document.createElement('strong');
    const automatic = ['voiceprint_owner_auto', 'voiceprint_owner_low_risk_auto', 'voiceprint_owner_dev_intake_auto'].includes(audit.authMode);
    heading.textContent = audit.authMode === 'voiceprint_owner_low_risk_auto' ? 'Chief · Owner 声纹低风险自动直转'
      : audit.authMode === 'voiceprint_owner_dev_intake_auto' ? 'Chief · 纯研发需求直转'
        : automatic ? 'Chief · Owner 声纹只读直转' : 'Chief · 转人工审批';
    card.appendChild(heading);
    const line = (text) => {
      const item = document.createElement('span');
      item.textContent = text;
      card.appendChild(item);
    };
    const score = (value) => Number.isFinite(value) ? value.toFixed(2) : '—';
    if (audit.decisionExplanation) line(audit.decisionExplanation);
    else if (!automatic) line(reasons[audit.fallbackReason] || '需要人工确认');
    if (automatic && Number.isFinite(audit.score)) {
      line(`${audit.profileName || audit.profileId || 'Owner'} · score ${score(audit.score)} · margin ${score(audit.margin)}`);
    }
    line([categories[audit.readonlyCategory], audit.summary].filter(Boolean).join(' · '));
    const time = Date.parse(audit.verifiedAt || audit.createdAt);
    if (Number.isFinite(time)) line(new Date(time).toLocaleString());
    const details = document.createElement('details');
    const label = document.createElement('summary');
    label.textContent = '审计编号';
    details.append(label, document.createTextNode(audit.auditId));
    card.appendChild(details);
    return card;
  }

  function audits(session) {
    return (session?.chiefHandoffs || []).filter((entry) => entry.voiceprintAudit)
      .map(({ createdAt, voiceprintAudit }) => ({ ...voiceprintAudit, createdAt }));
  }

  function forDevice(sessions, deviceId) {
    if (!deviceId) return [];
    const unique = new Map();
    for (const session of sessions || []) {
      for (const audit of audits(session)) {
        if (audit.deviceId === deviceId) unique.set(audit.auditId, audit);
      }
    }
    return [...unique.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 5);
  }

  function appendForTurn(row, session, turnId) {
    if (!turnId || !session?.chiefHandoffs?.length) return;
    const matches = audits(session).filter((a) => session.isSuperMaster ? a.handoffTurnId === turnId
      : a.sourceSessionId === session.sessionId && a.sourceTurnId === turnId);
    for (const audit of matches) row.appendChild(renderAudit(audit));
    return matches.length ? matches : undefined;
  }

  window.HubVoiceprintAudit = { forDevice, appendForTurn };

  window.createDeviceVoiceprintOwnerUi = ({ el, vp, canManage, isBusy, run, handoffAudits = [] }) => {
    const command = (payload, message) => run(payload, message, vp.deviceId);

    function appendToggle(body, enabled, action, label, hint) {
      const card = el('div', 'dvp-toggle-card');
      const row = el('div', 'dvp-toggle-row');
      const toggle = el('button', `dvp-switch${enabled ? ' is-active' : ''}`);
      toggle.type = 'button';
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-label', label);
      toggle.setAttribute('aria-checked', String(enabled));
      toggle.disabled = isBusy || (!enabled && !vp.ownerProfileId);
      const track = el('span', 'dvp-switch-track');
      track.setAttribute('aria-hidden', 'true');
      track.appendChild(el('span', 'dvp-switch-thumb'));
      toggle.appendChild(track);
      toggle.addEventListener('click', () => {
        void command({ action, enabled: !enabled }, '已提交声纹直转设置');
      });
      row.append(el('span', 'dvp-toggle-label', label), toggle);
      card.append(row, el('div', 'dvp-inline-hint', hint));
      body.appendChild(card);
    }

    function appendSettings(body) {
      if (!canManage) return;
      appendToggle(body, vp.voiceprintAutoReadonlyHandoff === true, 'set_auto_handoff',
        'Owner 声纹通过后，只读诊断免审直转 Chief',
        '默认关闭，需先绑定 Owner。仅限日志、主机服务、设备语音、工单与 PR 状态、代码与配置只读分析。多人混音、低置信或隐私查询须在「待你拍板」批准。');
      appendToggle(body, vp.voiceprintAutoDevIntakeHandoff === true, 'set_auto_dev_intake',
        'Owner 声纹通过后，低风险非隐私请求免拍板直转 Chief',
        '适用于调研、需求整理、隔离开发提 PR。默认关闭，开发仍须通过 CI 和独立审校。L3、运维、破坏性操作、外联、隐私、财务和自修改仍须在网页「待你拍板」确认。');
      if (vp.ownerSyncPending) body.appendChild(el('div', 'dvp-inline-hint', 'Owner 绑定或只读开关尚未与网关同步，绑定不一致时不能直转。'));
      if (handoffAudits.length) {
        body.appendChild(el('strong', 'dvp-control-label', '最近的 Chief 转交'));
        for (const audit of handoffAudits) body.appendChild(renderAudit(audit));
      }
    }

    function appendProfile(info, actions, profile) {
      const bound = profile.isOwnerBound && profile.id === vp.ownerProfileId;
      if (bound) {
        const badge = el('span', 'dt-chip is-good', 'Owner');
        badge.dataset.vpOwnerBadge = profile.id;
        info.appendChild(badge);
      }
      if (!canManage || !profile.id) return;
      const label = bound ? '解绑 Owner' : '绑定 Owner';
      const button = el('button', 'dvp-act-btn', label);
      button.type = 'button';
      button.disabled = isBusy;
      button.setAttribute('aria-label', `${label}：${profile.name}`);
      button.dataset[bound ? 'vpUnbindOwner' : 'vpBindOwner'] = profile.id;
      button.addEventListener('click', () => {
        void command(bound ? { action: 'unbind_owner' } : { action: 'bind_owner', id: profile.id }, `已提交${label}请求`);
      });
      actions.appendChild(button);
    }

    return { appendSettings, appendProfile };
  };
})();
