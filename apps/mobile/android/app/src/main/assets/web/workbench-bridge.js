(() => {
  const host = window.WingmateWorkbench;
  if (
    !host ||
    window.top !== window ||
    location.origin !== __WINGMATE_ORIGIN__ ||
    window.wingmateOpenSession
  )
    return;

  const send = (event, details = {}) =>
    host.postMessage(JSON.stringify({ event, ...details }));
  const rows = '[data-row-key^="session:"]';
  const sessionId = (row) => row.dataset.rowKey.slice('session:'.length);
  let theme;
  let focusTimer;

  function publishTheme() {
    const source = document.documentElement.dataset.dsThemeSource;
    const next = ['light', 'dark', 'system'].includes(source)
      ? source
      : document.body.hasAttribute('data-ds-dark-theme')
        ? 'dark'
        : 'light';
    if (next === theme) return;
    theme = next;
    send('theme', { theme });
  }

  // Observe the DSH workbench's existing transport. The sidebar may be closed
  // while a task runs and its rows may never mount.
  const running = new Set();
  const waiting = new Set();
  let routeWatch;
  window.wingmateWatchRoutes = (hostId) => {
    if (routeWatch?.hostId === hostId) return;
    routeWatch?.abort();
    routeWatch = undefined;
    if (!hostId) return;
    const watch = new AbortController();
    watch.hostId = hostId;
    routeWatch = watch;
    (async () => {
      let version;
      let delay = 2000;
      while (!watch.signal.aborted) {
        try {
          const response = await fetch(
            '/_wingmate/routes' +
              (version ? '?since=' + encodeURIComponent(version) : ''),
            {
              cache: 'no-store',
              credentials: 'same-origin',
              redirect: 'error',
              headers: { 'X-Wingmate-Host-Id': hostId },
              signal: AbortSignal.any([
                watch.signal,
                AbortSignal.timeout(70000),
              ]),
            },
          );
          if (watch.signal.aborted) return;
          if (response.status === 204 && version) {
            delay = 2000;
            continue;
          }
          if ([401, 403, 409].includes(response.status)) {
            send('routes-denied');
            return;
          }
          if (response.status === 404) return;
          if (!response.ok) throw new Error();
          // Older gateways may serve the DSH HTML fallback for unknown paths.
          if (
            !response.headers.get('content-type')?.includes('application/json')
          )
            return;
          const data = await response.json();
          if (
            watch.signal.aborted ||
            data.host_id !== hostId ||
            typeof data.version !== 'string' ||
            !data.version ||
            data.version.length > 128 ||
            data.version === version ||
            !Array.isArray(data.routes)
          )
            return;
          version = data.version;
          delay = 2000;
          send('routes', { hostId, routes: data.routes.slice(0, 32) });
        } catch {
          if (watch.signal.aborted) return;
          send('route-failure');
          await new Promise((resolve) => {
            const done = () => {
              clearTimeout(timer);
              watch.signal.removeEventListener('abort', done);
              resolve();
            };
            const timer = setTimeout(done, delay);
            watch.signal.addEventListener('abort', done, { once: true });
          });
          delay = Math.min(delay * 2, 60000);
        }
      }
    })();
  };

  /* __WINGMATE_ROUTE_GUARD__ */
  window.wingmateRouteCheckpoint = () =>
    running.size || waiting.size
      ? null
      : window.__WINGMATE_ROUTE_PAGE__?.checkpoint();

  function readStatus(message) {
    if (typeof message.data !== 'string') return;
    let frame;
    try {
      frame = JSON.parse(message.data);
    } catch {
      return;
    }
    const value = frame?.type === 'item' && frame.value;
    if (!value) return;
    if (value.type === 'waterfall' && value.eventId && value.agentId) {
      waiting.add(value.agentId);
    } else if (value.type === 'emit' && Array.isArray(value.args)) {
      const [id, active] = value.args;
      if (value.event === 'api-session/removed') {
        running.delete(id);
        waiting.delete(id);
      }
      if (
        value.event !== 'api-session/status' ||
        typeof id !== 'string' ||
        typeof active !== 'boolean'
      )
        return;
      if (active) {
        running.add(id);
        waiting.delete(id);
      } else {
        const wasRunning = running.delete(id);
        const needsInput = waiting.delete(id);
        if (!wasRunning || needsInput) return;
        const row = Array.from(document.querySelectorAll(rows)).find(
          (item) => sessionId(item) === id,
        );
        const title = row?.children[1]?.textContent.trim();
        send('completed', { sessionId: id, title: title?.slice(0, 256) });
      }
    }
  }
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(target, args, type) {
      const socket = Reflect.construct(target, args, type);
      const endpoint = new URL(socket.url);
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      if (
        endpoint.protocol === protocol &&
        endpoint.host === location.host &&
        endpoint.pathname === '/api/remote.mux'
      ) {
        socket.addEventListener('message', readStatus);
        socket.addEventListener('close', () => {
          if (routeWatch && !routeWatch.signal.aborted) send('route-failure');
          running.clear();
          waiting.clear();
        });
      }
      return socket;
    },
  });

  window.wingmateOpenSession = (id) => {
    clearTimeout(focusTimer);
    const expires = Date.now() + 15000;
    let openedSidebar = false;
    const open = () => {
      const row = Array.from(document.querySelectorAll(rows)).find(
        (item) => sessionId(item) === id,
      );
      if (row) {
        row.click();
        return;
      }
      const opener = document.querySelector('[data-sidebar-opener]');
      if (opener && !openedSidebar) {
        openedSidebar = true;
        opener.click();
      }
      if (Date.now() < expires) focusTimer = setTimeout(open, 250);
      else send('session-unavailable');
    };
    open();
  };

  function attachAppearance() {
    const appearance = document.createElement('style');
    appearance.textContent = `
      :root {
        --dsh-mobile-safe-area-inset-top: 0px;
        --dsh-mobile-safe-area-inset-bottom: 0px;
      }
      * { -webkit-tap-highlight-color: transparent; }
    `;
    document.head.append(appearance);

    const observer = new MutationObserver(publishTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-ds-theme-source'],
    });
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-ds-dark-theme'],
    });
    publishTheme();
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', attachAppearance, {
      once: true,
    });
  else attachAppearance();
})();
