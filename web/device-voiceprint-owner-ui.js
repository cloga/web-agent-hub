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
    const automatic = audit.authMode === 'voiceprint_owner_auto';
    heading.textContent = automatic ? 'Chief · Owner 声纹只读直转' : 'Chief · 转人工审批';
    card.appendChild(heading);
    const line = (text) => {
      const item = document.createElement('span');
      item.textContent = text;
      card.appendChild(item);
    };
    const score = (value) => Number.isFinite(value) ? value.toFixed(2) : '—';
    if (automatic) line(`${audit.profileName || audit.profileId} · score ${score(audit.score)} · margin ${score(audit.margin)}`);
    else line(reasons[audit.fallbackReason] || '需要人工确认');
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
    const enabled = vp.voiceprintAutoReadonlyHandoff === true;
    const command = (payload, message) => run(payload, message, vp.deviceId);

    function appendSettings(body) {
      if (!canManage) return;
      const row = el('div', 'dvp-control-row');
      const label = 'Owner 声纹通过后，只读诊断免审直转 Chief';
      const toggle = el('button', `dvp-seg-btn${enabled ? ' is-active' : ''}`, enabled ? '已开启' : '已关闭');
      toggle.type = 'button';
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-label', label);
      toggle.setAttribute('aria-checked', String(enabled));
      toggle.disabled = isBusy || (!enabled && !vp.ownerProfileId);
      toggle.addEventListener('click', () => {
        void command({ action: 'set_auto_handoff', enabled: !enabled }, '已提交只读直转设置');
      });
      row.append(el('span', 'dvp-profile-name', label), toggle);
      body.append(row, el('div', 'dvp-inline-hint',
        '默认关闭，需先绑定 Owner。仅限日志、主机服务、设备语音、工单与 PR 状态、代码与配置只读分析。多人混杂、低置信、隐私查询或写操作须在「待你拍板」批准。'));
      if (vp.ownerSyncPending) body.appendChild(el('div', 'dvp-inline-hint', '设置尚未与网关同步，暂不生效。'));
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
