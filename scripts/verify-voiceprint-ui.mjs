import assert from 'node:assert/strict';

export function verifyVoiceprintScriptOrder(html) {
  const history = html.indexOf('<script src="/device-voiceprint-history.js" defer>');
  const panel = html.indexOf('<script src="/device-voiceprint-ui.js" defer>');
  assert.ok(history >= 0 && panel > history, 'Load device-voiceprint-history.js before device-voiceprint-ui.js.');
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
