(() => {
  'use strict';

  const labels = new Map([
    ['smooth', '播报流畅'],
    ['gen_wait_tool', '等生成（工具抑制流式）'],
    ['gen_wait_llm', '等生成（模型出句慢）'],
    ['playback_synth_gap', '播放中卡顿（句间合成等待）'],
    ['playback_underrun', '播放中卡顿（音频欠载）'],
    ['mixed', '混合原因（等生成与播放卡顿）'],
  ]);

  function formatPrefetch(stats) {
    const { ttsPrefetchCount: count, ttsPrefetchHits: hits } = stats;
    if (!(count > 0) || typeof hits !== 'number') return '—';
    return `${Math.round((hits / count) * 100)}%（${hits}/${count}）`;
  }

  function latestTiles(turn, formatMs) {
    if (!labels.has(turn.pauseDiagnosis)) return [];
    return [
      ['播前等待', formatMs(turn.preTtsWaitMs), turn.fallbackSynthWaitMs != null ? `回退首包 ${formatMs(turn.fallbackSynthWaitMs)}` : ''],
      ['每句首包最大等待', formatMs(turn.ttsSentenceFirstMaxMs)],
      ['句间最大静音', formatMs(turn.ttsMaxInterSentenceGapMs), turn.ttsMaxInterSentenceGapMs != null
        ? `等模型 ${formatMs(turn.interSentenceLlmWaitMaxMs)} · 等合成 ${formatMs(turn.interSentenceSynthWaitMaxMs)}` : ''],
      ['音频欠载', turn.ttsUnderruns != null ? `${turn.ttsUnderruns} 次` : '—'],
      ['工具抑制流式', turn.streamSuppressedByTool ? `${turn.streamToolSuppressCount ?? '—'} 次抑制` : '否'],
      ['句间预取命中率', formatPrefetch(turn)],
    ];
  }

  function summaryTiles(stats, formatP50P90) {
    const pauses = [...labels].filter(([key]) => stats.pauseBreakdown?.[key] > 0);
    if (!pauses.length) return [];
    return [
      ...[
        ['播前等待', stats.series.preTtsWaitMs],
        ['每句首包最大等待', stats.series.ttsSentenceFirstMaxMs],
        ['句间最大静音', stats.series.ttsMaxInterSentenceGapMs],
      ].map(([label, series]) => [label, formatP50P90(series), `n=${series?.count ?? 0}`]),
      ['工具抑制流式', `${stats.streamSuppressedByToolCount ?? 0} 轮 / ${stats.streamToolSuppressCount ?? '—'} 次`,
        `全部原因共抑制 ${stats.streamSuppressedCount ?? 0} 轮 / ${stats.streamSuppressCount ?? 0} 次`],
      ['句间预取命中率', formatPrefetch(stats)],
      ['播放中卡顿', `${stats.playbackStallCount ?? 0} 轮`, `音频欠载 ${stats.ttsUnderrunsTotal ?? '—'} 次`],
      ...pauses.map(([key, label]) => [label, `${stats.pauseBreakdown[key]} 轮`]),
    ];
  }

  function formatReasoningEffort(turn) {
    const effort = turn.effectiveEffort || turn.configuredEffort || turn.reasoningEffort;
    if (effort === 'auto') return '思考 模型默认';
    return effort ? `思考 ${effort}` : '';
  }

  function recentMetrics(turn, formatMs) {
    return [
      formatReasoningEffort(turn),
      labels.get(turn.pauseDiagnosis),
      turn.preTtsWaitMs != null ? `播前 ${formatMs(turn.preTtsWaitMs)}` : '',
      turn.ttsMaxInterSentenceGapMs != null ? `句间静音 ${formatMs(turn.ttsMaxInterSentenceGapMs)}` : '',
      labels.has(turn.pauseDiagnosis) && turn.ttsUnderruns != null ? `欠载 ${turn.ttsUnderruns} 次` : '',
    ];
  }

  window.DevicePlaybackTelemetry = { label: (diagnosis) => labels.get(diagnosis), latestTiles, summaryTiles, recentMetrics, formatReasoningEffort };
})();
