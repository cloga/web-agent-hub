#!/usr/bin/env node
/**
 * Zero-dependency offline evaluation report generator for StackChan dual-mic DOA.
 * Reads local ~/.web-agent-hub/stackchan-turn-trace.jsonl or a JSON/JSONL snapshot
 * from GET /control/doa or GET /health and outputs a one-page Markdown summary.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeSampleRecord, summarizeDoaSamples } from '../src/doaTelemetry.mjs';

export const DEFAULT_TURN_TRACE_PATH = path.join(os.homedir(), '.web-agent-hub', 'stackchan-turn-trace.jsonl');

function toSampleFromTraceLine(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (!obj.doa && !obj.gaze) return null;
  const trigger = obj.trigger
    ? String(obj.trigger)
    : (obj.decision === 'doa_mark' || obj.groundTruth ? 'mark' : 'turn');
  return normalizeSampleRecord({
    ts: obj.ts,
    deviceId: obj.deviceId,
    trigger,
    listenState: obj.listenState,
    turnDecision: obj.turnDecision ?? obj.decision ?? '',
    groundTruth: obj.groundTruth,
    arbitrationMode: obj.arbitrationMode ?? obj.gaze?.arbitrationMode,
    doa: obj.doa,
    visual: obj.visual,
    finalHead: obj.finalHead,
    gaze: obj.gaze,
  });
}

export function parseDoaEvaluationInput(rawText, { deviceId = '' } = {}) {
  const trimmed = String(rawText || '').trim();
  const cleanDev = String(deviceId || '').trim();
  const meta = {
    firmwareVersion: '',
    sourceCommit: '',
    dualMicDoaPatch: null,
    arbitrationMode: '',
    totalInputRecords: 0,
    skippedLines: 0,
  };
  let samples = [];

  if (!trimmed) return { samples, meta };

  // Try whole-document JSON first (GET /control/doa snapshot, GET /health snapshot, array, or single-line JSONL record).
  let parsedDoc = null;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      parsedDoc = JSON.parse(trimmed);
    } catch {
      parsedDoc = null;
    }
  }

  if (parsedDoc !== null) {
    if (Array.isArray(parsedDoc)) {
      meta.totalInputRecords = parsedDoc.length;
      samples = parsedDoc.map(toSampleFromTraceLine).filter(Boolean);
    } else if (parsedDoc && typeof parsedDoc === 'object') {
      if (typeof parsedDoc.arbitrationMode === 'string') meta.arbitrationMode = parsedDoc.arbitrationMode;
      if (parsedDoc.doa?.arbitrationMode) meta.arbitrationMode = parsedDoc.doa.arbitrationMode;
      if (parsedDoc.cachedFirmware) {
        meta.firmwareVersion = String(parsedDoc.cachedFirmware.version || '');
        meta.sourceCommit = String(parsedDoc.cachedFirmware.sourceCommit || '');
        if (typeof parsedDoc.cachedFirmware.enabledPatches?.dualMicDoa === 'boolean') {
          meta.dualMicDoaPatch = parsedDoc.cachedFirmware.enabledPatches.dualMicDoa;
        }
      }
      const devList = Array.isArray(parsedDoc.devices)
        ? parsedDoc.devices
        : (Array.isArray(parsedDoc.connectedDevices) ? parsedDoc.connectedDevices : []);
      const preferredDev = cleanDev ? devList.find((d) => String(d?.deviceId || '') === cleanDev) : null;
      if (preferredDev?.firmwareVersion && !meta.firmwareVersion) {
        meta.firmwareVersion = String(preferredDev.firmwareVersion);
      }
      for (const d of devList) {
        if (d?.firmwareVersion && !meta.firmwareVersion) meta.firmwareVersion = String(d.firmwareVersion);
      }
      const rawArr = Array.isArray(parsedDoc.recent)
        ? parsedDoc.recent
        : (Array.isArray(parsedDoc.samples) ? parsedDoc.samples : (Array.isArray(parsedDoc.doaTelemetry?.recent) ? parsedDoc.doaTelemetry.recent : null));
      if (rawArr) {
        meta.totalInputRecords = rawArr.length;
        samples = rawArr.map(toSampleFromTraceLine).filter(Boolean);
      } else {
        const single = toSampleFromTraceLine(parsedDoc);
        if (single) {
          meta.totalInputRecords = 1;
          samples = [single];
        }
      }
    }
  } else {
    const lines = trimmed.split(/\r?\n/);
    for (const line of lines) {
      const s = line.trim();
      if (!s) continue;
      meta.totalInputRecords += 1;
      try {
        const item = JSON.parse(s);
        const sample = toSampleFromTraceLine(item);
        if (sample) samples.push(sample);
      } catch {
        meta.skippedLines += 1;
      }
    }
  }

  if (cleanDev) {
    samples = samples.filter((s) => s.deviceId === cleanDev);
  }
  return { samples, meta };
}

function fmtPct(ratio) {
  return ratio === null || ratio === undefined ? 'N/A' : `${(ratio * 100).toFixed(1)}%`;
}

function fmtDeg(val) {
  return val === null || val === undefined ? 'N/A' : `${val}°`;
}

export function renderDoaMarkdownReport({ samples = [], meta = {}, sourceLabel = '' } = {}) {
  const summary = summarizeDoaSamples(samples);
  const deviceIds = Array.from(new Set(samples.map((s) => s.deviceId).filter(Boolean)));
  const timestamps = samples.map((s) => s.ts).filter(Boolean).sort();
  const timeRange = timestamps.length > 0 ? `${timestamps[0]} .. ${timestamps[timestamps.length - 1]}` : 'N/A';
  const supportStatus = summary.availableSamples > 0
    ? `可用 (${summary.availableSamples}/${summary.totalSamples} 样本含 DOA)`
    : (summary.totalSamples > 0 ? '不可用/旧固件降级' : '无 DOA 样本');
  const fwDesc = [
    meta.firmwareVersion ? `v${meta.firmwareVersion}` : '未知版本',
    meta.sourceCommit ? `commit=${meta.sourceCommit.slice(0, 12)}` : '',
    meta.dualMicDoaPatch !== null ? `dualMicDoa=${meta.dualMicDoaPatch}` : '',
  ].filter(Boolean).join(' · ');
  const observedModes = Object.entries(summary.byArbitrationMode)
    .map(([k, v]) => `${k}(${v})`)
    .join(', ') || (meta.arbitrationMode || 'N/A');

  const gt = summary.groundTruth;
  const lines = [
    '# StackChan 双麦 DOA 现场评估报告',
    '',
    '## 1. 概览与固件支持态',
    `- **数据源**：${sourceLabel || 'memory'}`,
    `- **设备列表**：${deviceIds.length > 0 ? deviceIds.join(', ') : '无'}`,
    `- **时间范围**：${timeRange}`,
    `- **固件 / DOA 支持态**：${fwDesc} · ${supportStatus}`,
    `- **观测仲裁模式**：${observedModes}`,
    `- **样本构成**：总计 ${summary.totalSamples} 条（对话回合 ${summary.turnSamples} / 真值打标 ${summary.markSamples} / 探针 ${summary.probeSamples}）`,
    '',
    '## 2. 有效对话 vs 静默/旁白误触发对比',
    '| 指标 | 数值 | 说明 |',
    '| --- | --- | --- |',
    `| DOA 有更新回合数 (doaUpdateTurns) | ${summary.doaUpdateTurns} / ${summary.turnSamples} | 语音回合内 deltaUpdates > 0 |`,
    `| 有效对话触发率 (replied / layer1_cmd) | ${fmtPct(summary.effectiveTurnTriggerRate)} (${summary.effectiveTurnTriggerCount}/${summary.effectiveTurns}) | 越高越灵敏 |`,
    `| 静默/旁白误触发率 (silent / passive / ambient / noise) | ${fmtPct(summary.silentFalseTriggerRate)} (${summary.silentFalseTriggerCount}/${summary.silentTurns}) | 越低越抗干扰 |`,
    '',
    '## 3. 左 / 中 / 右真值标注准确率（Field Marks）',
    `- **综合方位准确率**：${fmtPct(gt.directionalAccuracy)} (${gt.directionalHits}/${gt.directionalTotal}) · **平均绝对误差 (MAE)**：${fmtDeg(gt.meanAbsErrorDeg)}`,
    `- **极性反转检测 (invertSuspected)**：${gt.invertSuspected ? '是（建议启用 invert=true 后复测）' : '否'}`,
    '',
    '| 标注方位 / 场景 | 样本数 | 命中 / 误触发 | 准确率 / 误触发率 | 平均 Yaw | MAE |',
    '| --- | --- | --- | --- | --- | --- |',
    `| left (-45°) | ${gt.byLabel.left.total} | ${gt.byLabel.left.hits} 命中 | ${fmtPct(gt.byLabel.left.accuracy)} | ${fmtDeg(gt.byLabel.left.meanYaw)} | ${fmtDeg(gt.byLabel.left.meanAbsErrorDeg)} |`,
    `| center (0°) | ${gt.byLabel.center.total} | ${gt.byLabel.center.hits} 命中 | ${fmtPct(gt.byLabel.center.accuracy)} | ${fmtDeg(gt.byLabel.center.meanYaw)} | ${fmtDeg(gt.byLabel.center.meanAbsErrorDeg)} |`,
    `| right (+45°) | ${gt.byLabel.right.total} | ${gt.byLabel.right.hits} 命中 | ${fmtPct(gt.byLabel.right.accuracy)} | ${fmtDeg(gt.byLabel.right.meanYaw)} | ${fmtDeg(gt.byLabel.right.meanAbsErrorDeg)} |`,
    `| tv_noise | ${gt.byLabel.tv_noise.total} | ${gt.byLabel.tv_noise.triggered} 误触发 | ${fmtPct(gt.byLabel.tv_noise.falseTriggerRate)} | - | - |`,
    `| family_chat | ${gt.byLabel.family_chat.total} | ${gt.byLabel.family_chat.triggered} 误触发 | ${fmtPct(gt.byLabel.family_chat.falseTriggerRate)} | - | - |`,
    '',
    '## 4. DOA vs 视觉朝向对照',
    '| 指标 | 数值 |',
    '| --- | --- |',
    `| 有效对照样本数 (visualComparedCount) | ${summary.visualComparedCount} |`,
    `| 方向符号一致率 (visualAgreeRate) | ${fmtPct(summary.visualAgreeRate)} (${summary.visualAgreeCount}/${summary.visualComparedCount}) |`,
    `| 平均绝对角差 (meanAbsDoaVisualDiffDeg) | ${fmtDeg(summary.meanAbsDoaVisualDiffDeg)} |`,
    `| 视觉覆盖 DOA 次数 / 覆盖率 | ${summary.visualOverrideCount} (${fmtPct(summary.visualOverrideRate)}) |`,
    '',
    '## 5. 量化结论与留存/仲裁建议',
    `- **评估结论 (verdict)**：\`${summary.recommendation.verdict}\``,
    `- **推荐仲裁策略 (suggestedArbitrationMode)**：\`${summary.recommendation.suggestedArbitrationMode}\``,
    ...summary.recommendation.reasons.map((r) => `- ${r}`),
    '',
  ];
  return lines.join('\n');
}

export function evaluateDoaFile(filePath, { deviceId = '' } = {}) {
  const resolved = path.resolve(filePath || DEFAULT_TURN_TRACE_PATH);
  const raw = fs.readFileSync(resolved, 'utf8');
  const { samples, meta } = parseDoaEvaluationInput(raw, { deviceId });
  const summary = summarizeDoaSamples(samples);
  const markdown = renderDoaMarkdownReport({ samples, meta, sourceLabel: path.basename(resolved) });
  return { filePath: resolved, samples, meta, summary, markdown };
}

function parseCliArgs(argv = []) {
  const opts = { input: '', deviceId: '', json: false, out: '', help: false, error: '' };
  const takeValue = (flag, idx) => {
    const next = argv[idx + 1];
    if (next === undefined || next === '' || next.startsWith('-')) {
      opts.error = `Option ${flag} requires a value.`;
      return '';
    }
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--input' || a === '-i') { opts.input = takeValue(a, i); if (opts.error) break; i += 1; }
    else if (a === '--device' || a === '-d') { opts.deviceId = takeValue(a, i); if (opts.error) break; i += 1; }
    else if (a === '--out' || a === '-o') { opts.out = takeValue(a, i); if (opts.error) break; i += 1; }
    else if (a.startsWith('-')) { opts.error = `Unknown option: ${a}`; break; }
    else if (!opts.input) opts.input = a;
    else { opts.error = `Unexpected positional argument: ${a}`; break; }
  }
  return opts;
}

export function runEvalDoaCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const opts = parseCliArgs(argv);
  if (opts.error) {
    stderr.write(`[eval-doa] ${opts.error}\n`);
    return 1;
  }
  if (opts.help) {
    stdout.write('Usage: node scripts/eval-doa.mjs [--input <path>] [--device <id>] [--json] [--out <path>]\n');
    return 0;
  }
  const targetPath = opts.input || DEFAULT_TURN_TRACE_PATH;
  if (!fs.existsSync(targetPath)) {
    stderr.write(`[eval-doa] Input file not found: ${targetPath}\n`);
    return 1;
  }
  let report;
  try {
    report = evaluateDoaFile(targetPath, { deviceId: opts.deviceId });
  } catch (err) {
    stderr.write(`[eval-doa] Failed to read input (${targetPath}): ${err?.message || err}\n`);
    return 1;
  }
  const output = opts.json
    ? `${JSON.stringify({ filePath: report.filePath, meta: report.meta, summary: report.summary }, null, 2)}\n`
    : report.markdown;
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, output, 'utf8');
  }
  stdout.write(output);
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.exitCode = runEvalDoaCli();
}
