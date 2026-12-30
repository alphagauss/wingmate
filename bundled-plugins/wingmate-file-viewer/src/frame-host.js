import { readViewerThemeSnapshot } from './theme.js';

let active = 0;
const waiting = new Set();

// Waiting previews hold the shared DSH bytes. Copy only when a parsing slot is available.
async function acquire(signal) {
  while (active >= 2) {
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        waiting.delete(ready);
        signal.removeEventListener('abort', abort);
      };
      const ready = () => {
        cleanup();
        resolve();
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      waiting.add(ready);
      if (signal.aborted) abort();
    });
  }
  signal.throwIfAborted();
  active++;
  return () => {
    active--;
    for (const ready of [...waiting]) ready();
  };
}

export async function mountFrame(container, base, bytes, filename, signal) {
  const release = await acquire(signal);
  try {
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const frame = document.createElement('iframe');
      frame.title = `File Viewer — ${filename}`;
      frame.src = `${base}/frame.html`;
      frame.style.cssText = 'width:100%;height:100%;border:0;display:block';
      // 搜索工具栏通过 form submit 触发检索，需开放 allow-forms；保持禁止顶层导航。
      frame.setAttribute(
        'sandbox',
        'allow-scripts allow-same-origin allow-forms allow-downloads allow-modals',
      );
      let loaded = false;
      let disposed = false;
      let visible = true;
      let stopThemeWatch = null;
      let lastThemeKey = '';
      const syncTheme = () => {
        if (!loaded || disposed || !visible || signal.aborted) return;
        const snapshot = readViewerThemeSnapshot();
        if (snapshot.key === lastThemeKey) return;
        lastThemeKey = snapshot.key;
        frame.contentWindow?.postMessage(
          {
            type: 'wingmate-preview-theme',
            theme: snapshot.theme,
            tokens: snapshot.tokens,
          },
          location.origin,
        );
      };
      const observeTheme = () => {
        if (disposed || !loaded || !visible || stopThemeWatch) return;
        const cleanups = [];
        if (typeof MutationObserver === 'function') {
          const observer = new MutationObserver(syncTheme);
          if (document.documentElement) {
            observer.observe(document.documentElement, {
              attributes: true,
              attributeFilter: ['data-ds-theme-source', 'style'],
            });
          }
          if (document.body) {
            observer.observe(document.body, {
              attributes: true,
              attributeFilter: ['data-ds-dark-theme', 'style'],
            });
          }
          cleanups.push(() => observer.disconnect());
        }
        if (typeof window.matchMedia === 'function') {
          const media = window.matchMedia('(prefers-color-scheme: dark)');
          if (typeof media?.addEventListener === 'function') {
            media.addEventListener('change', syncTheme);
            cleanups.push(() => media.removeEventListener('change', syncTheme));
          }
        }
        stopThemeWatch = () => {
          stopThemeWatch = null;
          for (const cleanup of cleanups) cleanup();
        };
      };
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        clearTimeout(timer);
        stopThemeWatch?.();
        window.removeEventListener('message', message);
        signal.removeEventListener('abort', abort);
        frame.remove();
      };
      const setVisible = (nextVisible) => {
        const normalized = Boolean(nextVisible);
        if (disposed || !loaded || visible === normalized) return;
        visible = normalized;
        if (!visible) {
          stopThemeWatch?.();
          frame.contentWindow?.postMessage(
            { type: 'wingmate-preview-visibility', visible: false },
            location.origin,
          );
          return;
        }
        observeTheme();
        syncTheme();
        frame.contentWindow?.postMessage(
          { type: 'wingmate-preview-visibility', visible: true },
          location.origin,
        );
      };
      const abort = () => {
        dispose();
        reject(signal.reason);
      };
      const fail = (error) => {
        dispose();
        reject(error);
      };
      const message = (event) => {
        if (
          event.source !== frame.contentWindow ||
          event.origin !== location.origin
        )
          return;
        if (event.data?.type === 'wingmate-preview-error')
          fail(new Error(event.data.message));
        if (event.data?.type === 'wingmate-preview-loaded') {
          loaded = true;
          clearTimeout(timer);
          window.removeEventListener('message', message);
          observeTheme();
          syncTheme();
          resolve({ setVisible, dispose });
        }
      };
      const timer = setTimeout(
        () => fail(new Error('文件预览超时 / Preview timed out')),
        60000,
      );
      window.addEventListener('message', message);
      signal.addEventListener('abort', abort, { once: true });
      frame.addEventListener(
        'load',
        () => {
          if (disposed || signal.aborted) return;
          // Transfer our copy, never detach DSH's retained buffer.
          const buffer = bytes.slice().buffer;
          const snapshot = readViewerThemeSnapshot();
          lastThemeKey = snapshot.key;
          frame.contentWindow.postMessage(
            {
              type: 'wingmate-preview-open',
              filename,
              buffer,
              locale: document.documentElement.lang || 'zh-CN',
              theme: snapshot.theme,
              tokens: snapshot.tokens,
            },
            location.origin,
            [buffer],
          );
        },
        { once: true },
      );
      container.append(frame);
      if (signal.aborted) abort();
    });
  } finally {
    release();
  }
}
