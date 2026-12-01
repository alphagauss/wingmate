import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const origin = 'http://127.0.0.1:3088';
const script = readFileSync(
  new URL(
    '../android/app/src/main/assets/web/workbench-bridge.js',
    import.meta.url,
  ),
  'utf8',
);
const selector = '[data-row-key^="session:"]';
const routeGuard = readFileSync(
  new URL('../../../packages/workbench-web/route-page.js', import.meta.url),
  'utf8',
);

function openPage({ pageOrigin = origin, framed = false, fetch } = {}) {
  const messages = [];
  const rows = [];
  let onThemeChange;
  let sidebarOpens = 0;
  class Socket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
    }
    frame(value) {
      this.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'item', value }),
        }),
      );
    }
    status(id, running) {
      this.frame({
        type: 'emit',
        event: 'api-session/status',
        args: [id, running],
      });
    }
  }
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset: { dsThemeSource: 'system' } },
    body: { hasAttribute: () => false },
    head: { append() {} },
    readyState: 'complete',
    createElement: () => ({}),
    querySelectorAll(query) {
      return query === selector ? rows : [];
    },
    querySelector(query) {
      if (query !== '[data-sidebar-opener]') return null;
      return {
        click() {
          sidebarOpens++;
        },
      };
    },
  });
  const window = {
    WingmateWorkbench: {
      postMessage: (message) => messages.push(JSON.parse(message)),
    },
    WebSocket: Socket,
  };
  window.top = framed ? {} : window;
  runInNewContext(
    script
      .replace('__WINGMATE_ORIGIN__', JSON.stringify(origin))
      .replace('/* __WINGMATE_ROUTE_GUARD__ */', () => routeGuard),
    {
      window,
      document,
      location: new URL(pageOrigin),
      URL,
      AbortController,
      AbortSignal,
      fetch,
      MutationObserver: class {
        constructor(callback) {
          onThemeChange = callback;
        }
        observe() {}
      },
      clearTimeout,
      setTimeout,
    },
  );
  return {
    messages,
    rows,
    window,
    document,
    onThemeChange,
    get sidebarOpens() {
      return sidebarOpens;
    },
  };
}

test('observes task completion with the sidebar closed and skips duplicate or pending turns', () => {
  const page = openPage();
  const socket = new page.window.WebSocket(
    'ws://127.0.0.1:3088/api/remote.mux',
  );
  const unrelated = new page.window.WebSocket('ws://127.0.0.1:3088/other');
  unrelated.status('ignored', true);
  unrelated.status('ignored', false);
  socket.status('idle', false);
  socket.status('pending', true);
  socket.frame({ type: 'waterfall', eventId: 'question', agentId: 'pending' });
  socket.status('pending', false);
  socket.status('task', true);
  socket.status('task', false);
  socket.status('task', false);
  assert.deepEqual(page.messages, [
    { event: 'theme', theme: 'system' },
    { event: 'completed', sessionId: 'task' },
  ]);
});

test('opens the corresponding session and syncs theme', () => {
  const page = openPage();
  let opens = 0;
  page.rows.push({
    dataset: { rowKey: 'session:task' },
    click() {
      opens++;
    },
  });
  page.window.wingmateOpenSession('task');
  assert.equal(opens, 1);
  assert.equal(page.sidebarOpens, 0);
  page.document.documentElement.dataset.dsThemeSource = 'dark';
  page.onThemeChange();
  assert.deepEqual(page.messages.at(-1), { event: 'theme', theme: 'dark' });
});

test('only attaches to the connected top-level workbench', () => {
  for (const page of [
    openPage({ pageOrigin: 'https://other.example' }),
    openPage({ framed: true }),
  ]) {
    assert.deepEqual(page.messages, []);
    assert.equal(page.window.wingmateOpenSession, undefined);
  }
});

test('publishes the current host routes once, waits for changes and cancels on background', async () => {
  const requests = [];
  const routes = [{ kind: 'named', origin: 'https://host.example' }];
  const page = openPage({
    fetch: (url, options) => {
      requests.push({ url, options });
      if (requests.length === 1)
        return Response.json({ host_id: 'one', version: 'v1', routes });
      if (requests.length === 2) return new Response(null, { status: 204 });
      return new Promise((_, reject) =>
        options.signal.addEventListener('abort', () =>
          reject(options.signal.reason),
        ),
      );
    },
  });
  page.window.wingmateWatchRoutes('one');
  page.window.wingmateWatchRoutes('one');
  await new Promise(setImmediate);
  assert.deepEqual(
    requests.map((item) => item.url),
    [
      '/_wingmate/routes',
      '/_wingmate/routes?since=v1',
      '/_wingmate/routes?since=v1',
    ],
  );
  assert.ok(
    requests.every(
      ({ options }) =>
        options.credentials === 'same-origin' &&
        options.headers['X-Wingmate-Host-Id'] === 'one',
    ),
  );
  page.window.wingmateWatchRoutes(null);
  await new Promise(setImmediate);
  assert.ok(requests.at(-1).options.signal.aborted);
  assert.deepEqual(page.messages.slice(1), [
    { event: 'routes', hostId: 'one', routes },
  ]);
});

test('does not fall back on revoked authorization or accept a different host snapshot', async () => {
  for (const [response, messages] of [
    [new Response(null, { status: 401 }), [{ event: 'routes-denied' }]],
    [Response.json({ host_id: 'other', version: 'v1', routes: [] }), []],
  ]) {
    let calls = 0;
    const page = openPage({
      fetch: () => {
        calls++;
        return response;
      },
    });
    page.window.wingmateWatchRoutes('one');
    await new Promise(setImmediate);
    assert.equal(calls, 1);
    assert.deepEqual(page.messages.slice(1), messages);
  }
});

test('keeps an edited workbench in place during a route change', () => {
  const page = openPage();
  assert.equal(page.window.wingmateRouteCheckpoint(), null);
  page.window.renderWingmateHome = () => {};
  assert.equal(page.window.wingmateRouteCheckpoint(), 'recovery');
  page.document.querySelectorAll = () => [
    { type: 'textarea', value: 'unsent' },
  ];
  assert.equal(page.window.wingmateRouteCheckpoint(), null);
});
