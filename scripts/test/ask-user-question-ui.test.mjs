import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const APP_SOURCE = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
const CSS_SOURCE = [...INDEX_HTML.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']\/(styles(?:-[a-z0-9-]+)?\.css)["'][^>]*>/gi)]
  .map((m) => fs.readFileSync(path.join(ROOT, 'web', m[1]), 'utf8'))
  .join('\n');

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `Expected to find ${signature} in web/app.js`);
  const bodyIdx = source.indexOf(') {', start);
  assert.notEqual(bodyIdx, -1, `Expected function body for ${signature}`);
  const braceStart = bodyIdx + 2;
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed block for ${signature}`);
}

function makeElement(tag = 'div') {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    type: '',
    className: '',
    value: '',
    placeholder: '',
    disabled: false,
    children: [],
    _text: '',
    get textContent() { return this._text; },
    set textContent(v) {
      this._text = String(v ?? '');
      if (this._text === '') this.children = [];
    },
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (name) => classes.has(name),
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type) {
      for (const fn of listeners.get(type) || []) fn({ target: this });
    },
    findAll(predicate, out = []) {
      if (predicate(this)) out.push(this);
      for (const c of this.children) c.findAll(predicate, out);
      return out;
    },
  };
  return el;
}

function loadQuestionHarness() {
  const sent = [];
  const alerts = [];
  const els = {
    questionBanner: makeElement('div'),
    questionItems: makeElement('div'),
    questionSubmitBtn: makeElement('button'),
    questionCancelBtn: makeElement('button'),
  };
  els.questionBanner.classList.add('hidden');
  const state = {
    pendingQuestion: null,
    questionSubmitting: false,
    selectedHostId: 'host-1',
    activeSessionId: 'sess-1',
  };
  const hasHelper = APP_SOURCE.includes('function isPendingQuestionComplete(');
  const helperCode = hasHelper ? extractFunction(APP_SOURCE, 'function isPendingQuestionComplete(') : '';
  const updateHelper = APP_SOURCE.includes('function updateQuestionSubmitState(')
    ? extractFunction(APP_SOURCE, 'function updateQuestionSubmitState(')
    : '';
  const renderCode = extractFunction(APP_SOURCE, 'function renderQuestion(');
  const sendCode = extractFunction(APP_SOURCE, 'async function sendQuestionAnswer(');
  const sandbox = {
    els,
    state,
    document: { createElement: (tag) => makeElement(tag) },
    sendHostCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    scheduleLiveStreamRender: () => {},
    isRoomSession: () => false,
    getActiveSession: () => ({ sessionId: 'sess-1' }),
    alert: (msg) => alerts.push(msg),
  };
  vm.runInNewContext(`${helperCode}\n${updateHelper}\n${renderCode}\n${sendCode}\nthis.renderQuestion = renderQuestion;\nthis.sendQuestionAnswer = sendQuestionAnswer;`, sandbox);
  return { ...sandbox, els, state, sent, alerts };
}

test('question banner disables submit until every question has a selection or custom text and blocks empty submission', async () => {
  const h = loadQuestionHarness();
  h.state.pendingQuestion = {
    questionId: 'q_123',
    turnId: 't_1',
    hostId: 'host-1',
    questions: [
      {
        id: 'ask_user',
        question: '是否批准按上述方案实现？',
        options: [{ label: '批准实施（Recommended）' }, { label: '暂缓实施' }],
        allowCustom: true,
      },
    ],
    drafts: {},
  };

  h.renderQuestion();
  assert.equal(h.els.questionBanner.classList.contains('hidden'), false);
  assert.equal(h.els.questionSubmitBtn.disabled, true, 'submit button must be disabled before user selects or types an answer');

  // Even a direct sendQuestionAnswer({ cancelled: false }) must refuse to send empty answers.
  await h.sendQuestionAnswer({ cancelled: false });
  assert.equal(h.sent.length, 0, 'empty answer must not be dispatched to host');
  assert.ok(h.state.pendingQuestion, 'pendingQuestion must remain open after blocked empty submit');

  // Typing custom text enables submit; clearing it disables submit again.
  const [input] = h.els.questionItems.findAll((el) => el.tagName === 'INPUT');
  assert.ok(input, 'custom input should render when allowCustom !== false');
  input.value = '先只做按钮';
  input.dispatch('input');
  assert.equal(h.els.questionSubmitBtn.disabled, false, 'custom text should enable submit');
  input.value = '   ';
  input.dispatch('input');
  assert.equal(h.els.questionSubmitBtn.disabled, true, 'whitespace-only custom text must keep submit disabled');

  // Selecting an option enables submit and dispatches the selected label cleanly.
  const optBtns = h.els.questionItems.findAll((el) => el.className === 'question-opt-btn');
  assert.equal(optBtns.length, 2);
  optBtns[0].dispatch('click');
  assert.equal(h.els.questionSubmitBtn.disabled, false, 'selecting an option should enable submit');

  await h.sendQuestionAnswer({ cancelled: false });
  assert.equal(h.sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent[0].payload)), {
    questionId: 'q_123',
    cancelled: false,
    answers: [{ id: 'ask_user', selected: ['批准实施（Recommended）'] }],
  });
  assert.equal(h.state.pendingQuestion, null);
});

test('question banner allows cancellation even when unanswered and requires all multi-questions to be answered', async () => {
  const h = loadQuestionHarness();
  h.state.pendingQuestion = {
    questionId: 'q_multi',
    turnId: 't_2',
    hostId: 'host-1',
    questions: [
      { id: 'q1', question: 'Q1', options: [{ label: 'A' }], allowCustom: false },
      { id: 'q2', question: 'Q2', options: [{ label: 'B' }], allowCustom: true },
    ],
    drafts: {},
  };

  h.renderQuestion();
  assert.equal(h.els.questionSubmitBtn.disabled, true);
  assert.equal(h.els.questionCancelBtn.disabled, false);

  // Answering only Q1 still keeps submit disabled.
  const optBtns = h.els.questionItems.findAll((el) => el.className === 'question-opt-btn');
  optBtns[0].dispatch('click');
  assert.equal(h.els.questionSubmitBtn.disabled, true, 'multi-question banner stays disabled until all questions are answered');

  // Cancelling works without answering.
  await h.sendQuestionAnswer({ cancelled: true });
  assert.equal(h.sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent[0].payload)), { questionId: 'q_multi', cancelled: true, answers: [] });
});

test('mobile CSS prevents iOS Safari zoom on question custom input', () => {
  const mobileBlock = CSS_SOURCE.slice(CSS_SOURCE.indexOf('@media (max-width: 768px)'));
  assert.match(mobileBlock, /\.question-custom-input\s*\{[^}]*font-size:\s*16px/s);
});
