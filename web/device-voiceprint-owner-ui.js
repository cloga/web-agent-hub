(() => {
  'use strict';

  window.createDeviceVoiceprintOwnerUi = ({ el, vp, canManage, isBusy, run }) => {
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
        '默认关闭，需先绑定 Owner。仅限 5 类只读诊断；多人混杂、低置信或写操作仍会回到「待你拍板」。当前仅保存偏好，尚未启用自动直转。'));
      if (vp.ownerSyncPending) body.appendChild(el('div', 'dvp-inline-hint', '设置尚未与网关同步，暂不生效。'));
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
