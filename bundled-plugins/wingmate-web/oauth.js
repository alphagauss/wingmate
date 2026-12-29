import { parseResponseError } from '../../packages/errors/core.js';

async function handoff(action, data = {}) {
  const result = await fetch('/_wingmate/oauth/handoff', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...data }),
    signal: AbortSignal.timeout(8000),
  });
  if (!result.ok) throw await parseResponseError(result, '无法交接登录');
  return result.status === 204 ? null : result.json();
}

export function installBrowserLogin() {
  if (
    window.__WINGMATE_OAUTH__ ||
    ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
  )
    return;
  let current;
  async function resolve(cancel, popup) {
    if (cancel) {
      current?.close();
      return;
    }
    if (!popup || popup.closed) throw new Error('请允许浏览器打开授权窗口');
    const { host, task } = await handoff('start');
    let delivered = false;
    try {
      if (popup.closed || popup.location.href !== 'about:blank')
        throw new Error('登录窗口已关闭');
      current = popup;
      const doc = popup.document;
      doc.title = '登录 DeepSeek · Wingmate';
      const style = doc.createElement('link');
      style.rel = 'stylesheet';
      style.href = new URL('/_wingmate/shell.css', location.origin).href;
      doc.head.append(style);
      doc.body.className = 'wm-page-center';
      doc.body.innerHTML = `<main class="wm-stage">
        <div class="wm-heading-block">
          <h1 class="wm-title">使用本机 Wingmate 登录</h1>
          <p class="wm-subtitle" role="status">在 Wingmate 中确认目标主机。登录后，凭据会保存在该主机上。</p>
          <strong class="wm-detail"></strong>
        </div>
        <a class="wm-btn wm-btn-primary wm-btn-block">打开 Wingmate</a>
        <a class="wm-btn wm-btn-block" target="_blank" rel="noopener noreferrer" href="https://github.com/alphagauss/wingmate/releases/latest">下载 Wingmate</a>
      </main>`;
      doc.querySelector('strong').textContent = location.origin;
      const open = doc.querySelector('a');
      open.href =
        'wingmate://authorize/' +
        host +
        '/' +
        task +
        '?origin=' +
        encodeURIComponent(location.origin);
      open.click();
      while (!popup.closed && current === popup) {
        const result = await handoff('poll', { task });
        if (result?.port && !popup.closed && current === popup) {
          delivered = true;
          return 'http://127.0.0.1:' + result.port;
        }
        await new Promise((done) => setTimeout(done, 1000));
      }
      throw new Error('登录窗口已关闭');
    } finally {
      if (current === popup) current = undefined;
      if (!delivered) handoff('cancel', { task }).catch(() => {});
    }
  }
  window.__WINGMATE_OAUTH__ = resolve;
  return () => {
    current?.close();
    delete window.__WINGMATE_OAUTH__;
  };
}
