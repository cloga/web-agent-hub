import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const codeHighlightSource = readFileSync(new URL('./code-highlight.js', import.meta.url), 'utf8');
const attachmentsPreviewSource = readFileSync(new URL('./attachments-preview.js', import.meta.url), 'utf8');
const markdownRenderSource = readFileSync(new URL('./markdown-render.js', import.meta.url), 'utf8');
const source = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const userStart = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE =');
const userEnd = source.indexOf('  function isNearMessageBottom(', userStart);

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
  URL,
  window: {},
  document: {
    createElement: element,
    createElementNS: (_namespace, tag) => element(tag),
    createDocumentFragment: () => element('fragment'),
    createTextNode: (textContent) => ({ textContent }),
  },
};
runInNewContext(`${codeHighlightSource}
${attachmentsPreviewSource}
${markdownRenderSource}
const attachmentsPreview = window.HubAttachmentsPreview.create({
  state: {},
  els: {},
  getActiveSession: () => null,
  getActiveCapabilities: () => ({}),
  getHostInfo: () => null,
  sendHostCommand: async () => ({}),
  showMsgActionToast: () => {},
  createNavigationLink: window.HubMarkdownRender.createNavigationLink,
});
const markdownRender = window.HubMarkdownRender.create({
  buildInlineImageNode: attachmentsPreview.buildInlineImageNode,
  requestHostFileDownload: attachmentsPreview.requestHostFileDownload,
  copyRawText: async () => true,
});
const {
  appendInlineMarkdown,
  appendLinkableLines,
  renderMarkdownToElement,
} = markdownRender;
${source.slice(userStart, userEnd)}
this.render = renderMarkdownToElement;
this.renderProgress = (root, text) => appendInlineMarkdown(root, text, [], 0, { readOnly: true });
this.renderUser = renderUserMessageContent;
this.splitTableRow = window.HubMarkdownRender.splitTableRow;`, scope);

function render(text, root = element('root')) {
  scope.render(root, text, [], { lightweightCode: true });
  return root;
}

function find(root, tag) {
  if (!root) return undefined;
  if (root.tagName === tag) return root;
  return root.children?.map((child) => find(child, tag)).find(Boolean);
}

function findLinks(root) {
  if (root.tagName === 'a') return [root];
  return root.children?.flatMap(findLinks) || [];
}

function assertLinks(root, hrefs) {
  const links = findLinks(root);
  assert.deepEqual(links.map((link) => link.href), hrefs);
  for (const link of links) {
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.equal(link.children.flatMap(findLinks).length, 0);
  }
}

test('progress inline Markdown keeps markup and unsafe destinations inert', () => {
  const root = element('root');
  scope.renderProgress(root, '**Read `#334`** [record](https://example.test/record) '
    + '[unsafe](javascript:alert(1)) <img src=x onerror=alert(1)>');
  assert.equal(find(root, 'strong').textContent, 'Read #334');
  assert.equal(find(root, 'code').textContent, '#334');
  assertLinks(root, ['https://example.test/record']);
  assert.equal(find(root, 'img'), undefined);
  assert.match(root.textContent, /<img src=x onerror=alert\(1\)>/);
});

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
  const { cells, hasPipe } = scope.splitTableRow(String.raw` a \| b | c \\| d \| `);
  assert.equal(hasPipe, true);
  assert.deepEqual(Array.from(cells), ['a | b', String.raw`c \\`, 'd |']);
  assert.equal(scope.splitTableRow(String.raw`a \| b`).hasPipe, false);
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

test('read-only evidence Markdown keeps explicit web links but cannot load images or request host files', () => {
  const root = element('root');
  scope.render(root, [
    '# 交付检查',
    '| 证据 | 说明 |',
    '| --- | --- |',
    '| **完成** | [构建记录](https://example.invalid/build) |',
    '| 图片 | ![示意图片](https://example.invalid/tracker.png) |',
    '| 本地路径 | [本地报告](./report.md) |',
    '| 不安全链接 | [危险](<javascript:alert%281%29>) |',
    '',
    '<img src=x onerror=alert(1)>',
  ].join('\n'), [], { readOnly: true, lightweightCode: true });
  assert.equal(find(root, 'h1').textContent, '交付检查');
  assert.equal(find(root, 'strong').textContent, '完成');
  assert.equal(find(root, 'a').href, 'https://example.invalid/build');
  assert.equal(find(root, 'img'), undefined);
  assert.equal(find(root, 'button'), undefined);
  assert.match(root.textContent, /示意图片.*本地报告.*危险.*<img/);
  assert.doesNotMatch(root.textContent, /example\.invalid|javascript:/);
});

test('autolinks encoded URLs, query strings, hashes and trailing slashes without sentence punctuation', () => {
  const work = 'https://o365exchange.visualstudio.com/O365%20Core/_workitems/edit/8155458';
  const artifact = 'https://artifacts.turing.azure.com/sites/flight-review-extra-signoff-team-discovery-8081674-20261105/';
  const wiki = 'https://en.wikipedia.org/wiki/Foo_(bar)?key=(a(b))&space=%20#top';
  const ipv6 = 'http://[::1]';
  const text = `工单：${work}。，、；：！？）】）」》 产物：<${artifact}> "${wiki})]};:!,.?" '${ipv6}'.`;
  const root = render(text);
  assertLinks(root, [work, artifact, wiki, ipv6]);
  assert.equal(root.textContent, text.replace(`<${artifact}>`, artifact));
});

test('links standalone web URL code spans while keeping commands, templates, and fences inert', () => {
  const inlineUrl = 'https://artifacts.turing.azure.com/sites/lochen-bizchat-migration-val-20261222-bc0d194a/';
  const outside = 'https://example.test/visible';
  const text = [
    `Use \`${inlineUrl}\` and \`\` \` https://example.test/double \`\`.`,
    'Command `curl https://example.test/cmd` and template `https://example.test/items/{id}` and unsafe `javascript:alert(1)`.',
    'Across `two lines:',
    'https://example.test/multiline`.',
    '```sh',
    'https://example.test/backticks',
    '```',
    '~~~text',
    'https://example.test/tildes',
    '~~~',
    '> ~~~text',
    '> https://example.test/quoted',
    '> ~~~',
    '- Item',
    '- ```sh',
    '  https://example.test/list',
    '  ```',
    outside,
  ].join('\n');
  const rendered = render(text);
  assertLinks(rendered, [inlineUrl, outside]);
  const [inlineLink] = findLinks(rendered);
  assert.equal(inlineLink.children.length, 1);
  assert.equal(inlineLink.children[0].tagName, 'code');
  assert.equal(inlineLink.children[0].textContent, inlineUrl);
  const user = element('root');
  scope.renderUser(user, text);
  assertLinks(user, [outside]);
  assert.equal(user.textContent, text);
});

test('inline-code URL linking honors readOnly credential guard and never nests links inside Markdown labels', () => {
  const credUrl = 'https://user:pass@example.test/private';
  const okUrl = 'https://example.test/report';
  const readonly = element('root');
  scope.render(readonly, `\`${credUrl}\` \`${okUrl}\``, [], { readOnly: true, lightweightCode: true });
  assertLinks(readonly, [okUrl]);

  const explicit = render(`[\`${okUrl}\`](https://example.test/dest)`);
  assertLinks(explicit, ['https://example.test/dest']);
  const [link] = findLinks(explicit);
  assert.equal(find(link, 'code')?.textContent, okUrl);
});

test('honors Markdown links and images without autolinking their labels or destinations', () => {
  const destination = 'https://example.test/Foo_(bar)';
  const image = 'https://example.test/image_(wide).png';
  const root = render(`[https://[::1]/label](${destination}) ![reference](${image})`);
  assertLinks(root, [destination, image]);
  assert.equal(findLinks(root)[0].textContent, 'https://[::1]/label');
  assert.match(findLinks(root)[1].textContent, /reference/);
});

test('rejects unsafe URLs and keeps read-only evidence free of image and host file actions', () => {
  const text = '[js](javascript:alert(1)) [data](<data:text/html,test>) [file](file:///a.txt) '
    + '[vb](<vbscript:script>) ![image](file:///a.png) [local](./report.md) '
    + 'javascript:alert(1) data:text/plain,https://example.test/nested file://https://example.test/nested '
    + '<iframe src="https://example.test/raw-html"></iframe> '
    + '<https://user:pass@example.test/private> https://example.test/report';
  const readonly = element('root');
  scope.render(readonly, text, [], { readOnly: true, lightweightCode: true });
  assertLinks(readonly, ['https://example.test/report']);
  assert.equal(find(readonly, 'img'), undefined);
  assert.equal(find(readonly, 'button'), undefined);
  assertLinks(render(text), ['https://user:pass@example.test/private', 'https://example.test/report']);
});

test('autolinks user prompts without exposing hidden system context or changing plain-text layout', () => {
  const root = element('root');
  const ctx = 'https://example.test/context';
  const task = 'http://example.test/task?step=1#notes';
  scope.renderUser(root, `<system-reminder>https://example.test/hidden</system-reminder>
[SWA 网页上下文] ${ctx}
[用户指令]
Keep   the spacing.\nOpen ${task}.`);
  assertLinks(find(root, 'details'), [ctx]);
  assertLinks(root.children[1], [task]);
  assert.equal(root.children[1].textContent, `Keep   the spacing.\nOpen ${task}.`);
});

test('degrades local Markdown images and file links to plain text when supportsFileFetch is false', () => {
  let imageCalls = 0;
  const renderer = scope.window.HubMarkdownRender.create({
    buildInlineImageNode: () => {
      imageCalls += 1;
      return element('img');
    },
    requestHostFileDownload: () => {
      throw new Error('should not be called');
    },
    copyRawText: async () => true,
    supportsFileFetch: () => false,
  });
  const root = element('root');
  renderer.renderMarkdownToElement(root, '![local shot](/tmp/shot.png) [report](/tmp/report.pdf) [web](https://example.test/ok)', [], { lightweightCode: true });
  assert.equal(imageCalls, 0);
  assert.equal(find(root, 'img'), undefined);
  assert.equal(find(root, 'button'), undefined);
  assertLinks(root, ['https://example.test/ok']);
  assert.match(root.textContent, /local shot.*report.*web/);
});
