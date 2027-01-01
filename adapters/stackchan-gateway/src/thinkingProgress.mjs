/**
 * Transparent thinking progress tracker for StackChan hardware screen & Stage display.
 * Summarizes tool/status events into concise Chinese phrases with live elapsed seconds.
 */

export const DEFAULT_THINKING_PROGRESS_INTERVAL_MS = 2500;
export const DEFAULT_THINKING_PROGRESS_MIN_GAP_MS = 800;
export const DEFAULT_THINKING_HARDWARE_DELAY_MS = 1500;
export const DEFAULT_THINKING_LABEL = '正在思考';

const TOOL_SUMMARY_RULES = Object.freeze([
  [/smart_home_list|智能家居列表|列出设备/i, '查询智能家居'],
  [/tv_play_video|投屏|播放电视|视频源/i, '检索电视片源'],
  [/smart_home_control|控制设备|打开.*灯|关闭.*灯|电视|空调/i, '控制智能家居'],
  [/music_control|音乐|播放歌曲|网易云/i, '控制音乐播放'],
  [/device_take_photo|take_photo|capture_photo|拍照|摄像头/i, '拍照观察中'],
  [/device_get_diagnostics|get_host_telemetry|诊断|telemetry/i, '读取设备诊断'],
  [/ask_host_readonly|只读问询|宿主机/i, '查询宿主机'],
  [/run_host_action/i, '执行宿主机操作'],
  [/handoff_to_chief|转交\s*chief/i, '转交 Chief'],
  [/request_human_decision|待你拍板/i, '提交待你拍板'],
  [/read_session_reference|会话记录/i, '查阅会话记录'],
  [/web_search|bing_search|search_web|上网|搜索/i, '上网查询资料'],
  [/web_fetch|fetch_url|抓取网页|网页/i, '读取网页内容'],
  [/werewolf/i, '处理狼人杀'],
  [/list_devices/i, '检查在线设备'],
  [/grep|glob|view|read_file|搜索代码|查看文件/i, '查阅代码文件'],
  [/powershell|bash|shell|exec/i, '执行命令检查'],
]);

function trimToChars(text, maxChars) {
  const chars = Array.from(String(text || ''));
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export function summarizeThinkingToolLabel(ev, { maxChars = 12 } = {}) {
  const name = String(ev?.name || '').trim();
  const rawLabel = String(ev?.label || '').trim();
  const combined = `${name} ${rawLabel}`.trim();
  if (!combined) return DEFAULT_THINKING_LABEL;

  for (const [pattern, summary] of TOOL_SUMMARY_RULES) {
    if (pattern.test(combined)) {
      return trimToChars(summary, maxChars);
    }
  }

  let cleaned = rawLabel
    .replace(/^(?:正在执行|正在调用|执行中|调用工具|运行工具|工具)[:：\s]*/u, '')
    .replace(/[。！!？?…\.]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) cleaned = name;
  if (!cleaned) return DEFAULT_THINKING_LABEL;
  return trimToChars(cleaned, maxChars);
}

export function formatThinkingElapsedSec(elapsedMs) {
  const ms = Number(elapsedMs);
  if (!Number.isFinite(ms) || ms < 1000) return 0;
  return Math.floor(ms / 1000);
}

export function formatThinkingHardwareText({
  stepLabel = DEFAULT_THINKING_LABEL,
  elapsedSec = 0,
  stepCount = 0,
} = {}) {
  const cleanLabel = String(stepLabel || '').trim() || DEFAULT_THINKING_LABEL;
  const sec = Math.max(0, Math.floor(Number(elapsedSec) || 0));
  const steps = Math.max(0, Math.floor(Number(stepCount) || 0));
  const prefix = steps >= 2 && cleanLabel !== DEFAULT_THINKING_LABEL ? `${steps}步·` : '';
  const body = trimToChars(`${prefix}${cleanLabel}`, sec >= 1 ? 14 : 18);
  if (sec < 1) {
    return cleanLabel === DEFAULT_THINKING_LABEL ? `${body}…` : body;
  }
  return `${body} · ${sec}s`;
}

export function formatThinkingStageText({
  stepLabel = DEFAULT_THINKING_LABEL,
  elapsedSec = 0,
  stepCount = 0,
} = {}) {
  const cleanLabel = String(stepLabel || '').trim() || DEFAULT_THINKING_LABEL;
  const sec = Math.max(0, Math.floor(Number(elapsedSec) || 0));
  const steps = Math.max(0, Math.floor(Number(stepCount) || 0));
  const head = steps >= 1 && cleanLabel !== DEFAULT_THINKING_LABEL
    ? `第 ${steps} 步：${cleanLabel}`
    : (cleanLabel === DEFAULT_THINKING_LABEL ? `${DEFAULT_THINKING_LABEL}…` : cleanLabel);
  if (sec < 1) return head;
  return `${head} · 已用 ${sec}s`;
}

export function createThinkingProgressTracker({
  device = null,
  hardwareCtrl = null,
  stage = null,
  sessionRouter = null,
  startedAt = Date.now(),
  intervalMs = DEFAULT_THINKING_PROGRESS_INTERVAL_MS,
  minPushGapMs = DEFAULT_THINKING_PROGRESS_MIN_GAP_MS,
  hardwareInitialDelayMs = DEFAULT_THINKING_HARDWARE_DELAY_MS,
  slowProgressCueMs = 0,
  shouldSuppressHardware = null,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const startMs = Number.isFinite(Number(startedAt)) && Number(startedAt) > 0 ? Number(startedAt) : now();
  const tickMs = Math.max(500, Math.round(Number(intervalMs) || DEFAULT_THINKING_PROGRESS_INTERVAL_MS));
  const pushGapMs = Math.max(0, Math.round(Number(minPushGapMs) || 0));
  const hwDelayMs = Math.max(0, Math.round(Number(hardwareInitialDelayMs) || 0));

  let stopped = false;
  let timer = null;
  let currentLabel = DEFAULT_THINKING_LABEL;
  let stepCount = 0;
  let lastHardwareText = '';
  let lastHardwarePushAt = 0;
  let lastStageText = '';

  const canPushHardware = () => {
    if (stopped || !device || device?.conn?.readyState !== 'open') return false;
    if (typeof hardwareCtrl?.showScreenBubble !== 'function') return false;
    if (typeof shouldSuppressHardware === 'function') {
      try {
        if (shouldSuppressHardware()) return false;
      } catch {
        return false;
      }
    }
    return true;
  };

  const emit = ({ force = false, allowHardware = true } = {}) => {
    if (stopped) return;
    const currentNow = now();
    const elapsedMs = Math.max(0, currentNow - startMs);
    const elapsedSec = formatThinkingElapsedSec(elapsedMs);

    const slow = slowProgressCueMs > 0 && elapsedMs >= slowProgressCueMs;
    const stageText = formatThinkingStageText({ stepLabel: currentLabel, elapsedSec, stepCount })
      + (slow ? ' · 随时可以打断我' : '');
    if (stageText !== lastStageText && typeof stage?.updateSubtitle === 'function') {
      lastStageText = stageText;
      try {
        stage.updateSubtitle({
          author: 'StackChan',
          text: stageText,
          emotion: 'thinking',
          session: typeof sessionRouter?.getActiveSession === 'function' ? sessionRouter.getActiveSession() : null,
        });
      } catch (err) {
        logger?.debug?.(`[stackchan-gateway] thinking progress stage update skipped: ${err?.message || err}`);
      }
    }

    const hwReady = allowHardware && (stepCount > 0 || elapsedMs >= hwDelayMs);
    if (hwReady && canPushHardware()) {
      const hwText = slow ? `仍在处理 · 可打断 · ${elapsedSec}s`
        : formatThinkingHardwareText({ stepLabel: currentLabel, elapsedSec, stepCount });
      const gapOk = force || lastHardwarePushAt === 0 || (currentNow - lastHardwarePushAt >= pushGapMs);
      if (hwText !== lastHardwareText && gapOk) {
        lastHardwareText = hwText;
        lastHardwarePushAt = currentNow;
        try {
          hardwareCtrl.showScreenBubble(device, hwText);
        } catch (err) {
          logger?.debug?.(`[stackchan-gateway] thinking progress screen bubble skipped: ${err?.message || err}`);
        }
      }
    }
  };

  const start = () => {
    if (stopped) return;
    emit({ force: false, allowHardware: false });
    if (!timer) {
      timer = setInterval(() => emit({ force: false, allowHardware: true }), tickMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
  };

  const onToolEvent = (ev) => {
    if (stopped) return;
    const total = Number(ev?.totalCount);
    const phase = String(ev?.phase || '').trim().toLowerCase();
    if (Number.isFinite(total) && total > 0) {
      stepCount = Math.max(stepCount, Math.floor(total));
    } else if (phase === 'start' || (!phase && (ev?.name || ev?.label))) {
      stepCount += 1;
    }
    const nextLabel = summarizeThinkingToolLabel(ev);
    if (nextLabel) currentLabel = nextLabel;
    emit({ force: false });
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return {
    start,
    onToolEvent,
    stop,
    isStopped: () => stopped,
    getSnapshot: () => ({
      stepLabel: currentLabel,
      stepCount,
      elapsedSec: formatThinkingElapsedSec(now() - startMs),
      lastHardwareText,
      lastStageText,
    }),
  };
}
