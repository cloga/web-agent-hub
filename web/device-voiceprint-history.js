(() => {
  'use strict';

  const MAX_ITEMS = 8;
  const REASONS = new Map([
    ['matched', '已匹配'], ['sticky_followup', '短句接续'], ['below_threshold', '低于阈值'],
    ['low_rms', '有效音量不足'], ['multi_speaker', '多人命中'], ['mixed_speakers', '声音混杂'],
    ['ambiguous_speaker', '候选过于接近'], ['partial_coverage', '仅识别部分音频'],
  ]);
  const UNCERTAIN = new Map([
    ['mixed_speakers', '声纹混杂'], ['ambiguous_speaker', '声纹低置信'], ['partial_coverage', '声纹覆盖不全'],
  ]);

  window.createDeviceVoiceprintHistoryUi = ({ el, formatScore, formatTimeHms }) => {
    const entries = (items) => Array.isArray(items) ? items.slice(0, MAX_ITEMS).filter((item) => item && typeof item === 'object') : [];
    const withScore = (label, score) => Number.isFinite(score) ? `${label} (${formatScore(score)})` : label;
    const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

    function describeSegments(turn) {
      return entries(turn.segments)
        .filter((s) => Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs > s.startMs)
        .map((s) => `${seconds(s.startMs)}–${seconds(s.endMs)} ${withScore(s.matched && s.speakerName ? s.speakerName : '未识别', s.score)}`);
    }

    function describeThreshold(turn) {
      const base = turn.minScore ?? turn.threshold;
      const effective = turn.effectiveMinScore;
      if (Number.isFinite(effective) && effective !== base) {
        return Number.isFinite(base) ? `阈值 ${formatScore(effective)}（设定 ${formatScore(base)}）` : `阈值 ${formatScore(effective)}`;
      }
      return Number.isFinite(base) ? `阈值 ${formatScore(base)}` : '';
    }

    function renderSpeakerPill(turn) {
      if (!turn || typeof turn !== 'object') return null;
      const names = entries(turn.speakers).filter((s) => s.name).map((s) => withScore(s.name, s.score));
      const multi = turn.multiSpeaker === true || turn.reason === 'multi_speaker';
      const uncertain = UNCERTAIN.get(turn.reason);
      const name = String(turn.speakerName || turn.name || '').trim();
      const blocked = Boolean(turn.dropped || turn.shouldDrop || turn.filtered);
      const matched = Boolean(turn.matched && name);
      if (!multi && !uncertain && !name && !Number.isFinite(turn.score) && !blocked && !REASONS.has(turn.reason)) return null;

      let label;
      if (uncertain) label = withScore(uncertain, turn.score);
      else if (multi) label = names.length > 0 ? `多人声纹: ${names.join(' · ')}` : '多人声纹';
      else {
        label = matched ? `声纹: ${name}` : '陌生人';
        if (Number.isFinite(turn.score)) label += ` · ${formatScore(turn.score)}`;
      }
      if (blocked) label += ' (已拦截)';
      const mod = blocked ? 'is-blocked' : !uncertain && (multi || matched) ? 'is-matched' : 'is-stranger';
      const pill = el('span', `device-pill dvp-speaker-pill ${mod}`, label);
      pill.dataset.speakerPill = '1';
      pill.title = [label, describeThreshold(turn), REASONS.get(turn.reason), ...describeSegments(turn)].filter(Boolean).join(' · ');
      return pill;
    }

    function renderRecentSpeakers(history) {
      const turns = entries(history);
      const section = el('div', 'dt-section');
      const title = el('div', 'dt-section-head');
      title.append(el('span', 'dt-section-title', '最近声纹识别记录'), el('span', 'dt-section-meta', `${turns.length} 条`));
      section.appendChild(title);
      if (turns.length === 0) {
        section.appendChild(el('div', 'dt-empty', '暂无识别记录'));
        return section;
      }
      const list = el('ol', 'dvp-filtered-list dvp-recent-speakers');
      for (const turn of turns) {
        const row = el('li', 'dvp-filtered-row');
        row.dataset.vpRecentSpeaker = '1';
        const head = el('div', 'dvp-filtered-top');
        head.appendChild(el('span', 'dvp-filtered-time', formatTimeHms(turn.at)));
        const pill = renderSpeakerPill(turn);
        if (pill) head.appendChild(pill);
        row.appendChild(head);
        const meta = [describeThreshold(turn), REASONS.get(turn.reason)].filter(Boolean).join(' · ');
        if (meta) row.appendChild(el('div', 'dvp-filtered-preview', meta));
        const segments = describeSegments(turn);
        if (segments.length) row.appendChild(el('div', 'dvp-filtered-preview', segments.join(' · ')));
        list.appendChild(row);
      }
      section.appendChild(list);
      return section;
    }

    return { renderSpeakerPill, renderRecentSpeakers };
  };
})();
