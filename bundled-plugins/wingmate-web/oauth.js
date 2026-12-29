import { parseResponseError } from '../../packages/errors/core.js';

async function handoff(action, data = {}) {
  const result = await fetch('/_wingmate/oauth/handoff', {
    method: 'POST',
    keepalive: action === 'cancel',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...data }),
    signal: AbortSignal.timeout(8000),
  });
  if (!result.ok) throw await parseResponseError(result, '无法交接登录');
  return result.status === 204 ? null : result.json();
}

async function browserOrigin(job, popup) {
  if (!popup || popup.closed) throw new Error('请允许浏览器打开授权窗口');
  const { host, task } = await handoff('start');
  if (job.cancelled) {
    handoff('cancel', { task }).catch(() => {});
    throw new Error('登录已取消');
  }
  job.task = task;
  if (popup.closed || popup.location.href !== 'about:blank')
    throw new Error('登录窗口已关闭');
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
        <form class="wm-form" hidden>
          <label class="wm-label" for="code">本机 Wingmate 显示的 6 位核对码</label>
          <input id="code" class="wm-input wm-input-otp" inputmode="numeric" autocomplete="off" pattern="[0-9]{6}" maxlength="6" required>
          <p role="alert" class="wm-alert"></p>
          <button class="wm-btn wm-btn-primary wm-btn-block">继续登录</button>
        </form>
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
  let code;
  const form = doc.querySelector('form');
  form.onsubmit = (event) => {
    event.preventDefault();
    code = doc.querySelector('input').value;
    form.querySelector('button').disabled = true;
  };
  while (!popup.closed && !job.cancelled) {
    const submitted = code;
    code = undefined;
    const result = await handoff('poll', { task, code: submitted });
    if (result?.verify && !popup.closed) {
      if (form.hidden) {
        form.hidden = false;
        open.hidden = true;
        doc.querySelector('input').focus();
      }
      if (result.incorrect) {
        form.querySelector('button').disabled = false;
        form.querySelector('[role="alert"]').textContent =
          '核对码不正确，请重新输入';
      }
    }
    if (result?.port && !popup.closed && !job.cancelled) {
      return 'http://127.0.0.1:' + result.port;
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  throw new Error('登录窗口已关闭');
}

// DSH owns the popup. Keep the handoff alive until the corresponding DSH attempt ends.
export function installBrowserLogin(reportBusy) {
  const native = window.__WINGMATE_OAUTH__;
  const remote =
    !native && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  let current;
  let starting = false;
  function finish(job, success = false) {
    if (!job || current !== job) return;
    current = undefined;
    if (success) return;
    job.cancelled = true;
    if (!job.id) job.popup?.close?.();
    if (job.task) handoff('cancel', { task: job.task }).catch(() => {});
    if (native) native(true);
  }
  function update(attempt) {
    if (!current?.id || current.id !== attempt?.id) return;
    if (['failed', 'expired', 'cancelled', 'succeeded'].includes(attempt.phase))
      finish(current, attempt.phase === 'succeeded');
  }
  async function start(browser, request, latest, cancel) {
    // BrowserLogin.dispose() operates on its latest popup, so starts must not overlap.
    if (starting) return Boolean(current);
    if (current) {
      current.popup?.focus?.();
      return true;
    }
    const busy = () => {
      reportBusy('此主机正在其他窗口或设备上登录，请先完成或取消');
      return false;
    };
    if (
      ['initializing', 'waiting-browser', 'exchanging', 'committing'].includes(
        latest()?.attempt?.phase,
      )
    )
      return busy();
    const job = {};
    current = job;
    starting = true;
    try {
      await browser.start(async () => {
        job.popup = browser.popup;
        const origin = native
          ? await native(false)
          : remote
            ? await browserOrigin(job, browser.popup)
            : location.origin;
        if (job.cancelled) {
          if (native) native(true);
          throw new Error('登录已取消');
        }
        const result = await request(origin);
        if (result.attempt) job.id = result.attempt.id;
        if (job.cancelled) {
          if (job.id) await cancel(job.id);
          throw new Error('登录已取消');
        }
        return result;
      }, latest);
      if (!job.id) {
        browser.dispose();
        finish(job);
        return busy();
      }
      update(latest()?.attempt);
      return true;
    } catch (error) {
      if (job.cancelled) return false;
      finish(job);
      throw error;
    } finally {
      starting = false;
    }
  }
  window.__WINGMATE_LOGIN__ = {
    start,
    update,
    dismiss() {
      if (current && !current.id) finish(current);
    },
  };
  const cleanup = () => finish(current);
  window.addEventListener('pagehide', cleanup);
  return () => {
    window.removeEventListener('pagehide', cleanup);
    cleanup();
    delete window.__WINGMATE_LOGIN__;
  };
}
