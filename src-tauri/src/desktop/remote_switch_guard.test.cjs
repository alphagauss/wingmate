const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const script = readFileSync(
  join(__dirname, '../../../packages/workbench-web/route-page.js'),
  'utf8',
);

function page() {
  const listeners = {};
  const state = {
    selected: 'session:a',
    tail: true,
    inputs: [],
    busy: false,
    clicks: 0,
  };
  const row = (id) => ({
    dataset: { rowKey: id },
    getAttribute: () => String(id === state.selected),
    click: () => {
      state.clicks++;
      state.selected = id;
    },
  });
  const document = {
    readyState: 'complete',
    hasFocus: () => true,
    addEventListener(type, listener) {
      listeners[type] = listener;
    },
    querySelector(selector) {
      if (selector.includes('dialog') && state.dialog) return {};
      if (selector.includes('aria-busy')) return state.busy ? {} : null;
      if (selector.includes('following-tail')) return state.tail ? {} : null;
      if (selector.includes('data-content-phase=hero'))
        return state.hero
          ? { dataset: { conversationSession: state.hero } }
          : null;
      if (selector.includes('aria-selected'))
        return state.selected ? row(state.selected) : null;
    },
    querySelectorAll(selector) {
      return selector.startsWith('textarea')
        ? state.inputs
        : ['session:a', 'session:b'].map(row);
    },
  };
  const window = {};
  vm.runInNewContext(script, {
    document,
    window,
    location: { search: '', hash: '' },
  });
  return {
    state,
    document,
    listeners,
    guard: window.__WINGMATE_ROUTE_PAGE__,
    window,
  };
}

test('idle chat restores the same selected session before swap', () => {
  const { state, guard } = page();
  assert.equal(guard.checkpoint(), 'session:a');
  state.selected = 'session:b';
  assert.equal(guard.restore('session:a'), false);
  assert.equal(guard.restore('session:a'), true);
  assert.equal(state.clicks, 1);
  state.tail = false;
  assert.equal(guard.checkpoint(), null);
});

test('preserves unmounted drafts, file transfers and busy or unknown pages', () => {
  const { state, listeners, guard, window } = page();
  const input = { matches: () => true, value: 'draft' };
  listeners.input({ target: input });
  assert.equal(guard.checkpoint(), null);
  input.value = '';
  assert.equal(guard.checkpoint(), 'session:a');
  state.busy = true;
  assert.equal(guard.checkpoint(), null);
  state.busy = false;
  state.selected = null;
  assert.equal(guard.checkpoint(), null);
  window.renderWingmateHome = () => {};
  assert.equal(guard.checkpoint(), 'recovery');
  listeners.drop({ dataTransfer: { files: [{}] } });
  assert.equal(guard.checkpoint(), null);
});

test('an empty conversation can switch only with its own selected session', () => {
  const { state, guard } = page();
  state.tail = false;
  state.hero = 'a';
  assert.equal(guard.checkpoint(), 'session:a');
  state.selected = 'session:b';
  assert.equal(guard.checkpoint(), null);
});

test('a destination dialog offers manual switching, while loading can still finish', () => {
  const { state, guard } = page();
  state.busy = true;
  assert.equal(guard.restore('session:a'), false);
  state.dialog = true;
  assert.equal(guard.restore('session:b'), 'confirm');
  assert.equal(state.clicks, 0);
  assert.equal(guard.checkpoint(), null);
  state.dialog = state.busy = false;
  assert.equal(guard.restore('session:a'), true);
});

test('autofocus on a blank destination preserves the source editing guard', () => {
  const { state, document, guard } = page();
  const editor = { value: '' };
  state.inputs.push(editor);
  document.activeElement = editor;
  assert.equal(guard.checkpoint(), null);
  assert.equal(guard.restore('session:a'), true);
  document.hasFocus = () => false;
  assert.equal(guard.checkpoint(), 'session:a');
  editor.value = 'draft';
  assert.equal(guard.restore('session:a'), false);
});
