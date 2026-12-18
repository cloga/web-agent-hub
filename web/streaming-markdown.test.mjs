import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  splitStreamingMarkdown,
  renderStreamingMarkdownToElement,
} = require('./streaming-markdown.js');

function makeElement(tagName = 'div') {
  const el = {
    tagName,
    className: '',
    dataset: {},
    children: [],
    parentNode: null,
    _text: '',
    get textContent() {
      return this._text + this.children.map((c) => c.textContent).join('');
    },
    set textContent(v) {
      this._text = String(v);
      for (const c of this.children) c.parentNode = null;
      this.children = [];
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx < 0) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
  };
  return el;
}

test('splitStreamingMarkdown keeps single growing paragraph in tail', () => {
  const res = splitStreamingMarkdown('Hello streaming world');
  assert.deepEqual(res.headChunks, []);
  assert.equal(res.tail, 'Hello streaming world');
  assert.equal(res.fallbackFull, false);
});

test('splitStreamingMarkdown seals completed paragraphs into head chunks and keeps active block in tail', () => {
  const text = '# Title\n\nFirst paragraph.\n\nSecond paragraph still typing';
  const res = splitStreamingMarkdown(text, { maxHeadChunkChars: 2000 });
  assert.equal(res.fallbackFull, false);
  assert.deepEqual(res.headChunks, ['# Title\n\nFirst paragraph.']);
  assert.equal(res.tail, 'Second paragraph still typing');
});

test('splitStreamingMarkdown seals head chunks at maxHeadChunkChars boundary', () => {
  const p1 = 'a'.repeat(180);
  const p2 = 'b'.repeat(180);
  const p3 = 'c'.repeat(40);
  const res = splitStreamingMarkdown(`${p1}\n\n${p2}\n\n${p3}`, { maxHeadChunkChars: 220 });
  assert.deepEqual(res.headChunks, [p1, p2]);
  assert.equal(res.tail, p3);
});

test('splitStreamingMarkdown keeps unclosed code fence in tail and seals after closing', () => {
  const open = 'Intro\n\n```js\nconst x = 1;\nconst y = 2;';
  const rOpen = splitStreamingMarkdown(open);
  assert.deepEqual(rOpen.headChunks, ['Intro']);
  assert.equal(rOpen.tail, '```js\nconst x = 1;\nconst y = 2;');

  const closed = `${open}\n\`\`\`\nAfter`;
  const rClosed = splitStreamingMarkdown(closed);
  assert.deepEqual(rClosed.headChunks, ['Intro\n\n```js\nconst x = 1;\nconst y = 2;\n```']);
  assert.equal(rClosed.tail, 'After');
});

test('splitStreamingMarkdown falls back to full render when reference link definitions appear', () => {
  const text = 'See [docs][1].\n\n[1]: https://example.com\n\nMore text';
  const res = splitStreamingMarkdown(text);
  assert.equal(res.fallbackFull, true);
  assert.deepEqual(res.headChunks, []);
  assert.equal(res.tail, text);
});

test('renderStreamingMarkdownToElement skips re-rendering unchanged sealed head chunks', () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => makeElement(tag) };
  try {
    const container = makeElement('div');
    const calls = [];
    const renderBlock = (el, text) => {
      calls.push(text);
      el.textContent = text;
    };

    const p1 = 'x'.repeat(210);
    const p2 = 'y'.repeat(210);
    renderStreamingMarkdownToElement(container, `${p1}\n\n${p2}\n\ntail-1`, renderBlock, { maxHeadChunkChars: 250 });
    assert.deepEqual(calls, [p1, p2, 'tail-1']);

    calls.length = 0;
    renderStreamingMarkdownToElement(container, `${p1}\n\n${p2}\n\ntail-1 more`, renderBlock, { maxHeadChunkChars: 250 });
    // Both sealed head chunks skipped; only tail re-rendered!
    assert.deepEqual(calls, ['tail-1 more']);
    assert.equal(container.children.length, 3);
    assert.equal(container.children[0].dataset.mdStreamHead, '1');
    assert.equal(container.children[1].dataset.mdStreamHead, '1');
    assert.equal(container.children[2].dataset.mdStreamTail, '1');
  } finally {
    globalThis.document = prevDoc;
  }
});
