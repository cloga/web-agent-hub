import assert from 'node:assert/strict';

export function verifyVoiceprintScriptOrder(html) {
  const history = html.indexOf('<script src="/device-voiceprint-history.js" defer>');
  const owner = html.indexOf('<script src="/device-voiceprint-owner-ui.js" defer>');
  const panel = html.indexOf('<script src="/device-voiceprint-ui.js" defer>');
  assert.ok(history >= 0 && owner >= 0 && panel > history && panel > owner, 'Load history and owner controls before the voiceprint panel.');
}

const auto = {
  authMode: 'voiceprint_owner_auto', auditId: 'vch_test', deviceId: 'voice-relay', profileId: 'p1', profileName: 'Alex',
  score: 0.81, margin: 0.13, readonlyCategory: 'log_inspection', summary: '查日志 <img src=x>',
  verifiedAt: '2027-01-01T03:30:00Z', sourceSessionId: 'chat', sourceTurnId: 't_voice', handoffTurnId: 't_chief',
};
const fallback = { deviceId: 'voice-relay', auditId: 'chh_test', fallbackReason: 'auto_handoff_disabled',
  sourceSessionId: 'chat', sourceTurnId: 't_second', summary: '查主机状态', readonlyCategory: 'host_service_diagnostics' };

export async function verifyOwnerVoiceprintControls(page, section) {
  const commands = [];
  let owner = true, bound = false, enabled = false, devEnabled = false;
  const devices = (route) => route.fulfill({ json: { canManageVoiceprintOwner: owner, devices: [{
    deviceId: 'dell-7400', kind: 'stackchan', displayName: 'Desk', online: true,
    diagnostics: { voiceprints: {
      deviceId: 'voice-relay', profiles: [{ id: 'p1', name: 'Alex', isOwnerBound: bound }, { id: 'p2', name: 'Other' }],
      ownerProfileId: bound ? 'p1' : '', voiceprintAutoReadonlyHandoff: enabled, voiceprintAutoDevIntakeHandoff: devEnabled,
    } },
  }] } });
  const post = (route) => {
    const { action, payload } = route.request().postDataJSON();
    commands.push({ action, payload });
    if (payload.action === 'set_auto_handoff') enabled = payload.enabled;
    else if (payload.action === 'set_auto_dev_intake') devEnabled = payload.enabled;
    else bound = payload.action === 'bind_owner';
    return route.fulfill({ status: 202, json: { ok: true } });
  };
  await page.route('**/api/devices', devices);
  const dev = { deviceId: 'voice-relay', auditId: 'vch_dev', authMode: 'voiceprint_owner_low_risk_auto',
    decisionExplanation: '已通过 Owner 声纹验证，低风险免审，仍走 PR 和独立审校' };
  const sessions = (route) => route.fulfill({ json: { sessions: [
    { sessionId: 'chat', chiefHandoffs: [auto, fallback, dev, { ...auto, deviceId: 'other', auditId: 'other' }].map((voiceprintAudit) => ({ voiceprintAudit })) },
    { sessionId: 'chief', isSuperMaster: true, chiefHandoffs: [{ voiceprintAudit: auto }] },
  ] } });
  await page.route('**/api/sessions', sessions);
  await page.route('**/api/devices/voice-relay/command', post);
  const refresh = () => page.evaluate(() => window.DeviceControlUi.refresh());
  try {
    await refresh();
    const toggle = section.getByRole('switch', { name: /只读诊断/ });
    const devToggle = section.getByRole('switch', { name: /低风险非隐私请求/ });
    assert.equal(await devToggle.count(), 1);
    assert.ok(await devToggle.isDisabled());
    assert.equal(await devToggle.getAttribute('aria-checked'), 'false');
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    const [box1, box2] = await Promise.all([toggle.boundingBox(), devToggle.boundingBox()]);
    assert.ok(box1 && box2, 'Both voiceprint switches should have layout boxes');
    assert.ok(box1.width <= 52 && box2.width <= 52, `Switches must stay compact, got ${box1.width} / ${box2.width}`);
    assert.ok(Math.abs(box1.x - box2.x) <= 2, `Switches must align on the right edge, got x=${box1.x} vs ${box2.x}`);
    assert.ok(box1.height >= 30 && box2.height >= 30, `Switches must keep >=30px touch target, got ${box1.height} / ${box2.height}`);
    await section.locator('[data-vp-bind-owner="p1"]').click();
    await section.locator('[data-vp-owner-badge]').waitFor();
    await toggle.click();
    await section.locator('[role="switch"][aria-checked="true"]').waitFor();
    const audits = section.locator('[data-voiceprint-audit]');
    assert.equal(await audits.count(), 3);
    assert.match(await section.locator('[data-voiceprint-audit="vch_dev"]').innerText(), /低风险自动直转.*免审.*独立审校/s);
    assert.match(await section.innerText(), /调研.*需求.*隔离开发.*PR.*默认关闭.*L3.*自修改/s);
    assert.match(await audits.allTextContents().then((items) => items.join(' ')), /自动直转已关闭/);
    assert.match(await section.locator('[data-voiceprint-audit="vch_test"]').innerText(), /Alex.*0\.81.*0\.13/s);
    assert.ok(await section.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await toggle.click();
    await section.locator('[role="switch"][aria-checked="true"]').waitFor({ state: 'detached' });
    await devToggle.click();
    await section.locator('[role="switch"][aria-checked="true"]').waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await devToggle.getAttribute('aria-checked'), 'true');
    assert.ok(await section.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await devToggle.click();
    await section.locator('[role="switch"][aria-checked="true"]').waitFor({ state: 'detached' });
    await section.locator('[data-vp-unbind-owner]').click();
    await section.locator('[data-vp-bind-owner="p1"]').waitFor();
    assert.deepEqual(commands, [
      { action: 'bind_owner', id: 'p1' }, { action: 'set_auto_handoff', enabled: true },
      { action: 'set_auto_handoff', enabled: false }, { action: 'set_auto_dev_intake', enabled: true },
      { action: 'set_auto_dev_intake', enabled: false }, { action: 'unbind_owner' },
    ].map((payload) => ({ action: 'manage_voiceprints', payload })));
    owner = false;
    bound = true;
    await refresh();
    assert.equal(await section.locator('[data-vp-owner-badge]').count(), 1);
    assert.equal(await section.locator('[data-vp-bind-owner],[data-vp-unbind-owner],[role="switch"]').count(), 0);
    assert.equal(await audits.count(), 0);
  } finally {
    await page.unroute('**/api/sessions', sessions);
    await page.unroute('**/api/devices', devices);
    await page.unroute('**/api/devices/voice-relay/command', post);
    await refresh();
  }
}

export async function verifyVoiceprintUi(evaluate, viewport) {
  if (viewport > 390 && viewport < 1000) return;
  await evaluate(`(() => {
    const { state, renderMessages } = window.layoutFixture;
    const prior = { member: state.member, sessions: state.sessions, activeSessionId: state.activeSessionId, messages: state.messages };
    const voiceprintAudit = ${JSON.stringify(auto)};
    try {
      state.member = { ...state.member, role: 'owner' };
      for (const chief of [false, true]) {
        const sessionId = chief ? 'chief' : 'chat';
        const turnId = chief ? 't_chief' : 't_voice';
        state.sessions = [{ sessionId, hostId: 'host-0', isSuperMaster: chief, chiefHandoffs: [{ voiceprintAudit }] }];
        state.activeSessionId = sessionId;
        state.messages = [{ role: 'user', turnId, messageId: 'm_' + turnId, content: '查日志' }];
        renderMessages();
        const card = document.querySelector('.msg-row [data-voiceprint-audit="vch_test"]');
        if (!card || !/Alex.*0\\.81.*0\\.13/s.test(card.textContent) || !card.textContent.includes('日志排查')
          || !card.textContent.includes('查日志 <img src=x>') || !card.textContent.includes('2027')
          || card.querySelector('img') || card.scrollWidth > card.clientWidth + 1) throw new Error('Invalid voice audit: ' + sessionId);
      }
    } finally { Object.assign(state, prior); renderMessages(); }
  })()`);
  await evaluate(`(() => {
    const names = ['<img src=x>' + 'LongName'.repeat(6), 'Second Voice'];
    const multi = {
      at: '2026-12-29T08:05:00Z', multiSpeaker: true, matched: true, minScore: 0.48,
      speakers: names.map((name, i) => ({ name, score: 0.64 - i * 0.05 })),
      segments: names.map((speakerName, i) => ({ speakerName, startMs: 2000 * i, endMs: 2000 * i + 1500, score: 0.64 - i * 0.05, matched: true })),
    };
    const fixture = document.createElement('div');
    fixture.className = 'device-view';
    Object.assign(fixture.style, { position: 'fixed', inset: '0 12px auto', maxWidth: '480px' });
    const panel = window.DeviceVoiceprintUi.renderVoiceprintSection({
      diagnostics: { lastDiagnostics: { recentSpeakers: [multi, { ...multi, multiSpeaker: false, reason: 'ambiguous_speaker' }] } },
      defaultOpen: true,
    });
    fixture.appendChild(panel);
    document.body.appendChild(fixture);
    try {
      const rows = [...panel.querySelectorAll('[data-vp-recent-speaker]')];
      if (rows.length !== 2 || !rows[0].textContent.includes('Second Voice (0.59)') || !rows[1].textContent.includes('声纹低置信') || panel.querySelector('img')) {
        throw new Error('Voiceprint history must render multi-speaker and ambiguous turns as text.');
      }
      for (const row of rows) {
        if (!row.offsetHeight || row.scrollWidth > row.clientWidth + 1) throw new Error('Voiceprint history overflows the viewport.');
      }
    } finally { fixture.remove(); }
  })()`);
}
