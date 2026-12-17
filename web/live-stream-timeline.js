(function () {
  'use strict';

  const limit = 100;
  const genericHint = /^(?:正在思考(?:并规划下一步)?…|正在处理…|正在深度思考…|正在连接 Copilot 引擎…|正在加载会话上下文…|正在创建 Copilot 会话…|宿主机已收到，正在准备执行…|工具执行(?:结束|完成)，正在分析结果…|.+ 完成，正在分析结果…)$/;
  const lifecycleHint = /^(?:正在启动 Copilot CLI…|Copilot 引擎启动重试中…|原会话已失效，正在创建新 Copilot 会话…|已排队（当前队列 \d+ 条），将在本轮结束后自动执行…)$/;
  let panelId = 0;

  const clean = (text) => typeof text === 'string' ? text.trim() : '';
  const comparable = (text) => clean(text).replace(/\s+/g, ' ');

  function isEcho(label, source, maxLength = 400) {
    const text = comparable(label);
    const original = clean(source);
    return Boolean(text && (text === comparable(original)
      || (original.length > maxLength && text === comparable(original.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '')))));
  }

  function isAlertEcho(label, alert) {
    // The bridge collapses whitespace and bounds turn.tool labels to 160 characters.
    return isEcho(label, comparable(alert?.label), 160);
  }

  function appendNote(stream, raw, after, archiveEpoch = null) {
    const text = clean(raw);
    const notes = stream.timelineNotes || [];
    if (!text) return {};
    if (archiveEpoch !== null && notes.some((note) => note.archiveEpoch === archiveEpoch)) return {};
    const last = notes.at(-1);
    if (last && isEcho(last.text, text) && last.after === after
      && (archiveEpoch === null || last.archiveEpoch === null)) {
      if (archiveEpoch === null) return {};
      return { timelineNotes: [...notes.slice(0, -1), { ...last, text, archiveEpoch }] };
    }
    return {
      timelineNotes: [...notes.slice(1 - limit), {
        id: (last?.id || 0) + 1, text, after, archiveEpoch,
      }],
    };
  }

  function archive(stream, payload, nextEpoch, after) {
    const epoch = stream.textEpoch || 0;
    const authoritative = payload != null && Object.hasOwn(payload, 'archivedText');
    if (nextEpoch < epoch || (!authoritative && nextEpoch === epoch) || nextEpoch === 0) return {};
    if (nextEpoch === epoch) {
      if (payload.textEpoch !== epoch) return {};
      const current = stream.timelineNotes?.find((note) => note.archiveEpoch === epoch - 1);
      if (!current) return appendNote(stream, payload.archivedText, after, epoch - 1);
      if (!clean(payload.archivedText) || current.text === clean(payload.archivedText)) return {};
      return { timelineNotes: stream.timelineNotes.map((note) => note === current
        ? { ...note, text: clean(payload.archivedText) } : note) };
    }
    let patch = appendNote(stream, authoritative ? payload.archivedText : stream.text, after, epoch);
    // A reconnect snapshot can skip epochs. Its archived text belongs to the immediately preceding epoch.
    if (authoritative && nextEpoch > epoch + 1) {
      patch = appendNote(stream, stream.text, after, epoch);
      patch = { ...patch, ...appendNote({ ...stream, ...patch }, payload.archivedText, after, nextEpoch - 1) };
    }
    return patch;
  }

  function noteFromHint(stream, label, after) {
    const last = stream.timelineNotes?.at(-1);
    if (genericHint.test(label) || lifecycleHint.test(label) || /^运行预算(?:告警|熔断)：/.test(clean(label))
      || isEcho(label, stream.text) || isAlertEcho(label, stream?.runawayAlert)
      || (last?.archiveEpoch != null && isEcho(label, last.text))) return {};
    return appendNote(stream, label, after);
  }

  function entries(stream, count) {
    const notes = stream.timelineNotes || [];
    const tools = stream.tools || [];
    const rows = tools.map((step, index) => {
      const ordinal = step?.ordinal || count - tools.length + index + 1;
      return { key: `tool:${ordinal}`, after: ordinal, ordinal, step };
    });
    for (const note of notes) rows.push({ key: `note:${note.id}`, after: note.after, note });
    // A note follows tools already known at its boundary and precedes the next call.
    rows.sort((a, b) => a.after - b.after);
    return {
      rows: rows.slice(-limit),
      omitted: rows.length > limit || notes[0]?.id > 1 || count > tools.length,
    };
  }

  function normalizeAlert(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const label = clean(raw.label).slice(0, 240);
    if (!label) return null;
    return {
      code: clean(raw.code).slice(0, 64),
      severity: raw.severity === 'error' ? 'error' : 'warning',
      label,
    };
  }

  function patchAlert(stream, payload) {
    const next = normalizeAlert(payload?.runawayAlert);
    if (!next) return {};
    if (stream?.runawayAlert?.severity === 'error' && next.severity !== 'error') return {};
    return { runawayAlert: next };
  }

  function mergeAlerts(parts) {
    if (!Array.isArray(parts)) return {};
    let chosen = null;
    for (const part of parts) {
      const candidate = normalizeAlert(part?.runawayAlert);
      if (!candidate) continue;
      if (!chosen || candidate.severity === 'error' || chosen.severity !== 'error') chosen = candidate;
    }
    return chosen ? { runawayAlert: chosen } : {};
  }

  function createCard() {
    const card = document.createElement('section');
    card.className = 'live-process-card';
    const disclosure = document.createElement('details');
    disclosure.className = 'activity-trace';
    const summary = document.createElement('summary');
    const label = document.createElement('span');
    label.className = 'activity-trace-label';
    summary.appendChild(label);
    disclosure.appendChild(summary);
    const alert = document.createElement('div');
    alert.className = 'live-runaway-alert';
    alert.dataset.liveRunawayAlert = '1';
    alert.setAttribute('role', 'alert');
    alert.hidden = true;
    const panel = document.createElement('div');
    panel.className = 'live-progress-feed';
    panel.dataset.liveProgressFeed = '1';
    panel.id = `live-process-timeline-${++panelId}`;
    summary.setAttribute('aria-controls', panel.id);
    const body = document.createElement('div');
    body.className = 'live-process-body';
    const omitted = document.createElement('div');
    omitted.className = 'live-process-omitted';
    omitted.textContent = '部分步骤未保留或尚未同步';
    const list = document.createElement('ol');
    list.className = 'activity-trace-list';
    list.setAttribute('role', 'list');
    const current = document.createElement('div');
    body.append(omitted, list, current);
    panel.appendChild(body);
    card.append(disclosure, alert, panel);
    card._process = { disclosure, summary, label, alert, panel, list, current, omitted, nodes: new Map() };
    return card;
  }

  function updateCard(card, stream, { completed = false, hint = '', title, count, appendInline, renderTool }) {
    const process = card._process;
    const { disclosure, label, alert, panel, list, current, omitted, nodes } = process;
    const runaway = normalizeAlert(stream.runawayAlert);
    if (isEcho(hint, stream.text) || isAlertEcho(hint, runaway)) hint = '';
    const view = [stream.timelineNotes, stream.tools, completed, hint, title, count, runaway?.label || '', runaway?.severity || ''];
    if (process.view && view.every((value, index) => value === process.view[index])) return;
    process.view = view;
    if (disclosure.title !== title) disclosure.title = title;
    const heading = `${completed ? '处理完成' : '处理过程'} · ${title}`;
    if (label.textContent !== heading) label.textContent = heading;
    card.classList.toggle('is-completed', completed);
    if (runaway) {
      alert.hidden = false;
      alert.dataset.severity = runaway.severity;
      alert.classList.toggle('is-error', runaway.severity === 'error');
      if (alert.textContent !== runaway.label) alert.textContent = runaway.label;
    } else if (!alert.hidden) {
      alert.hidden = true;
      alert.textContent = '';
      alert.classList.remove('is-error');
      delete alert.dataset.severity;
    }
    const timeline = entries(stream, count);
    const scrollTop = list.scrollTop;
    const keep = new Set(timeline.rows.map((row) => row.key));
    for (const [key, node] of nodes) {
      if (keep.has(key)) continue;
      node.remove();
      nodes.delete(key);
    }
    const hasTime = (stream.tools || []).some((step) => step?.at != null);
    const active = hint && !completed ? timeline.rows.findLastIndex(({ step, note }) =>
      isEcho(hint, note?.text || (typeof step === 'string' ? step : step?.label))) : -1;
    const running = completed ? -1 : timeline.rows.findLastIndex(({ step }) => step?.status === 'running');
    let cursor = list.firstElementChild;
    timeline.rows.forEach((entry, index) => {
      let node = nodes.get(entry.key);
      if (!node) {
        node = document.createElement('li');
        nodes.set(entry.key, node);
      }
      if (entry.note) {
        node.classList.add('live-progress-note');
        node.classList.toggle('live-progress-current', index === active);
        if (node._text !== entry.note.text) {
          node.textContent = '';
          appendInline(node, entry.note.text);
          node._text = entry.note.text;
        }
      } else {
        renderTool(node, entry, hasTime);
      }
      node.toggleAttribute('data-process-preview', index >= timeline.rows.length - 2 || index === (running >= 0 ? running : active));
      if (node === cursor) cursor = cursor.nextElementSibling;
      else list.insertBefore(node, cursor);
    });
    // Older workers can echo the archived text as the current status. Show it only once.
    const currentText = active < 0 && !completed ? hint : '';
    if (current._text !== currentText) {
      current.textContent = '';
      appendInline(current, currentText);
      current._text = currentText;
    }
    current.hidden = !currentText;
    current.classList.toggle('live-progress-current', Boolean(currentText));
    omitted.hidden = !timeline.omitted;
    if (scrollTop && list.scrollTop !== scrollTop) list.scrollTo({ top: scrollTop, behavior: 'instant' });
    panel.inert = completed && !disclosure.open;
    disclosure.ontoggle = () => { panel.inert = card.classList.contains('is-completed') && !disclosure.open; };
  }

  window.LiveStreamTimeline = Object.freeze({
    archive, noteFromHint, entries, isAlertEcho, normalizeAlert, patchAlert, mergeAlerts, createCard, updateCard,
  });
})();
