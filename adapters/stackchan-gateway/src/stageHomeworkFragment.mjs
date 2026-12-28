export function renderStageHomeworkCss() {
  return `
.homework-stage {
  width: 100%; height: 100%; min-width: 0; overflow-y: auto; overflow-x: hidden;
  display: flex; flex-direction: column; justify-content: space-between; gap: 14px; padding: 18px 22px;
}
.hw-header {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; width: 100%; min-width: 0;
}
.hw-badges { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; max-width: 100%; }
.hw-phase-pill, .hw-mode-pill {
  display: inline-flex; align-items: center; min-height: 28px; padding: 4px 12px; border-radius: 999px;
  font-size: 13px; font-weight: 700; white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis;
  border: 1px solid var(--border); background: var(--surface-strong); color: var(--text);
}
.hw-phase-pill.is-focus { background: rgba(34, 197, 94, 0.16); border-color: rgba(34, 197, 94, 0.45); color: var(--ok); }
.hw-phase-pill.is-break { background: rgba(56, 189, 248, 0.16); border-color: rgba(56, 189, 248, 0.45); color: var(--accent); }
.hw-phase-pill.is-calibrating { background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.45); color: var(--warn); }
.hw-phase-pill.is-paused { background: rgba(148, 163, 184, 0.16); border-color: rgba(148, 163, 184, 0.4); color: var(--muted); }
.hw-mode-pill { font-size: 12.5px; font-weight: 600; color: var(--muted); }
.hw-hero {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  text-align: center; gap: 12px; padding: 6px 0; width: 100%; min-width: 0;
}
.hw-timer {
  font-size: clamp(48px, 12vw, 108px); font-variant-numeric: tabular-nums; font-weight: 800;
  line-height: 1.05; letter-spacing: 0.04em; color: var(--text);
}
.hw-banner {
  max-width: 720px; width: 100%; padding: 12px 18px; border-radius: var(--radius);
  border: 1px solid var(--border); background: var(--surface-strong);
  font-size: clamp(15px, 2.2vw, 21px); font-weight: 600; line-height: 1.45; word-break: break-word; color: var(--text);
}
.hw-banner.tone-good { background: rgba(34, 197, 94, 0.14); border-color: rgba(34, 197, 94, 0.42); color: #bbf7d0; }
.hw-banner.tone-warn { background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.48); color: #fde68a; }
.hw-banner.tone-info { background: rgba(56, 189, 248, 0.14); border-color: rgba(56, 189, 248, 0.42); color: #bae6fd; }
.hw-banner.tone-celebrate { background: rgba(245, 158, 11, 0.22); border-color: rgba(251, 191, 36, 0.6); color: #fef08a; }
.hw-stats-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; width: 100%; min-width: 0; }
.hw-stat-card {
  display: flex; flex-direction: column; gap: 6px; padding: 12px 14px;
  border-radius: var(--radius); background: var(--surface-strong); border: 1px solid var(--border); min-width: 0;
}
.hw-stat-label { font-size: 12.5px; color: var(--muted); font-weight: 600; }
.hw-stat-val { font-size: clamp(13.5px, 1.8vw, 16px); color: var(--text); font-weight: 600; line-height: 1.45; word-break: break-word; }
.hw-stars-bar { font-size: clamp(15px, 2.2vw, 20px); font-weight: 700; color: var(--warn); line-height: 1.35; word-break: break-word; }
.hw-trend-wrap {
  display: flex; flex-direction: column; gap: 8px; padding: 10px 14px;
  border-radius: var(--radius); background: var(--surface); border: 1px solid var(--border); width: 100%; min-width: 0;
}
.hw-trend-label { font-size: 12px; color: var(--muted); font-weight: 600; }
.hw-trend-dots { display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; }
.hw-trend-dot { flex: 1 1 0; min-width: 0; height: 12px; border-radius: 999px; background: var(--border); }
.hw-trend-dot.st-focused { background: var(--ok); }
.hw-trend-dot.st-slouching { background: var(--warn); }
.hw-trend-dot.st-away { background: var(--muted); }
.hw-trend-dot.st-distracted { background: var(--danger); }
.hw-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; width: 100%; min-width: 0; }
.hw-ctrl-btn {
  min-height: 38px; padding: 8px 16px; border-radius: 999px; border: 1px solid var(--border);
  background: var(--surface-strong); color: var(--text); font-size: 14px; font-weight: 600;
  cursor: pointer; white-space: nowrap; transition: border-color 0.15s ease, transform 0.1s ease;
}
.hw-ctrl-btn:hover { border-color: var(--accent); color: var(--accent); }
.hw-ctrl-btn:active { transform: scale(0.97); }
.hw-ctrl-btn.is-primary { background: rgba(56, 189, 248, 0.2); border-color: var(--accent); color: var(--accent); }
.hw-ctrl-btn.is-danger { border-color: rgba(239, 68, 68, 0.5); color: #fca5a5; }
.hw-ctrl-btn.is-danger:hover { border-color: var(--danger); color: #fecaca; }
@media (max-width: 520px) {
  .homework-stage { padding: 12px; gap: 10px; }
  .hw-hero { gap: 8px; padding: 4px 0; }
  .hw-banner { padding: 10px 12px; font-size: 14px; }
  .hw-stats-row { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .hw-stat-card { padding: 10px 12px; }
  .hw-trend-wrap { padding: 8px 10px; }
  .hw-trend-dots { gap: 4px; }
  .hw-ctrl-btn { min-height: 38px; padding: 7px 13px; font-size: 13px; }
}
`;
}

export function renderStageHomeworkJs() {
  return `
  const HW_PHASE_META = {
    calibrating: { label: '坐姿标定中', cls: 'is-calibrating', hint: '请保持端正坐姿，正在标定参考姿势…' },
    focus: { label: '专注写作业', cls: 'is-focus', hint: '专注进行中，保持端正坐姿哦' },
    break: { label: '休息一下', cls: 'is-break', hint: '休息一下，眺望远方放松眼睛吧' },
    paused: { label: '已暂停', cls: 'is-paused', hint: '已暂停，准备好后点击继续专注' },
  };
  const HW_TONES = { good: 'tone-good', warn: 'tone-warn', info: 'tone-info', celebrate: 'tone-celebrate' };
  const HW_POSTURE_META = {
    focused: { cls: 'st-focused', label: '专注' },
    slouching: { cls: 'st-slouching', label: '低头趴桌' },
    away: { cls: 'st-away', label: '离座' },
    distracted: { cls: 'st-distracted', label: '分心' },
  };

  function resolveHomeworkDetectorLabel(hw) {
    const raw = String((hw && (hw.detectionMode || hw.detectorMode || hw.visionMode || hw.monitorMode)) || '').trim();
    const key = raw.toLowerCase();
    if (!key || key === 'timer' || key === 'timer_only' || key === 'pomodoro' || key === 'none' || key === 'off') return '番茄钟';
    if (key === 'onnx' || key === 'onnx+vlm' || key === 'hybrid' || key === 'local_onnx' || key === 'local-onnx') return '本地 ONNX 守护';
    if (key === 'vlm' || key === 'vlm_only' || key === 'vision' || key === 'camera' || key === 'cloud_vlm') return '视觉守护';
    return raw;
  }

  function formatHomeworkClock(hw) {
    if (!hw) return '00:00';
    let ms = 0;
    const phaseEndsAt = Number(hw.phaseEndsAt);
    const remainingMs = Number(hw.remainingMs);
    if ((hw.phase === 'focus' || hw.phase === 'break') && Number.isFinite(phaseEndsAt) && phaseEndsAt > 0) {
      ms = Math.max(0, phaseEndsAt - Date.now());
    } else if (Number.isFinite(remainingMs)) {
      ms = Math.max(0, remainingMs);
    } else if (hw.phase === 'calibrating') {
      return '--:--';
    }
    const totalSec = Math.ceil(ms / 1000);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
  }

  function renderHomework() {
    const hw = currentState.homework;
    if (!hw) return renderIdle();
    const phase = String(hw.phase || 'focus');
    const phaseMeta = HW_PHASE_META[phase] || HW_PHASE_META.focus;
    const wrap = el('div', 'homework-stage');

    const header = el('div', 'hw-header');
    const leftBadges = el('div', 'hw-badges');
    leftBadges.appendChild(el('span', 'hw-phase-pill ' + phaseMeta.cls, phaseMeta.label));
    if (hw.subject) leftBadges.appendChild(el('span', 'hw-mode-pill', String(hw.subject)));
    const rightBadges = el('div', 'hw-badges');
    rightBadges.appendChild(el('span', 'hw-mode-pill', resolveHomeworkDetectorLabel(hw)));
    header.append(leftBadges, rightBadges);
    wrap.appendChild(header);

    const hero = el('div', 'hw-hero');
    hwTimerEl = el('div', 'hw-timer', formatHomeworkClock(hw));
    const toneCls = HW_TONES[String(hw.bannerTone || 'info')] || 'tone-info';
    const bannerText = String(hw.bannerText || '').trim() || phaseMeta.hint;
    hero.append(hwTimerEl, el('div', 'hw-banner ' + toneCls, bannerText));
    wrap.appendChild(hero);

    const statsRow = el('div', 'hw-stats-row');
    const stars = Math.max(0, Math.floor(Number(hw.stars) || 0));
    const pomodoros = Math.max(0, Math.floor(Number(hw.pomodorosCompleted ?? hw.completedPomodoros ?? hw.pomodoros ?? (hw.stats && hw.stats.pomodorosCompleted) ?? 0) || 0));
    const starsText = (stars > 0 ? ('🌸 '.repeat(Math.min(stars, 8)) + (stars > 8 ? '×' + stars : '')).trim() : '') || '冲刺第 1 朵小红花';
    const starsCard = el('div', 'hw-stat-card');
    starsCard.append(
      el('div', 'hw-stat-label', '本轮小红花奖励'),
      el('div', 'hw-stars-bar', starsText),
      el('div', 'hw-stat-val', '已完成 ' + pomodoros + ' 个番茄钟'),
    );

    const rc = hw.reminderCounts && typeof hw.reminderCounts === 'object' ? hw.reminderCounts : null;
    const postureRem = Math.max(0, Math.floor(Number((rc && rc.slouching !== undefined ? rc.slouching : undefined) ?? hw.postureReminders ?? hw.postureAlerts ?? (hw.stats && hw.stats.postureReminders) ?? 0) || 0));
    const focusRem = Math.max(0, Math.floor(Number((rc ? (Number(rc.distracted || 0) + Number(rc.away || 0)) : undefined) ?? hw.focusReminders ?? hw.distractionReminders ?? (hw.stats && hw.stats.focusReminders) ?? 0) || 0));
    const qaCount = Math.max(0, Math.floor(Number(hw.questionsCount ?? hw.qaCount ?? hw.questionsAsked ?? (hw.stats && hw.stats.qaCount) ?? 0) || 0));
    const remCard = el('div', 'hw-stat-card');
    remCard.append(
      el('div', 'hw-stat-label', '守护与问答统计'),
      el('div', 'hw-stat-val', '坐姿提醒 ' + postureRem + ' · 专注提醒 ' + focusRem + ' · 提问 ' + qaCount + ' 次'),
    );
    statsRow.append(starsCard, remCard);
    wrap.appendChild(statsRow);

    if (Array.isArray(hw.postureHistory) && hw.postureHistory.length > 0) {
      const trendWrap = el('div', 'hw-trend-wrap');
      trendWrap.appendChild(el('div', 'hw-trend-label', '实时坐姿趋势'));
      const dots = el('div', 'hw-trend-dots');
      hw.postureHistory.slice(-12).forEach((item) => {
        const stKey = typeof item === 'string' ? item : String((item && item.status) || '');
        const info = HW_POSTURE_META[stKey];
        const dot = el('span', 'hw-trend-dot' + (info ? ' ' + info.cls : ''));
        dot.title = info ? info.label : (stKey || '检测中');
        dot.setAttribute('aria-label', dot.title);
        dots.appendChild(dot);
      });
      trendWrap.appendChild(dots);
      wrap.appendChild(trendWrap);
    }

    const controls = el('div', 'hw-controls');
    const btnSets = {
      focus: [
        { label: '休息一下', action: 'break' },
        { label: '暂停', action: 'pause' },
        { label: '重新标定', action: 'calibrate' },
        { label: '写完啦', action: 'stop', cls: 'is-danger' },
      ],
      paused: [
        { label: '继续专注', action: 'resume', cls: 'is-primary' },
        { label: '休息一下', action: 'break' },
        { label: '写完啦', action: 'stop', cls: 'is-danger' },
      ],
      break: [
        { label: '开始下一轮', action: 'resume', cls: 'is-primary' },
        { label: '写完啦', action: 'stop', cls: 'is-danger' },
      ],
      calibrating: [
        { label: '取消退出', action: 'stop', cls: 'is-danger' },
      ],
    };
    (btnSets[phase] || btnSets.focus).forEach((cfg) => {
      const btn = el('button', 'hw-ctrl-btn' + (cfg.cls ? ' ' + cfg.cls : ''), cfg.label);
      btn.type = 'button';
      btn.addEventListener('click', () => sendHomeworkControl(cfg.action));
      controls.appendChild(btn);
    });
    wrap.appendChild(controls);
    stageMain.appendChild(wrap);
  }
`;
}
