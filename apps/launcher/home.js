import {
  getWindowErrorCenter,
  normalizeError,
  parseResponseError,
  redactErrorText,
} from '/_wingmate/errors/core.js';
import {
  createInlineErrorNotice,
  mountErrorHistoryButton,
  mountErrorHost,
} from '/_wingmate/errors/dom.js';
import { installMotionVisibility } from '/_wingmate/motion/core.js';

installMotionVisibility();

const card = document.getElementById('launcher-card');
const statusBadge = document.getElementById('status-badge');
const errorHistorySlot = document.getElementById('error-history-slot');
const progress = document.getElementById('progress');
const progressTrack = document.getElementById('progress-track');
const progressFill = document.getElementById('progress-fill');
const progressMeta = document.getElementById('progress-meta');
const confirmation = document.getElementById('restart-confirmation');
const actionErrorHost = document.getElementById('action-error');
const controls = document.querySelectorAll(
  '[data-backend-action], #show-restart',
);
const messageText = document.getElementById('message');
const hintText = document.getElementById('hint');
const spinner = document.getElementById('spinner');
const details = document.getElementById('details');
const detailsSummary = document.getElementById('details-summary');
const errorText = document.getElementById('error');
const copyError = document.getElementById('copy-error');
const primaryActions = document.getElementById('primary-actions');
const start = document.getElementById('start');
const update = document.getElementById('update');
const showRestart = document.getElementById('show-restart');
const confirmUpdate = confirmation.querySelector(
  '[data-backend-action="restart"]',
);
const connectLocal = document.getElementById('connect-local');
const local = window.__WINGMATE_LOCAL_HOME__ === true;
const errorCenter = getWindowErrorCenter();
mountErrorHost({
  center: errorCenter,
  topOffset: local ? '44px' : '12px',
});
if (!local && errorHistorySlot) {
  mountErrorHistoryButton(errorHistorySlot, {
    center: errorCenter,
    compact: true,
  });
}
const actionNotice = createInlineErrorNotice(actionErrorHost, {
  center: errorCenter,
  source: local ? '本机启动页' : '远程启动页',
  dismissible: true,
});

let updateRequest;
let updateNeedsConfirmation;
let confirmedUpdate;
let copyResetTimer;
let actionSeq = 0;

function showActionError(error, title) {
  const problem = normalizeError(error);
  const heading = title || problem.message || '操作失败';
  actionSeq += 1;
  const identity = `launcher:action:${actionSeq}`;
  const detailText = [
    problem.message !== heading ? problem.message : '',
    problem.code && problem.code !== 'client_error' ? problem.code : '',
    ...problem.fields.map(
      (field) => `${field.path.join('.')}: ${field.message}`,
    ),
    problem.details,
  ]
    .filter(Boolean)
    .join('\n\n');
  errorCenter.reportErrorNotice(identity, heading, {
    source: local ? '本机启动页' : '远程启动页',
    description: detailText,
  });
  actionNotice.show(error, {
    title: heading,
    source: local ? '本机启动页' : '远程启动页',
    identity,
  });
  card.dataset.surface = 'card';
}

function setBadge(label, tone = '') {
  if (!label) {
    statusBadge.hidden = true;
    statusBadge.textContent = '';
    delete statusBadge.dataset.tone;
    return;
  }
  statusBadge.textContent = label;
  if (tone) statusBadge.dataset.tone = tone;
  else delete statusBadge.dataset.tone;
  statusBadge.hidden = false;
}

function setButtonVariant(button, variant) {
  button.classList.remove('wm-btn-primary', 'wm-btn-danger');
  if (variant === 'primary') button.classList.add('wm-btn-primary');
  else if (variant === 'danger') button.classList.add('wm-btn-danger');
}

function syncActionsVisibility() {
  const showConnect = local && !connectLocal.hidden;
  primaryActions.hidden = start.hidden && update.hidden && !showConnect;
}

copyError.addEventListener('click', async () => {
  const text = errorText.textContent;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copyError.textContent = '已复制';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(errorText);
    const selection = getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    copyError.textContent = '已选中';
  }
  clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copyError.textContent = '复制详情';
  }, 1800);
});

window.renderWingmateHome = ({
  message,
  hint,
  waiting,
  progress: progressValue,
  error,
  actions,
  target,
  delayCard,
  blocked,
}) => {
  const safeError = error === null ? null : redactErrorText(String(error));
  messageText.textContent = message;
  hintText.textContent = hint;
  hintText.hidden = !hint;
  spinner.hidden = !waiting;
  details.hidden = safeError === null;
  if (safeError === null) details.open = false;
  errorText.textContent = safeError ?? '';
  const forceToolchain = actions === 'force-toolchain';
  const retry =
    actions === 'retry' || actions === 'retry-reopen' || forceToolchain;
  detailsSummary.textContent = forceToolchain
    ? '查看占用进程详情'
    : '查看错误详情';
  start.hidden = !retry && actions !== 'start';
  start.textContent = retry ? '重试' : '启动后台';
  start.dataset.backendAction =
    actions === 'retry-reopen' ? 'retry-reopen' : 'start';
  const idleUpdate = actions === 'update-idle';
  const desktopUpdate = actions === 'update-desktop';
  const runningUpdate = actions === 'update';
  updateNeedsConfirmation = idleUpdate || desktopUpdate || forceToolchain;
  update.hidden = !runningUpdate && !updateNeedsConfirmation;
  updateRequest = {
    action: forceToolchain
      ? 'force-toolchain'
      : desktopUpdate
        ? 'update-desktop'
        : 'restart',
    expected: target,
    blocked,
  };
  if (!update.hidden) {
    const continueButton = update.querySelector(
      '[data-backend-action="continue"]',
    );
    continueButton.hidden = forceToolchain;
    continueButton.textContent = idleUpdate ? '继续并启动' : '继续使用';
    showRestart.textContent = forceToolchain
      ? '结束这些进程并更新'
      : desktopUpdate
        ? '更新桌面'
        : idleUpdate
          ? '更新并启动'
          : '重启并更新';
    if (forceToolchain) {
      setButtonVariant(showRestart, 'danger');
    } else if (desktopUpdate || idleUpdate) {
      setButtonVariant(continueButton, 'outline');
      setButtonVariant(showRestart, 'primary');
      if (update.firstElementChild !== showRestart) update.prepend(showRestart);
    } else {
      setButtonVariant(continueButton, 'primary');
      setButtonVariant(showRestart, 'outline');
      if (update.firstElementChild !== continueButton)
        update.prepend(continueButton);
    }
  }
  if (updateNeedsConfirmation) {
    document.getElementById('restart-title').textContent = forceToolchain
      ? '结束这些进程并更新？'
      : desktopUpdate
        ? '更新桌面？'
        : '更新管理服务并启动后台？';
    document.getElementById('restart-hint').textContent = forceToolchain
      ? safeError
      : desktopUpdate
        ? '后台任务会继续运行。'
        : '已启用的远程连接会短暂中断。';
    setButtonVariant(confirmUpdate, forceToolchain ? 'danger' : 'primary');
  }
  if (
    confirmation.open &&
    (!updateNeedsConfirmation ||
      JSON.stringify(confirmedUpdate) !== JSON.stringify(updateRequest))
  )
    confirmation.close();
  actionNotice.clear();
  for (const button of controls) button.disabled = waiting;

  if (safeError) {
    errorCenter.reportErrorNotice(
      `launcher:state:${actions || 'error'}:${message}`,
      message || '启动异常',
      {
        source: local ? '本机启动页' : '远程启动页',
        description: safeError,
        overlay: false,
      },
    );
  }

  const measured =
    waiting &&
    typeof progressValue === 'number' &&
    Number.isFinite(progressValue);
  const minimal = Boolean(
    waiting && !measured && !hint && safeError === null && !actions,
  );
  card.dataset.surface = minimal ? 'minimal' : 'card';
  progress.hidden = !waiting || minimal;
  if (measured) {
    const percent = Math.max(0, Math.min(100, Math.round(progressValue)));
    progressFill.classList.remove('wm-progress-indeterminate');
    progressFill.style.transform = `scaleX(${percent / 100})`;
    progressTrack.setAttribute('aria-label', message || '进度');
    progressTrack.setAttribute('aria-valuemin', '0');
    progressTrack.setAttribute('aria-valuemax', '100');
    progressTrack.setAttribute('aria-valuenow', String(percent));
    progressTrack.setAttribute('aria-valuetext', `${percent}%`);
    progressMeta.textContent = `${percent}%`;
    progressMeta.hidden = false;
  } else {
    progressFill.classList.add('wm-progress-indeterminate');
    progressFill.style.transform = '';
    progressTrack.setAttribute('aria-label', message || '进度');
    progressTrack.removeAttribute('aria-valuemin');
    progressTrack.removeAttribute('aria-valuemax');
    progressTrack.removeAttribute('aria-valuenow');
    progressTrack.removeAttribute('aria-valuetext');
    progressMeta.textContent = '';
    progressMeta.hidden = true;
  }
  if (minimal) {
    setBadge('');
  } else if (forceToolchain) {
    setBadge('需要处理', 'danger');
  } else if (runningUpdate || idleUpdate || desktopUpdate) {
    setBadge('可用更新', 'accent');
  } else if (safeError !== null || retry) {
    setBadge('启动异常', 'danger');
  } else if (actions === 'start') {
    setBadge('');
  } else if (waiting) {
    setBadge('处理中', 'accent');
  } else {
    setBadge('会话失效', 'warning');
  }
  syncActionsVisibility();
  if (!delayCard) delete document.documentElement.dataset.wingmateHomePending;
};

if (local) {
  connectLocal.hidden = false;
  syncActionsVisibility();
  connectLocal.addEventListener('click', () => {
    window.__TAURI_INTERNALS__
      .invoke('open_connections')
      .catch((error) => showActionError(error, '无法打开远程连接'));
  });
  if (window.__WINGMATE_HOME_STATUS__) {
    const pendingStatus = window.__WINGMATE_HOME_STATUS__;
    delete window.__WINGMATE_HOME_STATUS__;
    window.renderWingmateHome(pendingStatus);
  }
} else {
  document.documentElement.dataset.remoteLauncher = '';
  let phase;
  let pending = false;
  const state = {
    stopped: ['后台已停止', '启动后将自动打开工作台。', false, 'start'],
    starting: ['正在启动后台…', '后台就绪后将自动打开工作台。', true, ''],
    stopping: ['正在停止后台…', '', true, ''],
    unavailable: ['暂时无法读取主机状态', '正在重新连接。', true, ''],
  };
  async function refresh() {
    try {
      const response = await fetch('/_wingmate/status', {
        signal: AbortSignal.timeout(5000),
      });
      if (response.status === 401) {
        window.renderWingmateHome({
          message: '连接已失效',
          hint: '请从主机获取新的配对链接。',
          waiting: false,
          error: null,
          actions: '',
        });
        return;
      }
      if (!response.ok) throw await parseResponseError(response);
      const { phase: next } = await response.json();
      if (!pending || next === 'running') render(next);
    } catch {
      if (!pending) render('unavailable');
    }
    setTimeout(refresh, 1800);
  }
  function render(next) {
    if (next === 'running') {
      location.replace('/');
      return;
    }
    if (phase === next) return;
    phase = next;
    const [message, hint, waiting, actions] = state[next] ?? state.unavailable;
    window.renderWingmateHome({
      message,
      hint,
      waiting: waiting || pending,
      error: null,
      actions,
    });
  }
  start.addEventListener('click', async () => {
    if (pending) return;
    pending = true;
    render('starting');
    try {
      const response = await fetch('/_wingmate/manage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start' }),
      });
      if (!response.ok)
        throw await parseResponseError(response, '后台启动失败，请重试');
      render((await response.json()).phase);
    } catch (error) {
      pending = false;
      render('stopped');
      showActionError(error, '后台启动失败');
    } finally {
      pending = false;
      start.disabled = phase !== 'stopped';
    }
  });
  refresh();
}

// The modal makes elements outside it inert, including the custom window controls.
confirmation.addEventListener('toggle', () => {
  const titlebar = document.querySelector('[data-wingmate-titlebar]');
  if (titlebar)
    (confirmation.open ? confirmation : document.body).append(titlebar);
});

for (const control of local ? controls : []) {
  control.addEventListener('click', async () => {
    if (control === showRestart && updateNeedsConfirmation) {
      confirmedUpdate = updateRequest;
      confirmation.showModal();
      return;
    }
    const request =
      control === showRestart
        ? updateRequest
        : control === confirmUpdate
          ? confirmedUpdate
          : { action: control.dataset.backendAction };
    if (confirmation.open) confirmation.close();
    actionNotice.clear();
    for (const button of controls) button.disabled = true;
    try {
      await window.__TAURI_INTERNALS__.invoke('home_backend', request);
    } catch (error) {
      showActionError(error, '后台操作失败');
      for (const button of controls) button.disabled = false;
    }
  });
}
