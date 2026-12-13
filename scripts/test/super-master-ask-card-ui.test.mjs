import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');

function render(run) {
  const context = vm.createContext({
    document: {
      createElement: () => ({
        dataset: {}, childNodes: [],
        appendChild(node) { this.childNodes.push(node); },
      }),
    },
    renderMarkdownToElement: (node, text) => { node.textContent = text; },
  });
  for (const name of ['formatSuperMasterSourceStatus', 'formatSuperMasterCheckedAt', 'buildSuperMasterRunCard']) {
    const start = source.indexOf(`  function ${name}(`);
    if (start >= 0) vm.runInContext(source.slice(start, source.indexOf('\n  }', start) + 4), context);
  }
  return context.buildSuperMasterRunCard(run);
}

function findAll(node, cls) {
  return [
    ...(node.className?.split(' ').includes(cls) ? [node] : []),
    ...node.childNodes.flatMap((child) => findAll(child, cls)),
  ];
}

test('permission-affected cards never look green and retain answers and counts', () => {
  const telemetry = { permissionDenials: 4, deniedTools: ['lookup'] };
  const results = [
    { status: 'permission_blocked', answer: 'blocked answer', telemetry },
    { status: 'degraded', answer: 'partial answer', telemetry },
  ];
  const card = render({ results });
  assert.deepEqual(findAll(card, 'sm-pill').map(({ className, textContent }) => [className, textContent]), [
    ['sm-pill is-warn', '2 项未完整核查'],
    ['sm-pill is-err', '权限受限（未查到）'],
    ['sm-pill is-warn', '部分权限受限'],
  ]);
  assert.deepEqual(findAll(card, 'sm-source-quote').map(({ className, textContent }) => [className, textContent]), [
    ['sm-source-quote md-body is-err', 'blocked answer'],
    ['sm-source-quote md-body is-warn', 'partial answer'],
  ]);
  assert.equal(findAll(card, 'sm-source-telemetry')[0].textContent, '本轮拦截 4 次工具调用：lookup');
  assert.equal(findAll(render({ results: [{ status: 'ok', answer: 'answer' }] }), 'sm-pill')[0].className, 'sm-pill is-ok');
});

test('a failed source with denials still shows its partial answer and error', () => {
  const card = render({ results: [{
    status: 'failed', answer: 'partial answer', error: 'query failed', telemetry: { permissionDenials: 1 },
  }] });
  assert.equal(findAll(card, 'sm-source-quote')[0]?.textContent, 'partial answer');
  assert.equal(findAll(card, 'sm-source-quote')[0].className, 'sm-source-quote md-body is-err');
  assert.equal(findAll(card, 'sm-source-empty')[0].textContent, 'query failed');
  assert.equal(findAll(card, 'sm-source-telemetry')[0].textContent, '本轮拦截 1 次工具调用');
});

test('checkedAt uses local time with raw values in the tooltip and an invalid-date fallback', () => {
  const originalTZ = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Shanghai';
    const checkedAt = '2026-01-01T22:04:05.123Z';
    const invalid = 'not-an-ISO-time';
    const card = render({ results: [{ status: 'ok', checkedAt }, { status: 'ok', checkedAt: invalid }] });
    assert.deepEqual(findAll(card, 'sm-source-time').map(({ textContent, title }) => [textContent, title]), [
      ['2026-01-02 06:04:05', checkedAt],
      [invalid, invalid],
    ]);
  } finally {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  }
});
