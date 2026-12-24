#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { buildTelemetrySummary } = require('../api/src/lib/turnTelemetryLedger.js');

const round4 = (n) => Math.round(n * 10000) / 10000;
const pct = (n) => `${(n * 100).toFixed(1)}%`;

export function parseJsonlRecords(text) {
  const turns = [];
  const events = [];
  let skippedLines = 0;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && obj.kind === 'turn') {
        turns.push(obj);
      } else if (obj && obj.kind === 'event') {
        events.push(obj);
      } else if (obj && typeof obj === 'object' && 'finishReason' in obj) {
        turns.push(obj);
      } else if (obj && typeof obj === 'object' && 'type' in obj) {
        events.push(obj);
      } else {
        skippedLines += 1;
      }
    } catch {
      skippedLines += 1;
    }
  }
  return { turns, events, skippedLines };
}

function buildSliceKey(adapterType, model) {
  return `${adapterType || 'unknown'}|${model || 'unknown'}`;
}

export function analyzeTelemetryRecords({ turns = [], events = [], windowHours = 24 } = {}) {
  const safeTurns = Array.isArray(turns) ? turns : [];
  const safeEvents = Array.isArray(events) ? events : [];
  const summary = buildTelemetrySummary(safeTurns, safeEvents, { windowHours });

  const turnById = new Map();
  const turnByTrace = new Map();
  const slices = new Map();

  const ensureSlice = (adapterType, model) => {
    const key = buildSliceKey(adapterType, model);
    let s = slices.get(key);
    if (!s) {
      s = {
        slice: key,
        adapterType: adapterType || 'unknown',
        model: model || 'unknown',
        turns: 0,
        failures: 0,
        stops: 0,
        steers: 0,
        approvalDecided: 0,
        approvalRejected: 0,
        clientErrors: 0,
        loopDetections: 0,
        highContextTurns: 0,
      };
      slices.set(key, s);
    }
    return s;
  };

  let highTtftTurns = 0;
  let highToolWaitTurns = 0;
  let highContextTurns = 0;

  for (const t of safeTurns) {
    if (!t || typeof t !== 'object') continue;
    const model = t.modelObserved || t.modelRequested || 'unknown';
    const slice = ensureSlice(t.adapterType, model);
    slice.turns += 1;
    if (t.finishReason && t.finishReason !== 'completed') slice.failures += 1;
    if (t.turnId) turnById.set(t.turnId, t);
    if (t.traceId) turnByTrace.set(t.traceId, t);

    const lb = t.latencyBreakdown || {};
    if (Number.isFinite(lb.ttftMs) && lb.ttftMs >= 5000) highTtftTurns += 1;
    if (Number.isFinite(lb.toolWaitMs) && Number.isFinite(lb.totalMs) && lb.totalMs > 0 && lb.toolWaitMs / lb.totalMs >= 0.5) {
      highToolWaitTurns += 1;
    }
    if (Number.isFinite(t.tokenUsage?.contextPct) && t.tokenUsage.contextPct >= 80) {
      highContextTurns += 1;
      slice.highContextTurns += 1;
    }
    if (Number.isFinite(t.toolSummary?.loopDetections) && t.toolSummary.loopDetections > 0) {
      slice.loopDetections += t.toolSummary.loopDetections;
    }
  }

  for (const ev of safeEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const linked = (ev.traceId && turnByTrace.get(ev.traceId)) || (ev.turnId && turnById.get(ev.turnId)) || null;
    const adapterType = (ev.adapterType && ev.adapterType !== 'unknown' ? ev.adapterType : linked?.adapterType) || 'unknown';
    const model = ev.model || linked?.modelObserved || linked?.modelRequested || 'unknown';
    const slice = ensureSlice(adapterType, model);
    if (ev.type === 'turn.stop_clicked') slice.stops += 1;
    else if (ev.type === 'turn.steered') slice.steers += 1;
    else if (ev.type === 'client.error') slice.clientErrors += 1;
    else if (ev.type === 'approval.decided') {
      slice.approvalDecided += 1;
      const decision = String(ev.meta?.decision || '').toLowerCase();
      if (ev.meta?.rejected === true || ev.meta?.approved === false || decision === 'reject' || decision === 'rejected' || decision === 'deny' || decision === 'denied') {
        slice.approvalRejected += 1;
      }
    }
  }

  const highFrictionSlices = [...slices.values()]
    .map((s) => {
      const denom = Math.max(s.turns, 1);
      const failureRate = round4(s.failures / denom);
      const stopRate = round4(s.stops / denom);
      const approvalRejectRate = s.approvalDecided ? round4(s.approvalRejected / s.approvalDecided) : 0;
      const frictionScore = round4(failureRate * 4 + stopRate * 3 + approvalRejectRate * 2 + (s.clientErrors / denom) + (s.loopDetections / denom));
      return { ...s, failureRate, stopRate, approvalRejectRate, frictionScore };
    })
    .filter((s) => s.failureRate >= 0.1 || s.stopRate >= 0.15 || s.approvalRejectRate >= 0.2 || s.clientErrors > 0 || s.loopDetections > 0)
    .sort((a, b) => b.frictionScore - a.frictionScore || b.turns - a.turns || a.slice.localeCompare(b.slice))
    .slice(0, 10);

  const anomalies = [];
  if (highTtftTurns > 0) {
    anomalies.push({ kind: 'high_ttft', count: highTtftTurns, threshold: 'ttftMs >= 5000', detail: `${highTtftTurns} turn(s) had TTFT >= 5000ms.` });
  }
  if (highToolWaitTurns > 0) {
    anomalies.push({ kind: 'tool_wait_dominated', count: highToolWaitTurns, threshold: 'toolWaitMs / totalMs >= 50%', detail: `${highToolWaitTurns} turn(s) spent >= 50% of total latency waiting on tools.` });
  }
  if (highContextTurns > 0) {
    anomalies.push({ kind: 'high_context_pressure', count: highContextTurns, threshold: 'contextPct >= 80%', detail: `${highContextTurns} turn(s) reached >= 80% context window usage.` });
  }
  if (summary.turns.tokens.inputTokens >= 10000 && summary.turns.tokens.cacheHitRate < 0.2) {
    anomalies.push({ kind: 'low_cache_hit_rate', value: summary.turns.tokens.cacheHitRate, threshold: 'cacheHitRate < 20%', detail: `Prompt cache hit rate is ${pct(summary.turns.tokens.cacheHitRate)} across ${summary.turns.tokens.inputTokens} input tokens.` });
  }
  if (summary.turns.tools.loopDetections > 0) {
    anomalies.push({ kind: 'tool_loop_detections', count: summary.turns.tools.loopDetections, threshold: 'loopDetections > 0', detail: `${summary.turns.tools.loopDetections} tool loop detection(s) recorded.` });
  }
  if (summary.turns.tools.traceIncompleteTurns > 0) {
    anomalies.push({ kind: 'incomplete_traces', count: summary.turns.tools.traceIncompleteTurns, threshold: 'traceIncomplete === true', detail: `${summary.turns.tools.traceIncompleteTurns} turn(s) ended with incomplete tool traces.` });
  }

  const candidateTargets = [];
  for (const cluster of summary.failureClusters.slice(0, 5)) {
    candidateTargets.push({
      priority: cluster.count >= 3 ? 'P1' : 'P2',
      category: 'failure_regression',
      target: cluster.signature,
      rationale: `${cluster.count} turn(s) hit ${cluster.finishReason}/${cluster.errorKind} on ${cluster.adapterType} (${cluster.model}). Add a deterministic regression test and error-handling guardrail.`,
      sampleTraceIds: cluster.sampleTraceIds,
    });
  }
  for (const slice of highFrictionSlices.slice(0, 3)) {
    if (slice.stopRate >= 0.15 || slice.approvalRejectRate >= 0.2) {
      candidateTargets.push({
        priority: slice.stopRate >= 0.25 ? 'P1' : 'P2',
        category: 'high_friction_slice',
        target: slice.slice,
        rationale: `Elevated user friction on ${slice.slice} (stopRate=${pct(slice.stopRate)}, approvalRejectRate=${pct(slice.approvalRejectRate)}, failures=${slice.failures}/${slice.turns}). Audit prompt/tool ergonomics.`,
        sampleTraceIds: [],
      });
    }
  }
  for (const anomaly of anomalies) {
    if (['tool_loop_detections', 'high_context_pressure', 'incomplete_traces', 'low_cache_hit_rate'].includes(anomaly.kind)) {
      candidateTargets.push({
        priority: anomaly.kind === 'tool_loop_detections' ? 'P1' : 'P2',
        category: 'guardrail_candidate',
        target: anomaly.kind,
        rationale: anomaly.detail,
        sampleTraceIds: [],
      });
    }
  }

  return {
    overallHealth: {
      totalTurns: summary.turns.total,
      completionRate: summary.turns.completionRate,
      byFinishReason: summary.turns.byFinishReason,
      byStorageMode: summary.turns.byStorageMode,
      byAdapterType: summary.turns.byAdapterType,
      latency: summary.turns.latency,
      tokens: summary.turns.tokens,
      tools: summary.turns.tools,
      friction: summary.friction,
    },
    topFailureClusters: summary.failureClusters,
    highFrictionSlices,
    anomalies,
    candidateTargets,
  };
}

export function formatAnalysisMarkdown(analysis) {
  const h = analysis.overallHealth;
  const lines = [
    '# Telemetry Analysis Report',
    '',
    '## Overall Health',
    `- **Total Turns**: ${h.totalTurns} (completion rate: ${pct(h.completionRate)})`,
    `- **Finish Reasons**: ${Object.entries(h.byFinishReason).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`,
    `- **Latency**: TTFT p50=${h.latency.ttftP50Ms ?? 'n/a'}ms / p95=${h.latency.ttftP95Ms ?? 'n/a'}ms | Total p50=${h.latency.totalP50Ms ?? 'n/a'}ms / p95=${h.latency.totalP95Ms ?? 'n/a'}ms`,
    `- **Tokens**: input=${h.tokens.inputTokens}, cached=${h.tokens.cachedInputTokens} (${pct(h.tokens.cacheHitRate)}), output=${h.tokens.outputTokens}, compactions=${h.tokens.compactionCount}`,
    `- **Friction**: events=${h.friction.totalEvents}, stopClicked=${h.friction.stopClicked} (${pct(h.friction.stopRate)}), steered=${h.friction.steered}, approvalRejectRate=${pct(h.friction.approvalRejectRate)}, clientErrors=${h.friction.clientErrors}`,
    '',
    '## Top Failure Clusters',
  ];

  if (!analysis.topFailureClusters.length) {
    lines.push('- None.');
  } else {
    for (const c of analysis.topFailureClusters) {
      lines.push(`- \`${c.signature}\` — count=${c.count}, samples=[${c.sampleTraceIds.join(', ')}]`);
    }
  }

  lines.push('', '## High-Friction Slices');
  if (!analysis.highFrictionSlices.length) {
    lines.push('- None.');
  } else {
    for (const s of analysis.highFrictionSlices) {
      lines.push(`- \`${s.slice}\` — turns=${s.turns}, failureRate=${pct(s.failureRate)}, stopRate=${pct(s.stopRate)}, approvalRejectRate=${pct(s.approvalRejectRate)}, score=${s.frictionScore}`);
    }
  }

  lines.push('', '## Latency / Token / Context Anomalies');
  if (!analysis.anomalies.length) {
    lines.push('- None.');
  } else {
    for (const a of analysis.anomalies) {
      lines.push(`- **${a.kind}** (${a.threshold}): ${a.detail}`);
    }
  }

  lines.push('', '## Candidate Regression & Guardrail Targets');
  if (!analysis.candidateTargets.length) {
    lines.push('- None.');
  } else {
    for (const t of analysis.candidateTargets) {
      lines.push(`- [${t.priority}] **${t.category}** \`${t.target}\`: ${t.rationale}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function runCli(argv) {
  let inputPath = '';
  let asJson = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--input' && argv[i + 1]) {
      inputPath = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--json') {
      asJson = true;
    }
  }
  if (!inputPath) {
    console.error('Usage: node scripts/analyze-telemetry.mjs --input <file.jsonl> [--json]');
    process.exit(2);
  }
  const text = fs.readFileSync(inputPath, 'utf8');
  const { turns, events, skippedLines } = parseJsonlRecords(text);
  const analysis = { ...analyzeTelemetryRecords({ turns, events }), skippedLines };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(analysis, null, 2)}\n`);
  } else {
    process.stdout.write(formatAnalysisMarkdown(analysis));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli(process.argv.slice(2));
}
