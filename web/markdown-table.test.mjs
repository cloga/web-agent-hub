import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const start = source.indexOf('  function appendInlineMarkdown(');
const end = source.indexOf('  function setSessionSyncing(', start);

function element(tagName) {
  return {
    tagName,
    className: '',
    children: [],
    text: '',
    get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); },
    set textContent(value) { this.text = value; this.children = []; },
    appendChild(child) { this.children.push(child); },
    setAttribute() {},
    addEventListener() {},
  };
}

const scope = {
  window: {},
  document: {
    createElement: element,
    createElementNS: (_namespace, tag) => element(tag),
    createDocumentFragment: () => element('fragment'),
    createTextNode: (textContent) => ({ textContent }),
  },
};
const moduleTag = /<script src="\/(markdown-table\.js)\?v=[^"]+" defer><\/script>/.exec(html);
const appTag = /<script src="\/app\.js\?v=[^"]+" defer><\/script>/.exec(html);
assert.ok(moduleTag && appTag && moduleTag.index < appTag.index, 'Load the versioned parser before app.js');
assert.match(source.slice(start, end), /const \{[^}]+\} = window\.MarkdownTable;/);
runInNewContext(readFileSync(new URL(`./${moduleTag[1]}`, import.meta.url), 'utf8'), scope);
runInNewContext(`${source.slice(start, end)}\nthis.render = renderMarkdownToElement;`, scope);

function render(text, root = element('root')) {
  scope.render(root, text, [], { lightweightCode: true });
  return root;
}

function find(root, tag) {
  if (!root) return undefined;
  if (root.tagName === tag) return root;
  return root.children?.map((child) => find(child, tag)).find(Boolean);
}

test('renders the reported table and short delimiter alignment', () => {
  const report = render('| # | 任务 | 启动/续跑时间 | 已跑时长 | 当前阶段 |\n| :- | :--- | :--- | :--- | :--- |\n| 1 | ... | 10:37 | ~21 分钟 | 开发中 |');
  assert.deepEqual(find(report, 'thead')?.children[0].children.map((cell) => cell.textContent),
    ['#', '任务', '启动/续跑时间', '已跑时长', '当前阶段']);
  assert.equal(find(report, 'tbody').children[0].children.length, 5);

  const aligned = render('| A | B | C | D | E |\n| - | -- | :- | -: | :-: |\n| 1 | 2 | 3 | 4 | 5 |');
  for (const tag of ['thead', 'tbody']) {
    assert.deepEqual(find(aligned, tag).children[0].children.map((cell) => cell.className),
      ['', '', '', 'align-right', 'align-center']);
  }
});

test('recognizes an explicit single column without turning a horizontal rule into a table', () => {
  assert.equal(find(render('| Col |\n| :- |\n| Value |'), 'td')?.textContent, 'Value');
  assert.equal(find(render('| Col |\n| --- |'), 'th')?.textContent, 'Col');
  for (const text of ['Plain\n---', '| Col |\n---']) {
    assert.deepEqual(render(text).children.map((child) => child.tagName), ['p', 'hr']);
  }
  assert.equal(find(render(String.raw`Col \|` + '\n| - |'), 'table'), undefined);
});

test('keeps code-span pipes and decodes escaped pipes without stripping an escaped trailing pipe', () => {
  const row = "| `'ssh' | 'https'` | **``a ` | b``** | `a \\| b` | a \\| b | a \\|";
  const root = render('| A | B | C | D | E |\n| --- | --- | --- | --- | --- |\n' + row);
  const cells = find(root, 'tbody').children[0].children;
  assert.deepEqual(cells.map((cell) => cell.textContent), ["'ssh' | 'https'", 'a ` | b', 'a \\| b', 'a | b', 'a |']);
  assert.deepEqual(cells.slice(0, 3).map((cell) => find(cell, 'code')?.textContent),
    ["'ssh' | 'https'", 'a ` | b', 'a \\| b']);
  assert.equal(find(cells[1], 'strong')?.textContent, 'a ` | b');
});

test('preserves mismatched table candidates as paragraph text and can rerender a completed stream', () => {
  const prefix = 'Before\n| A | B |\n| --- | --- | --- |\nAfter';
  const root = render(prefix);
  assert.deepEqual(root.children.map((child) => child.tagName), ['p']);
  assert.equal(root.textContent, 'Before| A | B || --- | --- | --- |After');
  render('Before\n| A | B |\n| - | - |\n| a | b |', root);
  assert.deepEqual(root.children.map((child) => child.tagName), ['p', 'div']);
  assert.equal(find(root, 'td').textContent, 'a');
});

test('stops table rows at subsequent blocks and lines without a structural pipe', () => {
  const table = '| A | B |\n| --- | --- |\n| a | b |\n';
  for (const [suffix, tag] of [
    ['```sh | note\nfoo | bar\n```', 'div'],
    ['~~~sh | note\nfoo | bar\n~~~', 'div'],
    ['- x | y', 'ul'], ['1. x | y', 'ol'], ['# x | y', 'h1'],
    ['+ x | y', 'ul'], ['3) x | y', 'ol'], ['##### x | y', 'h5'], ['###### x | y', 'h6'],
    ['> x | y', 'blockquote'], ['---', 'hr'], ['\nText', 'p'],
    ['a \\| b', 'p'], ['`a | b`', 'p'],
  ]) {
    const root = render(table + suffix);
    assert.deepEqual(root.children.map((child) => child.tagName), ['div', tag], suffix);
    assert.equal(find(root, 'tbody').children.length, 1, suffix);
    if (suffix === '3) x | y') assert.equal(root.children[1].start, 3);
    if (tag === 'ol' || tag === 'ul') assert.equal(find(root, 'li')?.textContent, 'x | y', suffix);
  }
});

test('an unmatched code opener does not hide structural pipes', () => {
  const root = render('| A | B |\n| --- | --- |\n| `a | b |');
  assert.deepEqual(find(root, 'tbody').children[0].children.map((cell) => cell.textContent), ['`a', 'b']);
});

test('a changed list marker starts a separate list after a table', () => {
  const root = render('| A | B |\n| - | - |\n| a | b |\n1. First | row\n3) Third | row\n4) Fourth | row\n- a | b\n+ c | d');
  const [, first, third, minus, plus] = root.children;
  assert.deepEqual(root.children.map((child) => child.tagName), ['div', 'ol', 'ol', 'ul', 'ul']);
  assert.deepEqual(first.children.map((child) => child.textContent), ['First | row']);
  assert.equal(third.start, 3);
  assert.deepEqual(third.children.map((child) => child.textContent), ['Third | row', 'Fourth | row']);
  assert.equal(minus.textContent, 'a | b');
  assert.equal(plus.textContent, 'c | d');
});

test('row parsing distinguishes optional borders from escaped pipes and backslash pairs', () => {
  const { splitTableRow } = scope.window.MarkdownTable;
  const { cells, hasPipe } = splitTableRow(String.raw` a \| b | c \\| d \| `);
  assert.equal(hasPipe, true);
  assert.deepEqual(Array.from(cells), ['a | b', String.raw`c \\`, 'd |']);
  assert.equal(splitTableRow(String.raw`a \| b`).hasPipe, false);
});

test('a row starting with a closed triple-backtick span is not a code fence', () => {
  const root = render('A | B\n--- | ---\n```a | b``` | next\nrow | two');
  const rows = find(root, 'tbody')?.children;
  assert.equal(rows?.length, 2);
  assert.deepEqual(rows[0].children.map((cell) => cell.textContent), ['a | b', 'next']);
  assert.equal(find(rows[0], 'code')?.textContent, 'a | b');
});

test('asterisks inside a code span do not end its enclosing emphasis', () => {
  const root = render('| A | B |\n| --- | --- |\n| **Use ``a ** | b`` here** | *try `a* | b` now* |');
  const [bold, italic] = find(root, 'tbody').children[0].children;
  assert.equal(find(bold, 'strong')?.textContent, 'Use a ** | b here');
  assert.equal(find(bold, 'code')?.textContent, 'a ** | b');
  assert.equal(find(italic, 'em')?.textContent, 'try a* | b now');
  assert.equal(find(italic, 'code')?.textContent, 'a* | b');
});

test('link delimiters cannot consume a code span, but a link label may contain one', () => {
  const root = render('| A | B |\n| - | - |\n| **[run `a* | b`](https://example.com)** | next |\n| [`a | b](https://example.com)` | next |');
  const [valid, literal] = find(root, 'tbody').children.map((row) => row.children[0]);
  const link = find(find(valid, 'strong'), 'a');
  assert.equal(link?.href, 'https://example.com');
  assert.equal(link.textContent, 'run a* | b');
  assert.equal(find(link, 'code')?.textContent, 'a* | b');
  assert.equal(find(literal, 'a'), undefined);
  assert.equal(literal.textContent, '[a | b](https://example.com)');
  assert.equal(find(literal, 'code')?.textContent, 'a | b](https://example.com)');
});

test('a file download label retains inline code', () => {
  const root = render('| Item |\n| - |\n| [run `x | y`](./notes.txt) |');
  const button = find(root, 'td').children[0];
  assert.equal(button.className, 'inline-file-link');
  assert.equal(find(button, 'code')?.textContent, 'x | y');
  assert.equal(button.textContent, '📄 run x | y');
});

test('code masking does not make an invalid URL clickable', () => {
  const root = render('| Item |\n| - |\n| [label](https://example.com/`x | y`) and [ok](https://example.com) |');
  const cell = find(root, 'td');
  assert.equal(cell.textContent, '[label](https://example.com/x | y) and ok');
  assert.equal(find(cell, 'code')?.textContent, 'x | y');
  assert.deepEqual(cell.children.filter((child) => child.tagName === 'a').map((link) => link.textContent), ['ok']);
});
