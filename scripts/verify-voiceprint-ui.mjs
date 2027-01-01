import assert from 'node:assert/strict';

export function verifyVoiceprintScriptOrder(html) {
  const history = html.indexOf('<script src="/device-voiceprint-history.js" defer>');
  const owner = html.indexOf('<script src="/device-voiceprint-owner-ui.js" defer>');
  const panel = html.indexOf('<script src="/device-voiceprint-ui.js" defer>');
  assert.ok(history >= 0 && owner >= 0 && panel > history && panel > owner, 'Load history and owner controls before the voiceprint panel.');
}

export async function verifyOwnerVoiceprintControls(page, section) {
  const commands = [];
  let owner = true, bound = false, enabled = false;
  const devices = (route) => route.fulfill({ json: { canManageVoiceprintOwner: owner, devices: [{
    deviceId: 'dell-7400', kind: 'stackchan', displayName: 'Desk', online: true,
    diagnostics: { voiceprints: {
      deviceId: 'voice-relay', profiles: [{ id: 'p1', name: 'Alex', isOwnerBound: bound }, { id: 'p2', name: 'Other' }],
      ownerProfileId: bound ? 'p1' : '', voiceprintAutoReadonlyHandoff: enabled,
    } },
  }] } });
  const post = (route) => {
    const { action, payload } = route.request().postDataJSON();
    commands.push({ action, payload });
    if (payload.action === 'set_auto_handoff') enabled = payload.enabled;
    else bound = payload.action === 'bind_owner';
    return route.fulfill({ status: 202, json: { ok: true } });
  };
  await page.route('**/api/devices', devices);
  await page.route('**/api/devices/voice-relay/command', post);
  const refresh = () => page.evaluate(() => window.DeviceControlUi.refresh());
  try {
    await refresh();
    const toggle = section.getByRole('switch');
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    await section.locator('[data-vp-bind-owner="p1"]').click();
    await section.locator('[data-vp-owner-badge]').waitFor();
    await toggle.click();
    await section.locator('[role="switch"][aria-checked="true"]').waitFor();
    assert.ok(await section.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await toggle.click();
    await section.locator('[role="switch"][aria-checked="false"]').waitFor();
    await section.locator('[data-vp-unbind-owner]').click();
    await section.locator('[data-vp-bind-owner="p1"]').waitFor();
    assert.deepEqual(commands, [
      { action: 'bind_owner', id: 'p1' }, { action: 'set_auto_handoff', enabled: true },
      { action: 'set_auto_handoff', enabled: false }, { action: 'unbind_owner' },
    ].map((payload) => ({ action: 'manage_voiceprints', payload })));
    owner = false;
    bound = true;
    await refresh();
    assert.equal(await section.locator('[data-vp-owner-badge]').count(), 1);
    assert.equal(await section.locator('[data-vp-bind-owner],[data-vp-unbind-owner],[role="switch"]').count(), 0);
  } finally {
    await page.unroute('**/api/devices', devices);
    await page.unroute('**/api/devices/voice-relay/command', post);
    await refresh();
  }
}

export async function verifyVoiceprintUi(evaluate, viewport) {
  if (viewport > 390 && viewport < 1000) return;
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
