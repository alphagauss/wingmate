import assert from 'node:assert/strict';
import test from 'node:test';
import { installBrowserLogin } from './oauth.js';

test('浏览器只通过协议传入口与任务标识，从当前会话读取回调端口', async (t) => {
  const original = globalThis.fetch;
  globalThis.window = {};
  globalThis.location = new URL('http://127.0.0.1:8746');
  t.after(() => {
    globalThis.fetch = original;
    delete globalThis.window;
    delete globalThis.location;
  });
  assert.equal(installBrowserLogin(), undefined);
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
  assert.equal(
    await window.__WINGMATE_OAUTH__(false, popup),
    'http://127.0.0.1:52681',
  );
  assert.equal(
    link.href,
    'wingmate://authorize/host/task?origin=https%3A%2F%2Fgateway.example',
  );
  assert.deepEqual(actions, [
    { action: 'start' },
    { action: 'poll', task: 'task' },
  ]);
  await assert.rejects(window.__WINGMATE_OAUTH__(false, null), /打开授权窗口/);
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
  assert.equal(
    await window.__WINGMATE_OAUTH__(false, popup),
    'http://127.0.0.1:53111',
  );
  assert.equal(form.hidden, false);
  assert.equal(link.href.includes(input.value), false);
  dispose();
  assert.equal(window.__WINGMATE_OAUTH__, undefined);
});
