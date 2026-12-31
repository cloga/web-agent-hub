import { isPartialFlicker } from './asrTelemetry.mjs';

export function stitchTranscripts(parts) {
  let text = '';
  for (const part of parts) {
    let next = String(part ?? '').trim();
    if (/[。.！!？?]$/u.test(text) && /^[。.！!？?]/u.test(next)
      && (text.at(-1) === next[0] || (/[。.]$/u.test(text) && /^[。.]/u.test(next)))) {
      next = next.slice(1).trimStart();
    }
    if (/[a-z0-9][.!?,;:]?$/i.test(text) && /^[a-z0-9]/i.test(next)) text += ' ';
    text += next;
  }
  return text;
}

// IDs, edit windows and audio timestamps are scoped to one upstream session.
export function createVolcengineAsrSegments({ sampleRate, channels, smart }) {
  const frameBytes = channels * 2;
  const bytesAt = (ms) => Math.round(ms * sampleRate / 1000) * frameBytes;
  const items = new Map();
  const windows = new Map();
  const manualEnds = [];
  const chunks = [];
  let bytes = 0;
  let retainedFrom = 0;
  let finalizedEnd = 0;
  let anonymous;
  let partialsCount = 0;
  let partialFlickerCount = 0;

  function itemFor(id) {
    if (!items.has(id)) items.set(id, { id });
    return items.get(id);
  }

  function ordered() {
    const result = [], seen = new Set();
    for (const item of items.values()) {
      const chain = [];
      let node = item;
      while (node && !seen.has(node)) {
        seen.add(node);
        chain.push(node);
        node = items.get(node.previous);
      }
      result.push(...chain.reverse());
    }
    return result;
  }

  function releasePrefix() {
    let end = 0;
    const list = ordered();
    for (const [i, item] of list.entries()) {
      if ((!item.final && !item.edited) || (item.previous && !items.has(item.previous))) break;
      end = manualEnds[i] ?? item.stop ?? list[i + 1]?.start ?? item.end;
    }
    while (chunks.length && retainedFrom + chunks[0].length <= end) retainedFrom += chunks.shift().length;
  }

  function observe(msg) {
    const { type } = msg;
    if (type === 'conversation.transcript_edit.completed') {
      const text = String(msg.text ?? '').trim();
      if (!smart || !text) return false;
      const index = Number.isInteger(msg.window_index) ? msg.window_index : windows.size;
      const sources = Array.isArray(msg.source_item_ids) && msg.source_item_ids.length
        ? msg.source_item_ids.map(itemFor)
        : ordered().filter((item) => item.final && !item.edited);
      if (!sources.length) sources.push(itemFor(Symbol()));
      for (const item of sources) {
        item.edited = true;
        item.partial = '';
        item.end ??= bytes;
        finalizedEnd = Math.max(finalizedEnd, item.end);
      }
      windows.set(msg.window_id ?? index, { index, sources, text });
      releasePrefix();
      return true;
    }
    const isPartial = type === 'conversation.item.input_audio_transcription.partial';
    const isFinal = type === 'conversation.item.input_audio_transcription.completed';
    const id = msg.item_id || msg.item?.id;
    if (!id && !isPartial && !isFinal) return false;
    const item = itemFor(id || (anonymous ??= Symbol()));
    if (msg.previous_item_id !== undefined) item.previous = msg.previous_item_id;
    if (type === 'input_audio_buffer.speech_started' && Number.isFinite(msg.audio_start_ms)) {
      item.start = Math.max(0, Math.min(bytes, bytesAt(msg.audio_start_ms)));
    }
    if (type === 'input_audio_buffer.speech_stopped' && Number.isFinite(msg.audio_end_ms)) {
      item.stop = Math.max(0, Math.min(bytes, bytesAt(msg.audio_end_ms)));
      item.stoppedAt = bytes;
      item.end = item.stop;
    }
    if (type === 'input_audio_buffer.committed') {
      item.committed = true;
      item.end ??= bytes;
    }
    if (isPartial && !item.final && !item.edited) {
      const partial = String(msg.partial_transcript ?? msg.transcript ?? '').trim();
      if (!partial) return false;
      if (isPartialFlicker(item.partial, partial)) partialFlickerCount++;
      partialsCount++;
      item.partial = partial;
      return true;
    }
    if (isFinal && !item.final) {
      if (!id) anonymous = undefined;
      item.partial = '';
      item.final = true;
      item.text = String(msg.transcript ?? '').trim();
      item.end ??= bytes;
      finalizedEnd = Math.max(finalizedEnd, item.end);
      releasePrefix();
      return true;
    }
    return false;
  }

  function render(live = false) {
    const list = ordered();
    const edits = [...windows.values()].sort((a, b) => a.index - b.index);
    const anchors = new Set(edits.map((edit) => edit.sources[0]));
    const parts = [];
    let cursor = 0;
    for (const item of list) {
      if (anchors.has(item)) parts.push(edits[cursor++].text);
      if (!item.edited) parts.push(item.text || item.recoveredText || (live && item.partial) || '');
    }
    return stitchTranscripts(parts);
  }

  function append(pcm) {
    bytes += pcm.length;
    chunks.push(pcm);
    // Bound retained PCM even for manual listening with no local endpoint.
    while (bytes - retainedFrom > bytesAt(65000)) retainedFrom += chunks.shift().length;
  }

  // Manual commits delimit exact byte ranges even when their ACKs arrive late.
  // For VAD prefer the provider's audio offsets over the time a final arrived.
  function missingAudio(failed) {
    const list = ordered();
    const gaps = [];
    let start = 0;
    for (let i = 0; i < Math.max(list.length, manualEnds.length); i++) {
      const item = list[i] ?? itemFor(Symbol());
      const end = Math.max(start, manualEnds[i] ?? item.stop ?? list[i + 1]?.start ?? item.end ?? bytes);
      if (!item.final && !item.edited && (failed || item.committed || manualEnds[i] != null)) {
        gaps.push({ item, start: Math.max(start, item.start ?? 0), end });
      }
      start = end;
    }
    // A VAD stop can be reported after its trailing silence. That silence is
    // not another failed utterance unless more input has since arrived.
    if (failed && start < bytes && list.at(-1)?.stoppedAt !== bytes) {
      gaps.push({ item: itemFor(Symbol()), start, end: bytes });
    }
    const available = gaps.filter((gap) => gap.start >= retainedFrom && gap.start < gap.end);
    if (available.length) {
      const pcm = Buffer.concat(chunks);
      for (const gap of available) gap.pcm = pcm.subarray(gap.start - retainedFrom, gap.end - retainedFrom);
    }
    chunks.length = 0;
    return available;
  }

  return {
    append, observe, render, missingAudio,
    commit() { manualEnds.push(bytes); },
    get bytes() { return bytes; },
    get uncommittedBytes() { return bytes - (manualEnds.at(-1) ?? finalizedEnd); },
    get lastPartial() { return ordered().findLast((item) => item.partial)?.partial || ''; },
    get count() { return ordered().filter((item) => item.edited || (item.final && item.text)).length; },
    get stitchMode() { return windows.size ? 'smart' : [...items.keys()].some((id) => typeof id === 'string') ? 'items' : 'arrival'; },
    get partialsCount() { return partialsCount; },
    get partialFlickerCount() { return partialFlickerCount; },
  };
}
