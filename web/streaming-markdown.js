(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StreamingMarkdown = factory();
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_MAX_HEAD_CHUNK_CHARS = 2000;
  const REFERENCE_LINK_DEF_RE = /^ {0,3}\[[^\]\n]+\]:[ \t]*\S/m;
  const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

  function matchFenceOpen(line) {
    const match = FENCE_OPEN_RE.exec(String(line || ''));
    if (!match) return null;
    if (match[2][0] === '`' && match[3].includes('`')) return null;
    return {
      char: match[2][0],
      len: match[2].length,
      closeRe: new RegExp(`^ {0,3}${match[2][0]}{${match[2].length},}\\s*$`),
    };
  }

  /**
   * Splits growing streaming Markdown into sealed head chunks (each bounded around
   * `maxHeadChunkChars`) and an active tail block. Only closed top-level blocks enter
   * `headChunks`; open fences, trailing blocks, and reference-link documents stay safe.
   */
  function splitStreamingMarkdown(rawText, { maxHeadChunkChars = DEFAULT_MAX_HEAD_CHUNK_CHARS } = {}) {
    const normalized = String(rawText || '').replace(/\r\n/g, '\n');
    if (!normalized) {
      return { headChunks: [], tail: '', fallbackFull: false };
    }
    if (REFERENCE_LINK_DEF_RE.test(normalized)) {
      return { headChunks: [], tail: normalized, fallbackFull: true };
    }

    const limit = Math.max(200, Number(maxHeadChunkChars) || DEFAULT_MAX_HEAD_CHUNK_CHARS);
    const lines = normalized.split('\n');
    const completedBlocks = [];
    let blockStart = 0;
    let activeFence = null;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (activeFence) {
        if (activeFence.closeRe.test(line)) {
          activeFence = null;
          // Only seal a closed fence if a subsequent line exists (ensuring line completion).
          if (i < lines.length - 1) {
            const blockText = lines.slice(blockStart, i + 1).join('\n');
            if (blockText.trim()) completedBlocks.push(blockText);
            blockStart = i + 1;
          }
        }
        continue;
      }

      const fence = matchFenceOpen(line);
      if (fence) {
        if (i > blockStart) {
          const priorText = lines.slice(blockStart, i).join('\n');
          if (priorText.trim()) completedBlocks.push(priorText);
          blockStart = i;
        }
        activeFence = fence;
        continue;
      }

      // Blank line terminates the preceding block once we know the blank line itself is complete
      // (i.e., another line follows it, or it is followed by trailing content).
      if (!line.trim() && i < lines.length - 1) {
        const blockText = lines.slice(blockStart, i).join('\n');
        if (blockText.trim()) completedBlocks.push(blockText);
        blockStart = i + 1;
      }
    }

    // Keep the final block (even if preceded by a blank line) in `tail` so setext headings,
    // list continuations, tables, and the actively streaming line render identically to full pass.
    const tail = lines.slice(blockStart).join('\n');

    if (completedBlocks.length === 0) {
      return { headChunks: [], tail: normalized, fallbackFull: false };
    }

    const headChunks = [];
    let current = '';
    for (const block of completedBlocks) {
      if (!current) {
        current = block;
      } else if (current.length + 2 + block.length <= limit) {
        current = `${current}\n\n${block}`;
      } else {
        headChunks.push(current);
        current = block;
      }
    }
    if (current) headChunks.push(current);

    return { headChunks, tail, fallbackFull: false };
  }

  /**
   * Incrementally renders streaming Markdown into `container` using sealed head wrappers
   * and a single mutable tail wrapper. Unchanged sealed head chunks skip re-parsing and DOM rebuilds.
   */
  function renderStreamingMarkdownToElement(container, rawText, renderBlockFn, options = {}) {
    if (!container || typeof renderBlockFn !== 'function') return;
    const { headChunks, tail, fallbackFull } = splitStreamingMarkdown(rawText, options);

    if (fallbackFull || headChunks.length === 0) {
      container._mdHeadChunks = null;
      container._mdTailText = null;
      renderBlockFn(container, String(rawText || ''));
      return;
    }

    const prevHeads = Array.isArray(container._mdHeadChunks) ? container._mdHeadChunks : null;
    if (!prevHeads) {
      container.textContent = '';
    }

    const nextHeads = [];
    const existingChildren = Array.from(container.children || []);
    let tailEl = existingChildren.find((el) => el && el.dataset && el.dataset.mdStreamTail === '1') || null;
    const headEls = existingChildren.filter((el) => el && el.dataset && el.dataset.mdStreamHead === '1');

    // Remove surplus head containers if text shrank/reset
    while (headEls.length > headChunks.length) {
      const stale = headEls.pop();
      stale.remove();
    }

    for (let idx = 0; idx < headChunks.length; idx += 1) {
      const chunkText = headChunks[idx];
      let headEl = headEls[idx];
      if (!headEl) {
        headEl = document.createElement('div');
        headEl.className = 'md-stream-head';
        headEl.dataset.mdStreamHead = '1';
        headEl.dataset.mdHeadIdx = String(idx);
        if (tailEl) {
          container.insertBefore(headEl, tailEl);
        } else {
          container.appendChild(headEl);
        }
        headEls.push(headEl);
      }
      if (!prevHeads || prevHeads[idx] !== chunkText) {
        renderBlockFn(headEl, chunkText);
      }
      nextHeads.push(chunkText);
    }

    if (tail && tail.trim()) {
      if (!tailEl) {
        tailEl = document.createElement('div');
        tailEl.className = 'md-stream-tail';
        tailEl.dataset.mdStreamTail = '1';
        container.appendChild(tailEl);
      }
      if (container._mdTailText !== tail) {
        renderBlockFn(tailEl, tail);
        container._mdTailText = tail;
      }
    } else if (tailEl) {
      tailEl.remove();
      container._mdTailText = '';
    } else {
      container._mdTailText = '';
    }

    container._mdHeadChunks = nextHeads;
  }

  return {
    DEFAULT_MAX_HEAD_CHUNK_CHARS,
    splitStreamingMarkdown,
    renderStreamingMarkdownToElement,
  };
});
