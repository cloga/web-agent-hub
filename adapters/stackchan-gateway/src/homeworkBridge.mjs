export const HOMEWORK_STRICTNESS_LEVELS = Object.freeze(['gentle', 'balanced', 'strict']);

export const HOMEWORK_SOCRATIC_PROMPT_HINT =
  '当前处于儿童陪写作业模式：请用温和鼓励的启发式口语一步步引导孩子自己思考，不要直接给出最终答案或整道题抄写结果；回答简洁自然（优先 1~3 句）。';

const VALID_STATUSES = new Set(['focused', 'slouching', 'distracted', 'away', 'unknown']);
const MAX_POSTURE_HISTORY = 12;
const MAX_QUESTIONS = 20;
const MAX_QUESTION_LEN = 120;
const MAX_SUMMARY_QUESTIONS = 10;

const LED = Object.freeze({
  off: Object.freeze({ red: 0, green: 0, blue: 0 }),
  calibrating: Object.freeze({ red: 0, green: 90, blue: 150 }),
  focus: Object.freeze({ red: 0, green: 96, blue: 56 }),
  amber: Object.freeze({ red: 140, green: 85, blue: 0 }),
  celebrate: Object.freeze({ red: 0, green: 160, blue: 64 }),
  break: Object.freeze({ red: 0, green: 120, blue: 96 }),
});

const REMINDER_SPEECH = Object.freeze({ slouching: '抬头挺胸哦。', distracted: '专心写作业呀。', away: '回来继续写啦。' });
const REMINDER_BANNERS = Object.freeze({ slouching: '抬头挺胸哦', distracted: '专心写作业呀', away: '回来继续写啦' });
const DETECTION_MODE_LABELS = Object.freeze({ local_onnx: '本地 ONNX + 云端复核', vlm_only: '视觉定时守护', timer_only: '纯番茄钟' });

const STATUS_ALIASES = Object.freeze({
  focused: 'focused', good: 'focused', normal: 'focused', upright: 'focused', studying: 'focused', ok: 'focused',
  slouching: 'slouching', slouch: 'slouching', hunched: 'slouching', head_down: 'slouching', too_close: 'slouching', low_head: 'slouching',
  distracted: 'distracted', playing: 'distracted', looking_away: 'distracted', off_task: 'distracted', phone: 'distracted',
  away: 'away', absent: 'away', empty: 'away', left: 'away', no_person: 'away', nobody: 'away', unknown: 'unknown',
});

const NEGATED_ISSUE_RE = /(?:没有|并未|并没有|并无|未|不|无|not\s+)(?:低头|弯腰|驼背|趴着|趴桌|趴在桌[上子]?|走神|分心|离座|离开|玩手机|东张西望|开小差|slouch(?:ing|ed)?|distracted|away|absent)/gi;
const AWAY_RE = /(?:离座|离开座位|不在座位|无人|没人|空座|空位|画面中无人|看不到人|(?<!\b(?:looking|look|turned|turning|gazing|staring|glancing)\s+)\baway\b|\babsent\b|\bno\s+person\b|\bempty\s+(?:seat|desk|chair)\b|\bnobody\b|\bleft\s+(?:desk|seat)\b)/i;
const SLOUCH_RE = /(?:趴桌|趴在桌|趴着|低头过低|头太低|头很低|低头|驼背|弯腰|弓背|歪头|歪着坐|贴桌|离桌面太近|太近|坐姿不正|坐姿不良|伏案过低|\bslouch(?:ing|ed)?\b|\bhunch(?:ed|ing)?\b|\bhead\s+too\s+low\b|\btoo\s+close\b|\bbad\s+posture\b)/i;
const DISTRACTED_RE = /(?:走神|分心|开小差|东张西望|左顾右盼|发呆|玩手机|看手机|玩平板|玩玩具|玩笔|转笔|没在写|看别处|抬头看别处|\bdistracted\b|\boff[\s-]?task\b|\blooking\s+away\b|\bplaying\b|\bphone\b|\bdaydream(?:ing)?\b)/i;
const FOCUSED_RE = /(?:坐姿端正|坐姿良好|坐姿正确|坐姿很棒|坐姿标准|坐姿挺直|抬头挺胸|认真写|专心写|正在写作业|正在学习|专注|专心|集中注意力|\bfocused\b|\bgood\s+posture\b|\bupright\b|\bstudying\b|\bon[\s-]?task\b|\battentive\b)/i;

const nonNegInt = (v) => Math.max(0, Math.floor(Number(v) || 0));
const clampInt = (val, min, max, fallback) => { const n = Number(val); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback; };
const optNum = (val, min, fallback) => { const n = Number(val); return Number.isFinite(n) ? Math.max(min, n) : fallback; };
const normalizeStrictness = (raw, fallback = 'balanced') => {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return HOMEWORK_STRICTNESS_LEVELS.includes(val) ? val : (HOMEWORK_STRICTNESS_LEVELS.includes(fallback) ? fallback : 'balanced');
};
const cleanText = (raw, maxLen = 160) => {
  const s = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length <= maxLen ? s : `${s.slice(0, Math.max(0, maxLen - 1))}…`;
};
const stripUrlsAndDataUri = (raw) => String(raw ?? '')
  .replace(/data:image\/[^\s)]+/gi, '[已省略]').replace(/https?:\/\/[^\s)]+/gi, '[链接]').replace(/!\[[^\]]*\]\([^)]*\)/g, '');

function classifyProseStatus(text) {
  const s = String(text || '').replace(NEGATED_ISSUE_RE, ' ');
  if (AWAY_RE.test(s)) return 'away';
  if (SLOUCH_RE.test(s)) return 'slouching';
  if (DISTRACTED_RE.test(s)) return 'distracted';
  return FOCUSED_RE.test(s) ? 'focused' : 'unknown';
}

const classifyStatusToken = (raw) => {
  const k = String(raw ?? '').trim().toLowerCase();
  return !k ? '' : (Object.hasOwn(STATUS_ALIASES, k) ? STATUS_ALIASES[k] : classifyProseStatus(k));
};

function extractJsonObject(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = fenced?.[1] ? [fenced[1].trim(), text] : [text];
  const i = text.indexOf('{');
  const j = text.lastIndexOf('}');
  if (i >= 0 && j > i) candidates.push(text.slice(i, j + 1));
  for (const c of candidates) {
    try { const p = JSON.parse(c); if (p && typeof p === 'object' && !Array.isArray(p)) return p; } catch { /* next */ }
  }
  return null;
}

export function parseVlmPostureVerdict(rawText) {
  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    const st = classifyStatusToken(rawText.status) || 'unknown';
    return { status: VALID_STATUSES.has(st) ? st : 'unknown', reason: cleanText(rawText.reason ?? '', 160) };
  }
  const text = String(rawText ?? '').trim();
  if (!text) return { status: 'unknown', reason: '' };
  const parsed = extractJsonObject(text);
  if (parsed) {
    const st = classifyStatusToken(parsed.status) || 'unknown';
    return { status: VALID_STATUSES.has(st) ? st : 'unknown', reason: cleanText(parsed.reason ?? parsed.detail ?? parsed.note ?? '', 160) };
  }
  const stripped = text.replace(/```[a-z]*\s*/gi, '').replace(/```/g, '').trim();
  return { status: classifyProseStatus(stripped), reason: cleanText(stripped, 160) };
}

function medianOf(nums) {
  const f = nums.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!f.length) return null;
  const m = Math.floor(f.length / 2);
  return f.length % 2 === 1 ? f[m] : (f[m - 1] + f[m]) / 2;
}

function defaultCalibrateBaseline(metricsList) {
  if (!Array.isArray(metricsList) || !metricsList.length) return null;
  const valid = metricsList
    .map((x) => (x?.metrics && typeof x.metrics === 'object' ? x.metrics : x))
    .filter((m) => m && typeof m === 'object' && m.present !== false && typeof m.headY === 'number' && Number.isFinite(m.headY));
  if (!valid.length) return null;
  const headY = medianOf(valid.map((m) => m.headY));
  const shoulderY = medianOf(valid.map((m) => m.shoulderY));
  const rawDrop = medianOf(valid.map((m) => m.headToShoulderDrop));
  return {
    headY, shoulderY,
    headToShoulderDrop: rawDrop !== null ? rawDrop : (headY !== null && shoulderY !== null ? shoulderY - headY : null),
    shoulderWidth: medianOf(valid.map((m) => m.shoulderWidth)),
    sampleCount: valid.length,
  };
}

function resolvePostureSampleCounts(s) {
  if (s.postureStats && Number(s.postureStats.total) > 0) {
    const total = Math.max(0, Number(s.postureStats.total) || 0);
    return { good: Math.min(total, Math.max(0, Number(s.postureStats.good) || 0)), total };
  }
  const explicitTotal = Number(s.postureTotalSamples ?? s.totalSamples ?? 0);
  if (explicitTotal > 0) return { good: Math.min(explicitTotal, Math.max(0, Number(s.postureGoodSamples ?? s.goodSamples ?? 0))), total: explicitTotal };
  let total = 0;
  let good = 0;
  for (const entry of (Array.isArray(s.postureHistory) ? s.postureHistory : [])) {
    const st = typeof entry === 'string' ? entry : String(entry?.status || '');
    if (st === 'focused' || st === 'slouching' || st === 'distracted' || st === 'away') { total += 1; if (st === 'focused') good += 1; }
  }
  return { good, total };
}

export function buildHomeworkParentSummary(snapshot = {}) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const subject = cleanText(stripUrlsAndDataUri(s.subject || ''), 40);
  const focusMin = Math.round(Math.max(0, Number(s.totalFocusMs) || 0) / 60_000);
  const counts = s.reminderCounts && typeof s.reminderCounts === 'object' ? s.reminderCounts : {};
  const { good, total } = resolvePostureSampleCounts(s);
  const lines = [
    subject ? `陪写作业小结（${subject}）` : '陪写作业小结',
    `专注时长：${focusMin} 分钟｜完成番茄钟：${nonNegInt(s.completedPomodoros)} 轮｜获得星星：${nonNegInt(s.stars)} ⭐`,
    `守护模式：${DETECTION_MODE_LABELS[s.detectionMode] || DETECTION_MODE_LABELS.timer_only}`,
  ];
  if (total > 0) lines.push(`坐姿良好率：${Math.round((Math.min(good, total) / total) * 100)}%（采样 ${total} 次）`);
  lines.push(`温和提醒：坐姿提醒 ${nonNegInt(counts.slouching)} 次、专注提醒 ${nonNegInt(counts.distracted)} 次、离座提醒 ${nonNegInt(counts.away)} 次`);

  const seen = new Set();
  const deduped = [];
  for (const q of (Array.isArray(s.questions) ? s.questions : [])) {
    const clean = cleanText(stripUrlsAndDataUri(q), 80);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    deduped.push(clean);
    if (deduped.length >= MAX_SUMMARY_QUESTIONS) break;
  }
  if (deduped.length > 0) {
    lines.push(`孩子提问记录（${deduped.length} 条）：`, ...deduped.map((q, idx) => `${idx + 1}. ${q}`));
  }
  lines.push('今天表现很棒，记得给孩子一个小鼓励哦！');
  return lines.join('\n');
}

function sleepAbortable(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; clearTimeout(id); signal?.removeEventListener?.('abort', done); resolve(); } };
    const id = setTimeout(done, delay);
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

function combineSignals(signals) {
  const list = signals.filter(Boolean);
  if (list.length <= 1) return list[0] || null;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const ctrl = new AbortController();
  for (const sig of list) {
    if (sig.aborted) { ctrl.abort(sig.reason); return ctrl.signal; }
    sig.addEventListener('abort', () => ctrl.abort(sig.reason), { once: true });
  }
  return ctrl.signal;
}

function formatBaselineNote(b) {
  if (!b || typeof b !== 'object') return '无本地标定基线';
  const parts = [];
  if (typeof b.headY === 'number') parts.push(`headY=${b.headY.toFixed(2)}`);
  if (typeof b.shoulderY === 'number') parts.push(`shoulderY=${b.shoulderY.toFixed(2)}`);
  if (typeof b.headToShoulderDrop === 'number') parts.push(`drop=${b.headToShoulderDrop.toFixed(2)}`);
  return parts.length > 0 ? `标定基线(${parts.join(', ')})` : '已完成坐姿标定';
}

export function createHomeworkController({
  speakItem = null, setLed = null, captureFrame = null, postureDetector = null,
  calibrateBaseline = null, verifyWithVlm = null, postParentSummary = null,
  onStateChange = null, getFocusSignal = null,
  defaultFocusMinutes = 25, defaultBreakMinutes = 5, defaultStrictness = 'balanced',
  calibrationDelayMs = 3000, calibrationFrames = 2,
  localCheckIntervalMs = 8_000, vlmCheckIntervalMs = 50_000,
  vlmAuditIntervalMs = 4 * 60_000, slouchPreAlertVlmVerify = true,
  debounceCountLocal = 3, debounceCountVlm = 2,
  reminderCooldownMs = 4 * 60_000, tickIntervalMs = 1000,
  now = () => Date.now(), logger = console,
} = {}) {
  const cfg = {
    defaultFocus: clampInt(defaultFocusMinutes, 5, 60, 25),
    defaultBreak: clampInt(defaultBreakMinutes, 1, 20, 5),
    defaultStrictness: normalizeStrictness(defaultStrictness, 'balanced'),
    calDelay: optNum(calibrationDelayMs, 0, 3000), calFrames: Math.floor(optNum(calibrationFrames, 0, 2)),
    localInterval: optNum(localCheckIntervalMs, 20, 8_000), vlmInterval: optNum(vlmCheckIntervalMs, 0, 50_000),
    vlmAuditInterval: (vlmAuditIntervalMs === 0 || vlmAuditIntervalMs === false) ? 0 : optNum(vlmAuditIntervalMs, 0, 4 * 60_000),
    slouchPreAlertVlmVerify: slouchPreAlertVlmVerify !== false,
    debounceLocal: Math.floor(optNum(debounceCountLocal, 1, 3)), debounceVlm: Math.floor(optNum(debounceCountVlm, 1, 2)),
    cooldown: optNum(reminderCooldownMs, 0, 4 * 60_000), tickInterval: optNum(tickIntervalMs, 10, 1000),
    resolveBaseline: typeof calibrateBaseline === 'function' ? calibrateBaseline : defaultCalibrateBaseline,
  };
  const makeBlankState = () => ({
    phase: 'idle', subject: '', focusMinutes: cfg.defaultFocus, breakMinutes: cfg.defaultBreak,
    strictness: cfg.defaultStrictness, calibrated: false, baseline: null,
    phaseStartedAt: 0, phaseEndsAt: 0, pausedRemainingMs: 0, pausedFromPhase: '',
    focusSegmentStartedAt: 0, stars: 0, completedPomodoros: 0, totalFocusMs: 0,
    postureStatus: 'idle', bannerText: '', bannerTone: 'info',
    reminderCounts: { slouching: 0, distracted: 0, away: 0 },
    lastReminderAt: { slouching: -Infinity, distracted: -Infinity, away: -Infinity },
    lastVlmCallAt: -Infinity, lastVlmAuditAt: -Infinity,
    pendingVlmConfirm: '', pendingVlmConfirmAt: -Infinity,
    questions: [], questionKeys: new Set(),
    postureHistory: [], goodSamples: 0, totalSamples: 0,
    streakKind: '', streakCount: 0, amberWarnedForSlouch: false, focusPaused: false, lastSummary: '',
  });

  const st = makeBlankState();
  let sessionEpoch = 0, sessionAbort = null, calibrationAbort = null, activeSpeechAbort = null, phaseTimer = null, monitorTimer = null;
  let monitorAbort = null;

  const canUseLocalOnnx = () => Boolean(postureDetector?.available) && typeof postureDetector?.analyzeFrame === 'function' && typeof captureFrame === 'function';
  const canUseVlm = () => typeof verifyWithVlm === 'function' && typeof captureFrame === 'function';
  const resolveDetectionMode = () => (canUseLocalOnnx() ? 'local_onnx' : (canUseVlm() ? 'vlm_only' : 'timer_only'));
  const isActive = () => st.phase !== 'idle';
  const computeRemainingMs = () => ((st.phase === 'focus' || st.phase === 'break') ? Math.max(0, st.phaseEndsAt - now()) : (st.phase === 'paused' ? Math.max(0, st.pausedRemainingMs) : (st.phase === 'calibrating' ? st.focusMinutes * 60_000 : 0)));
  const computeTotalFocusMs = () => (st.phase === 'focus' && st.focusSegmentStartedAt > 0 ? st.totalFocusMs + Math.max(0, (st.phaseEndsAt > 0 ? Math.min(now(), st.phaseEndsAt) : now()) - st.focusSegmentStartedAt) : st.totalFocusMs);
  const flushFocusElapsed = () => { if (st.focusSegmentStartedAt > 0) { st.totalFocusMs += Math.max(0, (st.phaseEndsAt > 0 ? Math.min(now(), st.phaseEndsAt) : now()) - st.focusSegmentStartedAt); st.focusSegmentStartedAt = 0; } };

  const getState = () => ({
    active: isActive(), phase: st.phase, subject: st.subject,
    focusMinutes: st.focusMinutes, breakMinutes: st.breakMinutes, strictness: st.strictness,
    detectionMode: resolveDetectionMode(), calibrated: st.calibrated,
    phaseStartedAt: st.phaseStartedAt, phaseEndsAt: st.phaseEndsAt, remainingMs: computeRemainingMs(),
    stars: st.stars, completedPomodoros: st.completedPomodoros, totalFocusMs: computeTotalFocusMs(),
    postureStatus: st.postureStatus, bannerText: st.bannerText, bannerTone: st.bannerTone,
    reminderCounts: { ...st.reminderCounts }, questionsCount: st.questions.length,
    postureHistory: st.postureHistory.map((e) => ({ ...e })), focusPaused: st.focusPaused, lastSummary: st.lastSummary,
    postureBackend: String(postureDetector?.backend || 'vlm_only'),
    postureModelVariant: String(postureDetector?.modelVariant || (postureDetector?.available ? 'lightning' : 'none')),
    postureInputSize: typeof postureDetector?.inputSize === 'number' && Number.isFinite(postureDetector.inputSize) && postureDetector.inputSize > 0 ? postureDetector.inputSize : null,
    postureReason: String(postureDetector?.reason || (postureDetector?.available ? 'ready' : 'unavailable')),
  });

  const notifyState = (payload = getState()) => { if (typeof onStateChange === 'function') { try { onStateChange(payload); } catch { /* ignore */ } } };
  const safeSetLed = (rgb) => { if (typeof setLed === 'function') { try { setLed({ red: rgb.red, green: rgb.green, blue: rgb.blue }); } catch { /* ignore */ } } };
  const abortActiveSpeech = () => { if (activeSpeechAbort) { activeSpeechAbort.abort(); activeSpeechAbort = null; } };
  const abortCalibration = () => { if (calibrationAbort) { calibrationAbort.abort(); calibrationAbort = null; } };
  const clearPhaseTimer = () => { if (phaseTimer) { clearInterval(phaseTimer); phaseTimer = null; } };
  const abortMonitorSample = () => { monitorAbort?.abort(); monitorAbort = null; };
  const clearMonitorTimer = () => {
    if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; }
    abortMonitorSample();
  };
  const clearTimers = () => { clearPhaseTimer(); clearMonitorTimer(); };
  const resetStreaks = () => { st.streakKind = ''; st.streakCount = 0; st.amberWarnedForSlouch = false; st.pendingVlmConfirm = ''; st.pendingVlmConfirmAt = -Infinity; };
  const teardownTimersAndAborts = () => { clearTimers(); abortCalibration(); abortActiveSpeech(); if (sessionAbort) { sessionAbort.abort(); sessionAbort = null; } };

  async function safeCaptureFrame(opts = {}) {
    if (typeof captureFrame !== 'function') return null;
    try {
      const buf = await captureFrame(opts);
      return buf && (Buffer.isBuffer(buf) || buf instanceof Uint8Array) && buf.length > 0 ? buf : null;
    } catch (err) {
      logger?.warn?.('[homeworkBridge] captureFrame failed:', err?.message || err);
      return null;
    }
  }

  async function safeSpeak({ text, emotion = 'neutral', signal = null, epoch = sessionEpoch, allowWhenIdle = false } = {}) {
    if (!text || typeof speakItem !== 'function' || epoch !== sessionEpoch) return;
    if (!allowWhenIdle && (!isActive() || st.focusPaused)) return;
    const focusSig = typeof getFocusSignal === 'function' ? getFocusSignal() : null;
    if (focusSig?.aborted || signal?.aborted) return;

    const speechCtrl = new AbortController();
    activeSpeechAbort = speechCtrl;
    const combined = combineSignals([speechCtrl.signal, signal, allowWhenIdle ? null : sessionAbort?.signal, focusSig]);
    if (combined?.aborted) { if (activeSpeechAbort === speechCtrl) activeSpeechAbort = null; return; }
    try { await speakItem({ text, emotion, signal: combined }); }
    catch (err) { if (!combined?.aborted && epoch === sessionEpoch) logger?.warn?.('[homeworkBridge] speakItem failed:', err?.message || err); }
    finally { if (activeSpeechAbort === speechCtrl) activeSpeechAbort = null; }
  }

  function startPhaseTimer() { clearPhaseTimer(); phaseTimer = setInterval(checkPhaseTick, cfg.tickInterval); phaseTimer.unref?.(); }
  function startMonitorTimer() {
    clearMonitorTimer();
    const mode = resolveDetectionMode();
    if (mode === 'timer_only') return;
    monitorTimer = setInterval(() => { void runMonitorSample(); }, mode === 'local_onnx' ? cfg.localInterval : Math.max(20, cfg.vlmInterval));
    monitorTimer.unref?.();
  }
  function enterFocusPhase(durationMs = st.focusMinutes * 60_000, banner = '专心写作业 ✨') {
    const ts = now();
    if (!Number.isFinite(st.lastVlmAuditAt)) st.lastVlmAuditAt = ts;
    Object.assign(st, { phase: 'focus', postureStatus: 'focused', phaseStartedAt: ts, phaseEndsAt: ts + Math.max(0, durationMs), focusSegmentStartedAt: ts, pausedRemainingMs: 0, pausedFromPhase: '', bannerText: banner, bannerTone: 'good' });
    resetStreaks(); safeSetLed(LED.focus); startPhaseTimer(); startMonitorTimer(); notifyState();
  }
  function enterBreakPhase({ durationMs = st.breakMinutes * 60_000, banner = '休息放松一下 🌿', tone = 'info', led = LED.break } = {}) {
    clearMonitorTimer(); resetStreaks();
    const ts = now();
    st.lastVlmAuditAt = -Infinity;
    Object.assign(st, { phase: 'break', postureStatus: 'break', phaseStartedAt: ts, phaseEndsAt: ts + Math.max(0, durationMs), pausedRemainingMs: 0, pausedFromPhase: '', bannerText: banner, bannerTone: tone });
    safeSetLed(led); startPhaseTimer(); notifyState();
  }
  function enterIdleState() {
    Object.assign(st, { phase: 'idle', postureStatus: 'idle', phaseStartedAt: 0, phaseEndsAt: 0, pausedRemainingMs: 0, pausedFromPhase: '', focusSegmentStartedAt: 0, bannerText: '', bannerTone: 'info', focusPaused: false });
    resetStreaks();
  }
  function checkPhaseTick() {
    if ((st.phase !== 'focus' && st.phase !== 'break') || st.phaseEndsAt <= 0 || now() < st.phaseEndsAt) return;
    const epoch = sessionEpoch;
    if (st.phase === 'focus') {
      flushFocusElapsed(); st.stars += 1; st.completedPomodoros += 1;
      enterBreakPhase({ durationMs: st.breakMinutes * 60_000, banner: '完成一轮番茄钟！获得小红花 🌸', tone: 'celebrate', led: LED.celebrate });
      const phrase = st.breakMinutes === 5 ? '太棒啦！完成一轮专注，获得一颗小红花，休息五分钟吧！' : `太棒啦！完成一轮专注，获得一颗小红花，休息${st.breakMinutes}分钟吧！`;
      if (!st.focusPaused) void safeSpeak({ text: phrase, emotion: 'happy', epoch });
      return;
    }
    enterFocusPhase(st.focusMinutes * 60_000);
    if (!st.focusPaused) void safeSpeak({ text: '休息时间到啦，我们继续下一轮吧！', emotion: 'happy', epoch });
  }

  async function executeCalibration({ epoch, promptText, emotion = 'happy' }) {
    abortCalibration();
    const calCtrl = new AbortController();
    calibrationAbort = calCtrl;
    const calSignal = combineSignals([calCtrl.signal, sessionAbort?.signal]);
    clearTimers();
    Object.assign(st, { phase: 'calibrating', postureStatus: 'calibrating', bannerText: '正在标定坐姿…', bannerTone: 'info' });
    safeSetLed(LED.calibrating); notifyState();
    const aborted = () => epoch !== sessionEpoch || Boolean(calSignal?.aborted);
    try {
      if (promptText && !st.focusPaused) {
        await safeSpeak({ text: promptText, emotion, signal: calSignal, epoch });
        if (aborted()) return { completed: false, nextBaseline: null };
      }
      const metricsList = [];
      if (canUseLocalOnnx() && cfg.calFrames > 0) {
        const stepMs = Math.round(cfg.calDelay / cfg.calFrames);
        for (let i = 0; i < cfg.calFrames; i += 1) {
          if (stepMs > 0) await sleepAbortable(stepMs, calSignal);
          if (aborted()) return { completed: false, nextBaseline: null };
          const jpeg = await safeCaptureFrame({ fresh: true, signal: calSignal });
          if (aborted()) return { completed: false, nextBaseline: null };
          if (!jpeg) continue;
          try {
            const res = await postureDetector.analyzeFrame(jpeg, { baseline: null, strictness: st.strictness });
            if (aborted()) return { completed: false, nextBaseline: null };
            if (res && res.ok !== false && res.status !== 'away') metricsList.push(res.metrics && typeof res.metrics === 'object' ? res.metrics : res);
          } catch (err) { logger?.warn?.('[homeworkBridge] calibration frame failed:', err?.message || err); }
        }
      } else if (cfg.calDelay > 0) {
        await sleepAbortable(cfg.calDelay, calSignal);
        if (aborted()) return { completed: false, nextBaseline: null };
      }
      return aborted() ? { completed: false, nextBaseline: null } : { completed: true, nextBaseline: metricsList.length > 0 ? cfg.resolveBaseline(metricsList) : null };
    } finally { if (calibrationAbort === calCtrl) calibrationAbort = null; }
  }

  async function start({ focusMinutes: reqFocus, breakMinutes: reqBreak, strictness: reqStrictness, subject: reqSubject = '', speakPrompt = true } = {}) {
    if (isActive()) return { ok: true, alreadyActive: true, state: getState() };
    sessionEpoch += 1;
    const epoch = sessionEpoch;
    sessionAbort = new AbortController();
    const preservedFocusPaused = st.focusPaused;
    Object.assign(st, makeBlankState(), {
      focusPaused: preservedFocusPaused,
      lastSummary: st.lastSummary, subject: cleanText(stripUrlsAndDataUri(reqSubject), 40),
      focusMinutes: clampInt(reqFocus, 5, 60, cfg.defaultFocus), breakMinutes: clampInt(reqBreak, 1, 20, cfg.defaultBreak),
      strictness: normalizeStrictness(reqStrictness, cfg.defaultStrictness), phaseStartedAt: now(),
    });
    const cal = await executeCalibration({ epoch, promptText: speakPrompt ? '开始写作业啦，坐直看我一下，三秒标定坐姿哦。' : '', emotion: 'happy' });
    if (!cal.completed || epoch !== sessionEpoch || sessionAbort?.signal?.aborted) return { ok: false, aborted: true, state: getState() };
    st.baseline = cal.nextBaseline; st.calibrated = Boolean(st.baseline);
    enterFocusPhase(st.focusMinutes * 60_000);
    return { ok: true, alreadyActive: false, state: getState() };
  }

  async function recalibrate() {
    if (!isActive()) return { ok: false, error: 'Homework mode is not active', state: getState() };
    const epoch = sessionEpoch;
    const prevPhase = st.phase;
    let savedRemainingMs = st.focusMinutes * 60_000;
    if (prevPhase === 'focus') { savedRemainingMs = Math.max(0, st.phaseEndsAt - now()); flushFocusElapsed(); }
    else if (prevPhase === 'break') savedRemainingMs = Math.max(0, st.phaseEndsAt - now());
    else if (prevPhase === 'paused') savedRemainingMs = Math.max(0, st.pausedRemainingMs);

    const cal = await executeCalibration({ epoch, promptText: '坐直看我一下，重新标定坐姿哦。', emotion: 'curious' });
    if (!cal.completed || epoch !== sessionEpoch || sessionAbort?.signal?.aborted) return { ok: false, aborted: true, state: getState() };
    st.baseline = cal.nextBaseline; st.calibrated = Boolean(st.baseline);
    if (prevPhase === 'paused') {
      Object.assign(st, { phase: 'paused', pausedRemainingMs: savedRemainingMs, pausedFromPhase: st.pausedFromPhase || 'focus', postureStatus: 'idle', bannerText: '已暂停休息一下', bannerTone: 'info' });
      notifyState();
    } else if (prevPhase === 'break') enterBreakPhase({ durationMs: savedRemainingMs });
    else enterFocusPhase(savedRemainingMs);
    return { ok: true, calibrated: st.calibrated, baseline: st.baseline, state: getState() };
  }

  function pause() {
    if (!isActive()) return { ok: false, error: 'Homework mode is not active', state: getState() };
    if (st.phase === 'paused') return { ok: true, alreadyPaused: true, state: getState() };
    abortCalibration(); clearTimers();
    if (st.phase === 'focus') { st.pausedRemainingMs = Math.max(0, st.phaseEndsAt - now()); flushFocusElapsed(); st.pausedFromPhase = 'focus'; }
    else if (st.phase === 'break') { st.pausedRemainingMs = Math.max(0, st.phaseEndsAt - now()); st.pausedFromPhase = 'break'; }
    else { st.pausedRemainingMs = st.focusMinutes * 60_000; st.pausedFromPhase = 'focus'; }
    Object.assign(st, { phase: 'paused', phaseEndsAt: 0, postureStatus: 'idle', bannerText: '已暂停休息一下', bannerTone: 'info' });
    notifyState();
    return { ok: true, state: getState() };
  }
  function resume() {
    if (st.phase !== 'paused') return { ok: false, error: 'Homework mode is not paused', state: getState() };
    const rem = Math.max(0, st.pausedRemainingMs), target = st.pausedFromPhase === 'break' ? 'break' : 'focus';
    st.pausedRemainingMs = 0; st.pausedFromPhase = '';
    if (target === 'break') enterBreakPhase({ durationMs: rem }); else enterFocusPhase(rem);
    return { ok: true, state: getState() };
  }
  function startBreak({ speakAnnouncement = true } = {}) {
    if (!isActive()) return { ok: false, error: 'Homework mode is not active', state: getState() };
    abortCalibration(); flushFocusElapsed(); enterBreakPhase({ durationMs: st.breakMinutes * 60_000 });
    if (speakAnnouncement && !st.focusPaused) void safeSpeak({ text: '休息放松一下吧！', emotion: 'happy', epoch: sessionEpoch });
    return { ok: true, state: getState() };
  }
  function startNextFocus({ speakAnnouncement = true } = {}) {
    if (!isActive()) return { ok: false, error: 'Homework mode is not active', state: getState() };
    abortCalibration(); flushFocusElapsed(); enterFocusPhase(st.focusMinutes * 60_000);
    if (speakAnnouncement && !st.focusPaused) void safeSpeak({ text: '休息时间到啦，我们继续下一轮吧！', emotion: 'happy', epoch: sessionEpoch });
    return { ok: true, state: getState() };
  }

  async function applyPostureFeedback({ status, effectiveDebounce, epoch }) {
    if (status === 'focused') {
      resetStreaks();
      Object.assign(st, { postureStatus: 'focused', bannerText: '坐姿超棒 ✨', bannerTone: 'good' });
      safeSetLed(LED.focus);
      notifyState();
      return { action: 'focused' };
    }
    if (status !== 'slouching' && status !== 'distracted' && status !== 'away') return { action: 'ignored' };
    st.streakCount = st.streakKind === status ? st.streakCount + 1 : 1;
    st.streakKind = status;
    if (st.streakCount < effectiveDebounce) { notifyState(); return { action: 'debouncing', streakCount: st.streakCount, effectiveDebounce }; }
    if (status === 'slouching' && !st.amberWarnedForSlouch) {
      st.amberWarnedForSlouch = true;
      st.streakCount = 0;
      Object.assign(st, { postureStatus: 'slouching', bannerText: REMINDER_BANNERS.slouching, bannerTone: 'warn' });
      safeSetLed(LED.amber);
      notifyState();
      return { action: 'tier1_visual' };
    }
    const ts = now();
    const cooldownOk = ts - st.lastReminderAt[status] >= cfg.cooldown;
    Object.assign(st, { postureStatus: status, bannerText: REMINDER_BANNERS[status], bannerTone: 'warn' });
    safeSetLed(LED.amber);
    st.streakCount = 0;
    if (cooldownOk && !st.focusPaused) {
      st.lastReminderAt[status] = ts;
      st.reminderCounts[status] += 1;
      notifyState();
      await safeSpeak({ text: REMINDER_SPEECH[status], emotion: 'neutral', epoch });
      return { action: 'tier2_spoken', cue: REMINDER_SPEECH[status] };
    }
    notifyState();
    return { action: cooldownOk ? 'suppressed_focus_paused' : 'suppressed_cooldown' };
  }

  async function runVlmCheck(jpeg, localHint, signal, { swallowError = false } = {}) {
    const ts = now();
    st.lastVlmCallAt = ts;
    st.lastVlmAuditAt = ts;
    try {
      const raw = await verifyWithVlm(jpeg, { baselineNote: formatBaselineNote(st.baseline), strictness: st.strictness, localHint, signal });
      return signal.aborted ? null : parseVlmPostureVerdict(raw);
    } catch (err) {
      if (signal.aborted) return null;
      if (!swallowError) throw err;
      logger?.warn?.('[homeworkBridge] VLM verification error (falling back to local ONNX):', err?.message || err);
      return { status: 'unknown', reason: 'vlm_error' };
    }
  }

  async function runMonitorSample() {
    if (st.phase !== 'focus' || st.focusPaused || monitorAbort) {
      return { skipped: true, reason: st.phase !== 'focus' ? 'not_focus' : (st.focusPaused ? 'focus_paused' : 'in_flight') };
    }
    const mode = resolveDetectionMode();
    if (mode === 'timer_only') return { skipped: true, reason: 'timer_only' };
    const epoch = sessionEpoch;
    const sampleAbort = new AbortController();
    const { signal } = sampleAbort;
    monitorAbort = sampleAbort;
    try {
      const jpeg = await safeCaptureFrame({ signal });
      if (signal.aborted || !jpeg) return { skipped: true, reason: signal.aborted ? 'stale' : 'no_frame' };
      let status = 'unknown', source = mode === 'local_onnx' ? 'onnx' : 'vlm', reason = '';
      let vlmThrottled = false, vlmAudit = false, vlmConfirmedSlouch = false;

      if (mode === 'local_onnx') {
        const localRes = await postureDetector.analyzeFrame(jpeg, { baseline: st.baseline, strictness: st.strictness });
        if (signal.aborted) return { skipped: true, reason: 'stale' };
        if (localRes?.ok === false && localRes?.needsVlmVerify !== true) {
          return { skipped: false, status: 'unknown', source: 'onnx', reason: String(localRes.reason || '') };
        }
        const canCallVlmNow = typeof verifyWithVlm === 'function' && (now() - st.lastVlmCallAt >= cfg.vlmInterval);
        if (localRes?.needsVlmVerify === true) {
          if (typeof verifyWithVlm === 'function') {
            if (canCallVlmNow) {
              const verdict = await runVlmCheck(jpeg, String(localRes.reason || localRes.status || 'distracted_suspect'), signal);
              if (!verdict) return { skipped: true, reason: 'stale' };
              ({ status, reason } = verdict);
              source = 'onnx+vlm';
            } else vlmThrottled = true;
          }
        } else {
          const raw = String(localRes?.status || '').trim().toLowerCase();
          status = VALID_STATUSES.has(raw) ? raw : 'unknown';
          reason = String(localRes?.reason || '');

          const ts = now();
          if (st.pendingVlmConfirm && (ts - st.pendingVlmConfirmAt > Math.max(cfg.vlmInterval * 3, 180_000))) {
            st.pendingVlmConfirm = ''; st.pendingVlmConfirmAt = -Infinity;
          }
          const shouldHoldForPendingVlm = Boolean(
            st.pendingVlmConfirm
            && typeof verifyWithVlm === 'function'
            && (status === 'focused' || ((st.pendingVlmConfirm === 'distracted' || st.pendingVlmConfirm === 'away') && status === 'slouching')),
          );
          if (shouldHoldForPendingVlm) {
            if (canCallVlmNow) {
              const hint = `periodic_audit_confirm:${st.pendingVlmConfirm}（请复核孩子当前是否仍在玩手机/玩具/走神或姿态异常）`;
              const verdict = await runVlmCheck(jpeg, hint, signal, { swallowError: true });
              if (!verdict) return { skipped: true, reason: 'stale' };
              vlmAudit = true;
              if (verdict.status !== 'unknown') { status = verdict.status; reason = verdict.reason || reason; source = 'onnx+vlm'; }
              if (verdict.status === 'focused' || verdict.status === 'unknown') { st.pendingVlmConfirm = ''; st.pendingVlmConfirmAt = -Infinity; }
            } else {
              return { skipped: false, status, source: 'onnx', reason, action: 'debouncing', vlmThrottled: true };
            }
          } else {
            const aboutToSpeakSlouch = status === 'slouching'
              && cfg.slouchPreAlertVlmVerify
              && typeof verifyWithVlm === 'function'
              && st.amberWarnedForSlouch
              && (st.streakKind === 'slouching' ? st.streakCount + 1 : 1) >= cfg.debounceLocal
              && (ts - st.lastReminderAt.slouching >= cfg.cooldown)
              && !st.focusPaused;
            if (aboutToSpeakSlouch) {
              if (canCallVlmNow) {
                const hint = `slouching_pre_alert:${reason || 'slouching'}（本地骨架初筛疑似趴桌，请重点区分明显趴桌与正常低头写字/画画）`;
                const verdict = await runVlmCheck(jpeg, hint, signal, { swallowError: true });
                if (!verdict) return { skipped: true, reason: 'stale' };
                if (verdict.status !== 'unknown') {
                  status = verdict.status;
                  reason = verdict.reason || reason;
                  source = 'onnx+vlm';
                  if (status === 'slouching') vlmConfirmedSlouch = true;
                  else if (status === 'distracted' || status === 'away') st.amberWarnedForSlouch = false;
                }
              } else {
                return { skipped: false, status: 'slouching', source: 'onnx', reason, action: 'debouncing', vlmThrottled: true };
              }
            }

            if (status === 'focused' && typeof verifyWithVlm === 'function'
              && cfg.vlmAuditInterval > 0 && (ts - st.lastVlmAuditAt >= cfg.vlmAuditInterval) && canCallVlmNow) {
              const hint = 'periodic_focus_audit（本地骨架姿态正常，请重点检查桌面和手中是否在看手机/平板/玩具/课外书）';
              const verdict = await runVlmCheck(jpeg, hint, signal, { swallowError: true });
              if (!verdict) return { skipped: true, reason: 'stale' };
              vlmAudit = true;
              if (verdict.status !== 'unknown') { status = verdict.status; reason = verdict.reason || reason; source = 'onnx+vlm'; }
            }
          }
        }
      } else {
        const verdict = await runVlmCheck(jpeg, '', signal);
        if (!verdict) return { skipped: true, reason: 'stale' };
        ({ status, reason } = verdict);
      }

      if (status === 'unknown') return { skipped: false, status, source, reason, vlmThrottled, ...(vlmAudit ? { vlmAudit } : {}) };
      st.postureHistory.push({ ts: now(), status, source });
      if (st.postureHistory.length > MAX_POSTURE_HISTORY) st.postureHistory.splice(0, st.postureHistory.length - MAX_POSTURE_HISTORY);
      st.totalSamples += 1;
      if (status === 'focused') st.goodSamples += 1;
      const effectiveDebounce = vlmConfirmedSlouch ? cfg.debounceLocal : (source === 'onnx' ? cfg.debounceLocal : cfg.debounceVlm);
      const feedback = await applyPostureFeedback({ status, effectiveDebounce, epoch });
      if (!signal.aborted && source === 'onnx+vlm' && (feedback.action === 'debouncing' || feedback.action === 'tier1_visual') && (status === 'distracted' || status === 'slouching' || status === 'away')) {
        st.pendingVlmConfirm = status; st.pendingVlmConfirmAt = now();
      } else {
        st.pendingVlmConfirm = ''; st.pendingVlmConfirmAt = -Infinity;
      }
      return { skipped: false, status, source, reason, ...(vlmAudit ? { vlmAudit } : {}), ...(vlmConfirmedSlouch ? { vlmConfirmedSlouch } : {}), ...feedback };
    } catch (err) {
      if (signal.aborted) return { skipped: true, reason: 'stale' };
      logger?.warn?.('[homeworkBridge] runMonitorSample failed:', err?.message || err);
      return { skipped: true, reason: 'error', error: err?.message || String(err) };
    } finally {
      if (monitorAbort === sampleAbort) monitorAbort = null;
    }
  }

  const getPromptHint = () => (isActive() ? HOMEWORK_SOCRATIC_PROMPT_HINT : '');
  function recordQuestion(transcript) {
    if (!isActive()) return false;
    const clean = cleanText(transcript, MAX_QUESTION_LEN);
    const key = clean.toLowerCase();
    if (!clean || st.questionKeys.has(key) || st.questions.length >= MAX_QUESTIONS) return false;
    st.questionKeys.add(key); st.questions.push(clean); notifyState();
    return true;
  }
  function currentPhaseLed() {
    if (st.phase === 'calibrating') return LED.calibrating;
    if (st.phase === 'break') return st.bannerTone === 'celebrate' ? LED.celebrate : LED.break;
    if (st.phase === 'focus') return st.bannerTone === 'warn' ? LED.amber : LED.focus;
    return LED.off;
  }
  function setFocusPaused(paused) {
    const next = Boolean(paused);
    if (next === st.focusPaused) return;
    st.focusPaused = next;
    if (st.focusPaused) { abortActiveSpeech(); abortMonitorSample(); }
    else if (isActive() && st.phase !== 'paused') safeSetLed(currentPhaseLed());
    if (isActive()) notifyState();
  }
  async function stop({ postSummary = true, speakGoodbye = true } = {}) {
    if (!isActive()) { clearTimers(); return { ok: true, alreadyIdle: true, summary: st.lastSummary, state: getState() }; }
    const wasFocusPaused = st.focusPaused;
    sessionEpoch += 1;
    const stopEpoch = sessionEpoch;
    teardownTimersAndAborts(); flushFocusElapsed();
    const finalSnapshot = { ...getState(), questions: [...st.questions], postureStats: { good: st.goodSamples, total: st.totalSamples } };
    const summary = buildHomeworkParentSummary(finalSnapshot);
    st.lastSummary = summary;
    enterIdleState(); safeSetLed(LED.off); notifyState(null);
    if (speakGoodbye && !wasFocusPaused) {
      await safeSpeak({ text: '辛苦啦！今天真棒，已经把小结发给爸爸妈妈了。', emotion: 'happy', epoch: stopEpoch, allowWhenIdle: true });
    }
    if (postSummary && typeof postParentSummary === 'function') {
      try { await postParentSummary(summary, finalSnapshot); }
      catch (err) { logger?.warn?.('[homeworkBridge] postParentSummary failed:', err?.message || err); }
    }
    return { ok: true, summary, state: getState() };
  }
  function destroy() { sessionEpoch += 1; teardownTimersAndAborts(); enterIdleState(); }

  return {
    isActive, getState, getPromptHint, recordQuestion, setFocusPaused,
    start, recalibrate, pause, resume, startBreak, startNextFocus, runMonitorSample, stop, destroy,
  };
}
