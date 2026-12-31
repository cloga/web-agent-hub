export const MUSIC_SOURCE_LABELS = Object.freeze({
  netease: '网易云音乐',
  bilibili: '哔哩哔哩',
  youtube: 'YouTube',
  ytdlp: '在线音频',
  local: '本地音乐',
  url: '网络音频',
});

export function resolveMusicSourceKey(track) {
  if (!track || typeof track !== 'object') return 'url';
  const platform = String(track.sourcePlatform || '').trim().toLowerCase();
  if (platform && MUSIC_SOURCE_LABELS[platform]) return platform;
  const src = String(track.source || '').trim().toLowerCase();
  if (src && MUSIC_SOURCE_LABELS[src]) return src;
  return track.kind === 'local' ? 'local' : 'url';
}

export function resolveMusicSourceLabel(track) {
  return MUSIC_SOURCE_LABELS[resolveMusicSourceKey(track)] || '在线音频';
}

export function formatMusicScreenBanner(track) {
  if (!track || typeof track !== 'object') return '♪ 音乐播放中';
  const title = String(track.title || track.name || '未知曲目').trim();
  const artists = String(track.artists || '').trim();
  const srcLabel = resolveMusicSourceLabel(track);
  const shortSrc = srcLabel === '网易云音乐' ? '网易云' : srcLabel === '哔哩哔哩' ? 'B站' : srcLabel;
  const main = artists && !title.includes(artists) ? `${title} · ${artists}` : title;
  return `♪ ${main} [${shortSrc}]`.slice(0, 76);
}

export function renderStageMusicCss() {
  return `
.music-stage {
  width: 100%; height: 100%; min-width: 0; overflow-y: auto; overflow-x: hidden;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 20px; padding: 24px 28px;
  background: radial-gradient(circle at 30% 25%, rgba(56, 189, 248, 0.14), transparent 55%),
              radial-gradient(circle at 75% 78%, rgba(168, 85, 247, 0.12), transparent 55%);
}
.music-card {
  display: flex; align-items: center; justify-content: center; gap: 32px;
  width: 100%; max-width: 780px; padding: 28px 32px; border-radius: 24px;
  background: rgba(15, 23, 42, 0.86); border: 1px solid rgba(148, 163, 184, 0.22);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.42);
}
.music-disc-wrap {
  position: relative; flex: 0 0 auto; width: clamp(140px, 22vw, 200px); height: clamp(140px, 22vw, 200px);
  display: flex; align-items: center; justify-content: center;
}
.music-disc {
  width: 100%; height: 100%; border-radius: 50%;
  background:
    radial-gradient(circle at center, #0f172a 0 16%, var(--accent) 16.5% 19%, #111827 19.5% 36%,
      #1e293b 36.5% 37.5%, #0b1120 38% 54%, #1e293b 54.5% 55.5%, #090d16 56% 74%, #1e293b 74.5% 75.5%, #05080f 76% 100%);
  border: 3px solid rgba(56, 189, 248, 0.35);
  box-shadow: 0 0 36px rgba(56, 189, 248, 0.18), inset 0 0 24px rgba(0, 0, 0, 0.65);
  display: flex; align-items: center; justify-content: center;
  animation: music-spin 12s linear infinite;
}
.music-stage.is-paused .music-disc { animation-play-state: paused; opacity: 0.78; }
.music-disc-core {
  width: 34%; height: 34%; border-radius: 50%;
  background: linear-gradient(135deg, rgba(56, 189, 248, 0.9), rgba(99, 102, 241, 0.9));
  border: 3px solid #0b1120; display: flex; align-items: center; justify-content: center;
  color: #fff; font-size: clamp(18px, 3vw, 26px); font-weight: 800;
}
.music-meta {
  flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; gap: 12px;
}
.music-badges { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.music-source-pill, .music-state-pill {
  display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; border-radius: 999px;
  font-size: 12.5px; font-weight: 700; white-space: nowrap;
}
.music-source-pill {
  background: rgba(239, 68, 68, 0.16); border: 1px solid rgba(239, 68, 68, 0.42); color: #fca5a5;
}
.music-source-pill.src-bilibili { background: rgba(56, 189, 248, 0.16); border-color: rgba(56, 189, 248, 0.45); color: #7dd3fc; }
.music-source-pill.src-youtube { background: rgba(239, 68, 68, 0.2); border-color: rgba(248, 113, 113, 0.5); color: #fecaca; }
.music-source-pill.src-local, .music-source-pill.src-url, .music-source-pill.src-ytdlp {
  background: rgba(148, 163, 184, 0.16); border-color: rgba(148, 163, 184, 0.35); color: var(--text);
}
.music-state-pill {
  background: rgba(34, 197, 94, 0.16); border: 1px solid rgba(34, 197, 94, 0.42); color: #86efac;
}
.music-stage.is-paused .music-state-pill {
  background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.45); color: #fde68a;
}
.music-eq { display: inline-flex; align-items: flex-end; gap: 2.5px; height: 13px; }
.music-eq i {
  display: block; width: 2.5px; height: 5px; border-radius: 2px; background: currentColor;
  animation: music-eq-bar 0.9s ease-in-out infinite alternate;
}
.music-eq i:nth-child(2) { animation-delay: 0.18s; }
.music-eq i:nth-child(3) { animation-delay: 0.36s; }
.music-eq i:nth-child(4) { animation-delay: 0.54s; }
.music-stage.is-paused .music-eq i { animation: none; height: 4px; opacity: 0.6; }
.music-title {
  font-size: clamp(22px, 3.4vw, 34px); font-weight: 800; line-height: 1.25; color: var(--text);
  overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  word-break: break-word;
}
.music-artist {
  font-size: clamp(14px, 2vw, 18px); font-weight: 600; color: var(--accent);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.music-album {
  font-size: 13.5px; color: var(--muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.music-progress-wrap { display: flex; flex-direction: column; gap: 6px; width: 100%; margin-top: 4px; }
.music-progress-track {
  width: 100%; height: 6px; border-radius: 999px; background: rgba(148, 163, 184, 0.2); overflow: hidden;
}
.music-progress-fill {
  height: 100%; width: 0%; border-radius: 999px;
  background: linear-gradient(90deg, var(--accent), #818cf8);
  transition: width 0.35s linear;
}
.music-progress-fill.is-indeterminate { width: 38%; animation: music-slide 2.4s ease-in-out infinite; }
.music-time-row {
  display: flex; align-items: center; justify-content: space-between;
  font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums;
}
.music-controls {
  display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-top: 4px;
}
.music-ctrl-btn {
  min-height: 40px; padding: 8px 16px; border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.32); background: rgba(30, 41, 59, 0.85);
  color: var(--text); font-size: 14px; font-weight: 600; cursor: pointer;
  transition: border-color 0.15s ease, transform 0.1s ease, background 0.15s ease;
}
.music-ctrl-btn:hover { border-color: var(--accent); color: var(--accent); }
.music-ctrl-btn:active { transform: scale(0.96); }
.music-ctrl-btn.is-primary { background: rgba(56, 189, 248, 0.2); border-color: var(--accent); color: #e0f2fe; }
.music-ctrl-btn.is-danger { border-color: rgba(239, 68, 68, 0.45); color: #fca5a5; }
@keyframes music-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes music-eq-bar { 0% { height: 4px; } 100% { height: 13px; } }
@keyframes music-slide { 0% { transform: translateX(-100%); } 100% { transform: translateX(300%); } }
@media (prefers-reduced-motion: reduce) {
  .music-disc, .music-eq i, .music-progress-fill.is-indeterminate { animation: none; }
}
@media (max-width: 640px) {
  .music-stage { padding: 14px; }
  .music-card { flex-direction: column; text-align: center; gap: 18px; padding: 20px 18px; }
  .music-badges, .music-controls { justify-content: center; }
  .music-disc-wrap { width: 132px; height: 132px; }
}
`;
}

export function renderStageMusicJs() {
  return `
  let musicProgressEl = null;
  let musicElapsedEl = null;
  let musicDurationEl = null;
  const MUSIC_SOURCE_TEXT = {
    netease: '网易云音乐', bilibili: '哔哩哔哩', youtube: 'YouTube',
    ytdlp: '在线音频', local: '本地音乐', url: '网络音频',
  };
  function formatMusicClock(ms) {
    const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }
  function sendMusicControl(action) {
    if (!ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: 'stage.music_control', action }));
  }
  function updateMusicClock() {
    const m = currentState.music;
    if (currentState.kind !== 'music' || !m || !musicElapsedEl) return;
    const baseMs = Math.max(0, Number(m.positionMs) || 0);
    const elapsedMs = m.state === 'playing' && m.updatedAt
      ? baseMs + Math.max(0, Date.now() - Number(m.updatedAt))
      : baseMs;
    const durMs = Math.max(0, Number(m.track && m.track.durationMs) || 0);
    const clampedMs = durMs > 0 ? Math.min(durMs, elapsedMs) : elapsedMs;
    musicElapsedEl.textContent = formatMusicClock(clampedMs);
    if (musicDurationEl) musicDurationEl.textContent = durMs > 0 ? formatMusicClock(durMs) : '直播 / 未知时长';
    if (musicProgressEl) {
      if (durMs > 0) {
        musicProgressEl.classList.remove('is-indeterminate');
        musicProgressEl.style.width = Math.min(100, Math.max(0, (clampedMs / durMs) * 100)).toFixed(1) + '%';
      } else {
        musicProgressEl.style.width = '';
        musicProgressEl.classList.toggle('is-indeterminate', m.state === 'playing');
      }
    }
  }
  function renderMusic() {
    const m = currentState.music;
    if (!m || !m.track) { renderIdle(); return; }
    const isPlaying = m.state === 'playing';
    const isFocusPaused = m.state === 'paused_by_focus';
    const wrap = el('div', 'music-stage' + (isPlaying ? '' : ' is-paused'));
    const card = el('div', 'music-card');

    const discWrap = el('div', 'music-disc-wrap');
    const disc = el('div', 'music-disc');
    disc.appendChild(el('div', 'music-disc-core', '♪'));
    discWrap.appendChild(disc);

    const meta = el('div', 'music-meta');
    const badges = el('div', 'music-badges');
    const srcKey = String(m.track.sourcePlatform || m.track.source || (m.track.kind === 'local' ? 'local' : 'url')).toLowerCase();
    const srcText = MUSIC_SOURCE_TEXT[srcKey] || '在线音频';
    badges.appendChild(el('span', 'music-source-pill src-' + srcKey, srcText));

    const statePill = el('span', 'music-state-pill');
    const eq = el('span', 'music-eq');
    for (let i = 0; i < 4; i += 1) eq.appendChild(document.createElement('i'));
    statePill.appendChild(eq);
    statePill.appendChild(document.createTextNode(isPlaying ? '正在播放' : (isFocusPaused ? '对话打断 · 已暂停' : '已暂停')));
    badges.appendChild(statePill);
    meta.appendChild(badges);

    meta.appendChild(el('div', 'music-title', m.track.title || m.track.name || '未知曲目'));
    const artistText = m.track.artists ? ('歌手：' + m.track.artists) : (m.track.kind === 'local' ? '本地曲库' : '来源：' + srcText);
    meta.appendChild(el('div', 'music-artist', artistText));
    if (m.track.album) meta.appendChild(el('div', 'music-album', '专辑：' + m.track.album));

    const progWrap = el('div', 'music-progress-wrap');
    const progTrack = el('div', 'music-progress-track');
    musicProgressEl = el('div', 'music-progress-fill');
    progTrack.appendChild(musicProgressEl);
    const timeRow = el('div', 'music-time-row');
    musicElapsedEl = el('span', '', '00:00');
    musicDurationEl = el('span', '', '');
    timeRow.append(musicElapsedEl, musicDurationEl);
    progWrap.append(progTrack, timeRow);
    meta.appendChild(progWrap);

    const ctrls = el('div', 'music-controls');
    const mkBtn = (text, action, cls) => {
      const b = el('button', 'music-ctrl-btn' + (cls ? ' ' + cls : ''), text);
      b.type = 'button';
      b.addEventListener('click', () => sendMusicControl(action));
      return b;
    };
    ctrls.append(
      mkBtn('上一首', 'prev', ''),
      mkBtn(isPlaying ? '暂停' : '继续播放', isPlaying ? 'pause' : 'resume', 'is-primary'),
      mkBtn('下一首', 'next', ''),
      mkBtn('停止', 'stop', 'is-danger'),
    );
    meta.appendChild(ctrls);

    card.append(discWrap, meta);
    wrap.appendChild(card);
    stageMain.appendChild(wrap);
    updateMusicClock();
  }
`;
}
