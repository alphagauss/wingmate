import assert from 'node:assert/strict';
import test from 'node:test';
import { installBrowserLogin } from './oauth.js';

test('浏览器只通过协议传入口与任务标识，从当前会话读取回调端口', async (t) => {
  const original = globalThis.fetch;
  globalThis.window = new EventTarget();
  globalThis.location = new URL('http://127.0.0.1:8746');
  t.after(() => {
    globalThis.fetch = original;
    delete globalThis.window;
    delete globalThis.location;
  });
  const local = installBrowserLogin();
  const browser = { start: (request) => request(), dispose() {} };
  let origin;
  const request = async (url) => {
    origin = url;
    return { attempt: { id: 'local' } };
  };
  await window.__WINGMATE_LOGIN__.start(browser, request, () => null);
  assert.equal(origin, location.origin);
  local();
  globalThis.location = new URL('https://gateway.example/?auth=private');
  const actions = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(url, '/_wingmate/oauth/handoff');
    const body = JSON.parse(options.body);
    actions.push(body);
    return Response.json(
      body.action === 'start'
        ? { host: 'host', task: 'task' }
        : { port: 52681 },
    );
  };
  const link = { click() {} };
  const popup = {
    location: { href: 'about:blank' },
    document: {
      createElement: () => ({}),
      head: { append() {} },
      body: {},
      querySelector: () => link,
    },
  };
  const dispose = installBrowserLogin();
  browser.popup = popup;
  const login = window.__WINGMATE_LOGIN__;
  const start = () => login.start(browser, request, () => null);
  const pending = start();
  await start();
  await pending;
  assert.equal(origin, 'http://127.0.0.1:52681');
  login.update({ id: 'old', phase: 'cancelled' });
  await start();
  assert.equal(
    link.href,
    'wingmate://authorize/host/task?origin=https%3A%2F%2Fgateway.example',
  );
  assert.deepEqual(actions, [
    { action: 'start' },
    { action: 'poll', task: 'task' },
  ]);
  login.update({ id: 'local', phase: 'cancelled' });
  assert.deepEqual(actions.at(-1), { action: 'cancel', task: 'task' });
  browser.popup = null;
  await assert.rejects(start(), /打开授权窗口/);
  browser.popup = popup;
  // A desktop without a session must prove possession via the original tab.
  const button = {};
  const form = { hidden: true, querySelector: () => button };
  const input = {
    value: '012345',
    focus() {},
  };
  let polls = 0;
  popup.document.querySelector = (selector) =>
    ({ form, input })[selector] ?? link;
  globalThis.fetch = async (_, options) => {
    const body = JSON.parse(options.body);
    if (body.action === 'start')
      return Response.json({ host: 'host', task: 'temporary' });
    assert.equal(body.task, 'temporary');
    // Submit while the second poll is still in flight.
    polls++;
    if (polls === 2) form.onsubmit({ preventDefault() {} });
    if (polls <= 2) return Response.json({ verify: true });
    assert.equal(body.code, input.value);
    return Response.json({ port: 53111 });
  };
  await start();
  assert.equal(origin, 'http://127.0.0.1:53111');
  login.update({ id: 'local', phase: 'succeeded' });
  assert.equal(form.hidden, false);
  assert.equal(link.href.includes(input.value), false);
  dispose();
  assert.equal(window.__WINGMATE_LOGIN__, undefined);
});

test('已在另一端登录时拒绝复用，迟到的状态不能取消新任务', async (t) => {
  globalThis.window = new EventTarget();
  t.after(() => {
    delete globalThis.window;
  });
  const calls = [];
  window.__WINGMATE_OAUTH__ = (cancel) => {
    calls.push(cancel);
    return 'http://127.0.0.1:51234';
  };
  const busy = [];
  const dispose = installBrowserLogin((message) => busy.push(message));
  const login = window.__WINGMATE_LOGIN__;
  const browser = { start: (request) => request(), dispose() {} };
  const latest = () => ({ attempt: { id: 'other', phase: 'waiting-browser' } });
  assert.equal(await login.start(browser, () => assert.fail(), latest), false);
  assert.deepEqual(calls, []);
  assert.equal(
    await login.start(
      browser,
      () => ({ attempt: null }),
      () => null,
    ),
    false,
  );
  assert.equal(busy.length, 2);
  await login.start(
    browser,
    () => ({ attempt: { id: 'mine' } }),
    () => null,
  );
  login.update({ id: 'other', phase: 'cancelled' });
  assert.deepEqual(calls, [false, true, false]);
  login.update({ id: 'mine', phase: 'failed' });
  assert.deepEqual(calls, [false, true, false, true]);
  const pending = Promise.withResolvers();
  const cancelled = [];
  const first = login.start(
    browser,
    () => pending.promise,
    () => null,
    (id) => cancelled.push(id),
  );
  await Promise.resolve();
  login.dismiss();
  assert.equal(
    await login.start(
      browser,
      () => assert.fail(),
      () => null,
    ),
    false,
  );
  pending.resolve({ attempt: { id: 'dismissed' } });
  assert.equal(await first, false);
  assert.deepEqual(cancelled, ['dismissed']);
  dispose();
});
