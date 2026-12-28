import { normalizeError } from './_wingmate/errors/core.js';
import { LOADING_DELAY_MS } from './_wingmate/motion/core.js';
import { mountPicker } from './picker.js';

const byId = (id) => document.getElementById(id);

function errorMessageOf(error) {
  return normalizeError(error).message;
}

function isCancelledError(error) {
  const problem = normalizeError(error);
  return problem.code === 'cancelled' || problem.message === '连接已取消';
}

function reportTransportMainError(invoke, error, title, source = '远端连接') {
  const problem = normalizeError(error);
  const heading = title || problem.message || '连接失败';
  const details = [
    problem.message !== heading ? problem.message : '',
    ...problem.fields.map(
      (field) => `${field.path.join('.')}: ${field.message}`,
    ),
    problem.details,
  ]
    .filter(Boolean)
    .join('\n\n');
  invoke('report_main_error', {
    report: {
      title: heading,
      source,
      identity: null,
      details: details || null,
      code:
        problem.code && problem.code !== 'client_error' ? problem.code : null,
      overlay: false,
    },
  }).catch(() => {});
}

const installStageLabels = {
  check: '正在检查连接',
  login: '正在验证身份',
  prepare: '正在准备远端 Wingmate',
  download: '正在下载发行包',
  transfer: '正在传输发行包',
  verify: '正在校验并安装',
  connect: '正在打开工作台',
  ready: '远端 Wingmate 已就绪',
};

const updateStageLabels = {
  check: '正在准备更新',
  login: '正在验证身份',
  prepare: '正在启动新版服务',
  download: '正在下载新版发行包',
  transfer: '正在传输新版发行包',
  verify: '正在校验并替换',
  connect: '正在打开工作台',
  ready: '远端 Wingmate 已更新',
};

const checkStageLabels = {
  check: '正在连接主机',
  login: '正在验证身份',
  prepare: '正在获取远端版本并对比最新版',
};

const runtimeStateLabels = {
  business_running: '业务后台运行中',
  service_running: '管理服务运行中',
  stopped: '服务未启动',
  unknown: '服务状态未知',
};

const stepOrder = ['download', 'transfer', 'verify', 'connect'];

const checkIconSvg =
  '<svg class="feedback-icon" viewBox="0 0 18 18" fill="none" aria-hidden="true"><circle cx="9" cy="9" r="7.5" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.4"/><path d="m5.8 9.2 2.1 2.2 4.3-4.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function isCancelLocked(state) {
  return (
    state?.stage === 'verify' ||
    (state?.operation === 'update' && state?.stage === 'prepare')
  );
}

export function createProgressCard(ariaLabel) {
  const card = byId(
    'install-progress-template',
  ).content.firstElementChild.cloneNode(true);
  if (ariaLabel) {
    card.querySelector('.progress-track').setAttribute('aria-label', ariaLabel);
  }
  return card;
}

function formatBytes(completed, total, speed) {
  const mib = (size) => (size / 1048576).toFixed(1);
  const rate =
    speed > 0
      ? speed >= 1048576
        ? ` · ${(speed / 1048576).toFixed(1)} MiB/s`
        : ` · ${Math.max(1, Math.round(speed / 1024))} KiB/s`
      : '';
  return `${mib(completed)} / ${mib(total)} MiB${rate}`;
}

function endpoint({ username, host, port }) {
  const address =
    host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return username + '@' + address + ':' + port;
}

function textElement(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function makeFeedbackHeader(title, tone, badgeText, badgeTone) {
  const head = textElement('div', '', 'feedback-head');
  const group = textElement('span', '', 'feedback-title');
  if (tone === 'success') {
    group.insertAdjacentHTML('beforeend', checkIconSvg);
  }
  const heading = textElement('strong', title);
  heading.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  group.append(heading);
  head.append(group);
  if (badgeText) {
    const badge = textElement('span', badgeText, 'feedback-badge');
    if (badgeTone) badge.dataset.tone = badgeTone;
    head.append(badge);
  }
  return head;
}

function feedback(view, tone, title, ...children) {
  view.dataset.tone = tone;
  const heading = textElement('strong', title);
  heading.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  view.replaceChildren(heading, ...children);
  view.hidden = false;
}

function makePackageDetails(
  targetName,
  offer,
  path,
  cached,
  downloaded,
  runtimeState,
) {
  const details = document.createElement('dl');
  const packageLabel = [offer.asset, `${Math.ceil(offer.size / 1048576)} MiB`]
    .filter(Boolean)
    .join(' · ');
  const rows = [
    ['目标', targetName, false],
    ['安装包', packageLabel, 'package'],
    ['位置', path, 'mono'],
  ];
  if (runtimeState) {
    rows.push([
      '状态',
      runtimeStateLabels[runtimeState] ?? runtimeStateLabels.unknown,
      false,
    ]);
  }
  for (const [key, value, mode] of rows) {
    details.append(textElement('dt', key, 'muted'));
    const dd = textElement('dd', value, mode === 'mono' ? 'mono' : '');
    if (mode === 'package') {
      if (cached) {
        dd.append(textElement('span', '本机已缓存', 'inline-pill'));
      } else if (downloaded > 0) {
        dd.append(
          textElement(
            'span',
            `已下载 ${(downloaded / 1048576).toFixed(1)} MiB`,
            'inline-pill',
          ),
        );
      }
    }
    details.append(dd);
  }
  return details;
}

function showPausedDownload(
  view,
  { targetName, offer, completed, total, onResume, onDismiss },
) {
  const mib = (size) => (size / 1048576).toFixed(1);
  view.dataset.tone = 'confirm';
  const head = makeFeedbackHeader('下载已暂停', 'confirm', offer?.tag);
  const progressText =
    total > 0
      ? `已下载 ${mib(completed)} / ${mib(total)} MiB`
      : '已保留断点，可随时继续下载';
  const detail = [targetName, offer?.asset, progressText]
    .filter(Boolean)
    .join(' · ');
  const actions = textElement('div', '', 'feedback-actions');
  const dismissBtn = textElement('button', '取消');
  dismissBtn.type = 'button';
  dismissBtn.addEventListener('click', onDismiss);
  const resumeBtn = textElement('button', '继续下载', 'primary');
  resumeBtn.type = 'button';
  resumeBtn.addEventListener('click', onResume);
  actions.append(dismissBtn, resumeBtn);
  view.replaceChildren(head, textElement('p', detail, 'muted'), actions);
  view.hidden = false;
  resumeBtn.focus();
}

function showInstall(
  view,
  { offer, path, cached, downloaded = 0 },
  targetName,
  fromCheck = false,
) {
  view.dataset.tone = 'confirm';
  const head = makeFeedbackHeader(
    fromCheck ? '未检测到 Wingmate' : '安装 Wingmate 后连接',
    'confirm',
    offer.tag,
  );
  const details = makePackageDetails(
    targetName,
    offer,
    path,
    cached,
    downloaded,
    null,
  );
  view.replaceChildren(head, details);
  view.hidden = false;
}

function showUpdateAvailable(
  view,
  check,
  { targetName, isCurrentHost, onUpdate, onDismiss },
) {
  view.dataset.tone = 'confirm';
  const badge = check.currentVersion
    ? `v${check.currentVersion} → ${check.offer.tag}`
    : check.offer.tag;
  const head = makeFeedbackHeader(
    check.versionUnrecognized ? '重新安装最新版' : '发现新版本',
    'confirm',
    badge,
  );
  const details = makePackageDetails(
    targetName,
    check.offer,
    check.path,
    check.cached,
    check.downloaded ?? 0,
    check.runtimeState,
  );
  const children = [head, details];
  const notes = [];
  if (check.versionUnrecognized) {
    notes.push('无法识别远端当前版本，可直接覆盖安装最新版。');
  }
  if (check.runtimeState === 'business_running') {
    notes.push('远端后台正在运行，更新时会重启后台并中断当前任务。');
  }
  if (isCurrentHost) {
    notes.push('当前正连接此主机，更新重启会暂时断开工作台。');
  }
  if (check.clearsCustomPath) {
    notes.push('将安装到默认位置并改用默认路径。');
  }
  if (notes.length) {
    children.push(textElement('p', notes.join(' '), 'feedback-note'));
  }
  const actions = textElement('div', '', 'feedback-actions');
  const dismissBtn = textElement('button', '暂不更新');
  dismissBtn.type = 'button';
  dismissBtn.addEventListener('click', onDismiss);
  const actionLabel =
    !check.cached && check.downloaded > 0
      ? '继续下载并更新'
      : check.versionUnrecognized
        ? '重新安装'
        : check.runtimeState === 'business_running' ||
            check.runtimeState === 'service_running'
          ? '更新并重启'
          : '立即更新';
  const updateBtn = textElement('button', actionLabel, 'primary');
  updateBtn.type = 'button';
  updateBtn.addEventListener('click', () => onUpdate(check.offer));
  actions.append(dismissBtn, updateBtn);
  children.push(actions);
  view.replaceChildren(...children);
  view.hidden = false;
  updateBtn.focus();
}

function renderUpdateCheck(
  view,
  check,
  { targetName, isCurrentHost, onMissing, onUpdate, onDismiss },
) {
  if (check.result === 'missing') {
    showInstall(view, check, targetName, true);
    onMissing(check.offer);
    return;
  }
  if (check.result === 'update_available') {
    showUpdateAvailable(view, check, {
      targetName,
      isCurrentHost,
      onUpdate,
      onDismiss,
    });
    return;
  }
  const stateLabel =
    runtimeStateLabels[check.runtimeState] ?? runtimeStateLabels.unknown;
  const upToDate = check.result === 'up_to_date';
  view.dataset.tone = upToDate ? 'success' : 'notice';
  const head = makeFeedbackHeader(
    upToDate ? '已是最新版本' : '无需更新',
    view.dataset.tone,
    `v${check.currentVersion}`,
    upToDate ? 'success' : undefined,
  );
  const detail = upToDate
    ? `${targetName} · ${stateLabel}`
    : `${targetName} · 当前版本不低于最新正式版 ${check.latestTag}（${stateLabel}）`;
  view.replaceChildren(head, textElement('p', detail, 'muted'));
  view.hidden = false;
}

export function renderProgressCard(card, state) {
  const stageEl = card.querySelector('.install-stage');
  const percentEl = card.querySelector('.progress-percent');
  const targetEl = card.querySelector('.progress-target');
  const trackEl = card.querySelector('.progress-track');
  const barEl = card.querySelector('.progress-bar');
  const bytesEl = card.querySelector('.install-bytes');
  const hintEl = card.querySelector('.progress-hint');
  const stepsEl = card.querySelector('.progress-steps');
  const readyActions = card.querySelector('.ready-actions');
  const updating = state.operation === 'update';
  const checking = Boolean(state.checking);
  const showSteps =
    state.operation === 'update' ||
    state.operation === 'install' ||
    (!state.operation && Boolean(state.installing));

  if (state.stage === 'ready') {
    card.dataset.state = 'ready';
    stageEl.textContent = updating
      ? state.version
        ? `已更新至 ${state.version}`
        : updateStageLabels.ready
      : installStageLabels.ready;
    percentEl.textContent = bytesEl.textContent = hintEl.textContent = '';
    targetEl.textContent = `${state.target ? `${state.target} · ` : ''}${
      updating
        ? '新版服务已就绪，可随时进入工作台'
        : '安装已完成，可随时进入工作台'
    }`;
    targetEl.hidden = false;
    stepsEl.hidden = true;
    readyActions.hidden = false;
    return;
  }

  readyActions.hidden = true;
  const labels = checking
    ? checkStageLabels
    : updating
      ? updateStageLabels
      : installStageLabels;
  const text =
    state.stageLabel ??
    (state.cancelling && !isCancelLocked(state)
      ? state.paused || state.stage === 'download'
        ? '正在暂停下载'
        : updating
          ? '正在取消更新'
          : checking
            ? '正在取消检查'
            : '正在取消连接'
      : (labels[state.stage] ?? (updating ? '正在更新' : '正在连接')));
  if (stageEl.textContent !== text) stageEl.textContent = text;
  const showPackageMeta =
    state.stage === 'download' || state.stage === 'transfer';
  const targetParts = showSteps
    ? [
        state.target,
        showPackageMeta ? state.asset : null,
        state.version,
      ].filter(Boolean)
    : [];
  targetEl.textContent = targetParts.join(' · ');
  targetEl.hidden = !targetEl.textContent;

  const measured = state.total != null && state.total > 0;
  card.dataset.state = measured ? 'determinate' : 'indeterminate';
  if (measured) {
    const percent = Math.min(
      100,
      Math.floor((state.completed * 100) / state.total),
    );
    percentEl.textContent = `${percent}%`;
    barEl.style.transform = `scaleX(${percent / 100})`;
    trackEl.setAttribute('aria-valuenow', String(percent));
    trackEl.setAttribute('aria-valuetext', `${percent}%`);
    bytesEl.textContent = formatBytes(
      state.completed,
      state.total,
      state.bytesPerSecond,
    );
  } else {
    percentEl.textContent = barEl.style.transform = '';
    trackEl.removeAttribute('aria-valuenow');
    trackEl.removeAttribute('aria-valuetext');
    bytesEl.textContent = state.bytesText ?? '';
  }

  hintEl.textContent =
    state.hint ??
    (showSteps && !state.cancelling ? '收起浮窗后会在后台继续' : '');
  stepsEl.hidden = !showSteps;
  if (showSteps) {
    const stepNames = updating
      ? { download: '下载', transfer: '传输', verify: '替换', connect: '启动' }
      : { download: '下载', transfer: '传输', verify: '安装', connect: '连接' };
    const current = {
      download: 0,
      transfer: 1,
      verify: 2,
      prepare: 3,
      connect: 3,
    }[state.stage];
    for (const item of stepsEl.children) {
      const labelNode = item.querySelector('.step-label');
      if (labelNode && stepNames[item.dataset.step]) {
        labelNode.textContent = stepNames[item.dataset.step];
      }
      const idx = stepOrder.indexOf(item.dataset.step);
      item.dataset.status =
        current == null
          ? 'pending'
          : idx < current
            ? 'done'
            : idx === current
              ? 'active'
              : 'pending';
    }
  }
}

export function setupTransports({
  invoke,
  supportsWsl,
  initialProfiles,
  currentTarget,
  close,
  passwordEye,
  showTab,
  activateConnectTab,
  wireTabs,
  onBusy,
  isBusy,
  onActivity,
}) {
  const methods = [...document.querySelectorAll('#methods button')];
  byId('wsl-method').hidden = !supportsWsl;
  const navigation = [
    ...document.querySelectorAll('#panel-tabs button'),
    ...methods,
  ];
  let sequence = 0;
  let active;
  let enteringReady = false;
  let hydrated = false;
  let hydrating = false;
  let hasPendingSnapshot = false;
  let pendingSnapshot;

  const sectionOf = (kind) =>
    kind === 'ssh'
      ? { form: ssh, view: sshFeedback, cancel: sshCancel }
      : { form: wsl, view: wslFeedback, cancel: wslCancel };

  function cancelTextFor(state) {
    if (
      (state.operation === 'update' ||
        state.operation === 'install' ||
        state.installing) &&
      state.stage === 'download'
    ) {
      return state.cancelling ? '正在暂停…' : '暂停下载';
    }
    if (state.operation === 'update') {
      return isCancelLocked(state) ? '正在完成更新' : '取消更新';
    }
    if (state.operation === 'install' || state.installing) {
      return isCancelLocked(state) ? '正在完成安装' : '取消连接';
    }
    return state.checking ? '取消检查' : '取消连接';
  }

  function releaseJob(job, { keepFeedback = false, focusSubmit = false } = {}) {
    if (!job) return;
    if (!keepFeedback && job.view.dataset.tone === 'progress')
      job.view.hidden = true;
    job.cancel.hidden = true;
    for (const tab of job.lockedTabs) tab.removeAttribute('aria-disabled');
    for (const control of job.inputs) control.disabled = false;
    onBusy(false);
    if (focusSubmit) job.form.querySelector('[type="submit"]')?.focus();
  }

  function clearActive(options) {
    if (!active) return;
    const prev = active;
    active = undefined;
    releaseJob(prev, options);
    return prev;
  }

  function attachJob(kind, snapshot, ownRequest = false) {
    const { form, view, cancel } = sectionOf(kind);
    const operation =
      snapshot?.operation ?? (snapshot?.installing ? 'install' : 'connect');
    const installing =
      Boolean(snapshot?.installing) ||
      operation === 'install' ||
      operation === 'update';
    const checking = Boolean(snapshot?.checking);
    onBusy(true);
    const inputs = [
      ...form
        .closest('.transport-section')
        .querySelectorAll('input, select, button'),
    ].filter((control) => control !== cancel && !control.disabled);
    for (const control of inputs) control.disabled = true;
    const lockedTabs = installing ? methods : navigation;
    for (const tab of lockedTabs) tab.setAttribute('aria-disabled', 'true');
    const card = createProgressCard();
    const job = {
      id: ++sequence,
      jobId: snapshot?.id ?? null,
      kind,
      target: snapshot?.target ?? '',
      installing,
      operation,
      version: snapshot?.version ?? null,
      asset: snapshot?.asset ?? null,
      checking,
      stage: snapshot?.stage ?? 'check',
      completed: snapshot?.completed ?? 0,
      total: snapshot?.total ?? null,
      cancelling: Boolean(snapshot?.cancelling),
      paused: false,
      running: true,
      ownRequest,
      form,
      view,
      cancel,
      card,
      inputs,
      lockedTabs,
    };
    active = job;
    view.dataset.tone = 'progress';
    view.replaceChildren(card);
    view.hidden = false;
    cancel.textContent = cancelTextFor(job);
    cancel.hidden = false;
    cancel.disabled = !snapshot || isCancelLocked(job);
    renderProgressCard(
      card,
      snapshot ?? {
        stage: 'check',
        operation,
        checking,
        completed: 0,
        total: null,
      },
    );
    return job;
  }

  function renderTerminal(snapshot) {
    const { view } = sectionOf(snapshot.kind);
    const updating = snapshot.operation === 'update';
    const dismiss = () =>
      invoke('cancel_transport_connection', { jobId: snapshot.id });
    if (snapshot.error) {
      const btn = textElement('button', '知道了');
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        await dismiss().catch(() => {});
        view.hidden = true;
      });
      const actions = textElement('div', '', 'ready-actions');
      actions.append(btn);
      feedback(
        view,
        'error',
        snapshot.target
          ? `${snapshot.target} ${updating ? '更新失败' : '安装失败'}`
          : updating
            ? '更新失败'
            : '连接失败',
        textElement('p', snapshot.error, 'muted'),
        actions,
      );
      return;
    }
    const card = createProgressCard();
    renderProgressCard(card, snapshot);
    const enterBtn = card.querySelector('.ready-enter');
    const dismissBtn = card.querySelector('.ready-dismiss');
    enterBtn.addEventListener('click', async () => {
      if (enteringReady) return;
      enteringReady = enterBtn.disabled = dismissBtn.disabled = true;
      try {
        await invoke('enter_ready_transport', { jobId: snapshot.id });
      } catch (error) {
        if (view.dataset.tone !== 'error') {
          renderTerminal({ ...snapshot, error: errorMessageOf(error) });
          reportTransportMainError(invoke, error, '进入远端工作台失败');
        }
      } finally {
        enteringReady = false;
      }
    });
    dismissBtn.addEventListener('click', async () => {
      dismissBtn.disabled = enterBtn.disabled = true;
      await dismiss().catch(() => {});
      view.hidden = true;
    });
    view.dataset.tone = 'ready';
    view.replaceChildren(card);
    view.hidden = false;
  }

  async function ensureMethodVisible(kind, snapshot) {
    activateConnectTab();
    if (kind === 'ssh') {
      showTab(methods, byId('ssh-method'));
      await openSsh();
      const profile =
        snapshot?.profileId &&
        profiles?.ssh.find((entry) => entry.id === snapshot.profileId);
      if (profile) showSsh('saved', profile, false);
      else if (ssh.hidden) showSsh('new', undefined, false);
    } else if (kind === 'wsl' && supportsWsl) {
      showTab(methods, byId('wsl-method'));
      await ensureWslLoaded();
      if (
        snapshot?.target &&
        [...wslDistro.options].some((opt) => opt.value === snapshot.target)
      ) {
        wslDistro.value = snapshot.target;
        wslDistroPicker.sync();
        wslConnect.disabled = false;
        wslCheckUpdate.disabled = false;
      }
    }
  }

  function applySnapshot(snapshot) {
    onActivity?.(snapshot);
    if (!snapshot) {
      if (active && !active.ownRequest) {
        const prev = clearActive({ keepFeedback: active.cancelling });
        if (prev?.cancelling) {
          if (prev.paused) {
            feedback(
              prev.view,
              'notice',
              '下载已暂停',
              textElement(
                'p',
                '已保留已下载部分，重新检查更新即可继续下载。',
                'muted',
              ),
            );
          } else {
            feedback(
              prev.view,
              'notice',
              prev.operation === 'update' ? '已取消更新' : '已取消连接',
            );
          }
        }
      }
      return;
    }
    if (snapshot.error || snapshot.stage === 'ready') {
      if (snapshot.error && active?.ownRequest && !active.installing) return;
      clearActive({ keepFeedback: true });
      renderTerminal(snapshot);
      return;
    }
    if (!active) attachJob(snapshot.kind, snapshot, false);
    active.jobId ??= snapshot.id;
    if (active.jobId !== snapshot.id) return;
    active.target = snapshot.target || active.target;
    active.installing = Boolean(snapshot.installing);
    active.operation = snapshot.operation ?? active.operation;
    active.version = snapshot.version ?? active.version;
    active.asset = snapshot.asset ?? active.asset;
    active.stage = snapshot.stage;
    active.completed = snapshot.completed ?? active.completed;
    active.total = snapshot.total ?? active.total;
    active.cancelling = Boolean(snapshot.cancelling);
    active.cancel.disabled = active.cancelling || isCancelLocked(active);
    active.cancel.textContent = cancelTextFor(active);
    renderProgressCard(active.card, {
      ...snapshot,
      paused: active.paused,
      checking: active.checking,
    });
  }

  window.addEventListener('wingmate:transport-state', ({ detail }) => {
    if (!hydrated) {
      pendingSnapshot = detail;
      hasPendingSnapshot = true;
      return;
    }
    applySnapshot(detail);
  });

  async function run(kind, form, view, cancel, options, task) {
    if (isBusy()) return;
    const {
      operation = 'connect',
      version = null,
      asset = null,
      offer = null,
      onResume = null,
      checking = false,
      target = '',
    } = options;
    const installing = operation === 'install' || operation === 'update';
    const job = attachJob(
      kind,
      {
        id: null,
        kind,
        target,
        installing,
        operation,
        version,
        asset,
        checking,
        stage: 'check',
        completed: 0,
        total: null,
        cancelling: false,
      },
      true,
    );
    let result;
    let paused = false;
    try {
      result = await task(job.id);
    } catch (error) {
      if (view.dataset.tone !== 'error') {
        if (isCancelledError(error)) {
          if (job.paused) {
            paused = true;
            if (onResume) {
              showPausedDownload(view, {
                targetName: target,
                offer,
                completed: job.completed,
                total: job.total || offer?.size || 0,
                onResume,
                onDismiss: () => {
                  view.hidden = true;
                },
              });
            } else {
              feedback(
                view,
                'notice',
                '下载已暂停',
                textElement(
                  'p',
                  '已保留已下载部分，重新检查更新即可继续下载。',
                  'muted',
                ),
              );
            }
          } else {
            feedback(
              view,
              'notice',
              operation === 'update'
                ? '已取消更新'
                : checking
                  ? '已取消检查'
                  : '已取消连接',
            );
          }
        } else {
          const title =
            operation === 'update'
              ? '更新失败'
              : checking
                ? '检查更新失败'
                : '连接失败';
          feedback(
            view,
            'error',
            title,
            textElement('p', errorMessageOf(error), 'muted'),
          );
          reportTransportMainError(
            invoke,
            error,
            `${target || '远端主机'} · ${title}`,
          );
        }
      }
    } finally {
      if (active === job) {
        clearActive({
          keepFeedback:
            paused ||
            view.dataset.tone !== 'progress' ||
            result?.status === 'ready',
          focusSubmit: !paused && !checking && operation !== 'update',
        });
      }
    }
  }

  async function cancelConnection() {
    if (!active || active.cancel.disabled) return;
    const job = active;
    job.paused =
      job.stage === 'download' &&
      (job.operation === 'update' ||
        job.operation === 'install' ||
        job.installing);
    job.cancelling = true;
    job.cancel.disabled = true;
    job.cancel.textContent = cancelTextFor(job);
    renderProgressCard(job.card, {
      stage: job.stage,
      target: job.target,
      asset: job.asset,
      version: job.version,
      installing: job.installing,
      operation: job.operation,
      checking: job.checking,
      cancelling: true,
      paused: job.paused,
      completed: job.completed,
      total: job.total,
    });
    try {
      await invoke('cancel_transport_connection', {
        id: job.ownRequest ? job.id : undefined,
        jobId: job.jobId ?? undefined,
      });
    } catch (error) {
      if (active !== job) return;
      job.paused = false;
      job.cancelling = false;
      job.cancel.disabled = isCancelLocked(job);
      job.cancel.textContent = cancelTextFor(job);
      job.card.querySelector('.install-stage').textContent =
        errorMessageOf(error);
      reportTransportMainError(invoke, error, '取消连接失败');
    }
  }

  const ssh = byId('ssh-form');
  const sshHosts = byId('ssh-hosts');
  const sshPicker = byId('ssh-saved');
  const savedHosts = mountPicker(sshPicker, removeSshHost);
  const sshRecordError = byId('ssh-record-error');
  const sshNew = byId('ssh-new');
  const sshHost = byId('ssh-host');
  const sshAuth = byId('ssh-auth');
  const authentication = mountPicker(sshAuth);
  const sshKey = byId('ssh-key');
  const sshSecret = byId('ssh-secret');
  const sshSecretField = byId('ssh-secret-field');
  const rememberSecret = byId('ssh-remember-secret');
  const sshPath = byId('ssh-wingmate');
  const sshFeedback = byId('ssh-feedback');
  const sshConnect = ssh.querySelector('[type="submit"]');
  const sshCheckUpdate = byId('ssh-check-update');
  const sshCheckLabel = sshCheckUpdate.querySelector('span');
  const sshCancel = byId('ssh-cancel');
  const sshBack = byId('ssh-back');
  const sshEdit = byId('ssh-edit');
  const sshLabel = byId('ssh-label');
  const hideSecret = passwordEye(sshSecret);
  let profiles = initialProfiles ?? undefined;
  let profilesPromise = profiles ? Promise.resolve() : undefined;
  let profilesError;
  let sshMode = 'list';
  let selected;
  let fingerprint;
  let sshOffer;
  let enteringSecret = false;

  function loadProfiles(force = false) {
    if (force) profilesPromise = undefined;
    profilesPromise ??= invoke('transport_profiles')
      .then((result) => {
        profiles = result;
      })
      .catch((error) => {
        profilesError = errorMessageOf(error);
        profiles = { ssh: [], wsl: null };
      });
    return profilesPromise;
  }

  window.addEventListener('wingmate:connection-records', async () => {
    if (!sshOpened && !wslOpened) return;
    await loadProfiles(true);
    if (sshOpened && profiles) {
      renderSshHosts();
      if (selected) {
        const refreshed = profiles.ssh.find(
          (entry) => entry.id === selected.id,
        );
        if (refreshed) {
          selected = refreshed;
          sshPath.value = refreshed.target.executable ?? '';
          if (
            sshMode === 'saved' &&
            refreshed.hasCredential &&
            !sshSecret.value
          ) {
            enteringSecret = false;
            describeAuth();
          }
        }
      }
      savedHosts.sync();
    }
    if (wslOpened && profiles && wslDistro.value === profiles.wsl?.distro) {
      wslPath.value = profiles.wsl.executable ?? '';
    }
  });

  function sshAuthMethod() {
    return sshMode === 'saved' ? selected.target.auth : sshAuth.value;
  }

  function describeAuth() {
    const auth = sshAuthMethod();
    const key = auth === 'key';
    const password = auth === 'password';
    byId('ssh-key-field').hidden = !key || sshMode === 'saved';
    sshKey.required = key && sshMode !== 'saved';
    const usingCredential =
      sshMode === 'saved' && selected.hasCredential && !enteringSecret;
    byId('ssh-use-credential').hidden = !usingCredential;
    byId('ssh-credential-label').textContent = key
      ? '已保存私钥口令'
      : '已保存密码';
    sshSecretField.hidden =
      sshMode === 'edit' || usingCredential || !(password || key);
    byId('ssh-secret-label').textContent = key ? '私钥口令（可选）' : '密码';
    byId('ssh-remember-label').textContent = key ? '保存私钥口令' : '保存密码';
    sshSecret.required = password && !sshSecretField.hidden;
  }

  function resetSshFeedback() {
    fingerprint = sshOffer = undefined;
    sshConnect.textContent = sshMode === 'edit' ? '保存更改' : '连接 SSH';
    sshCheckLabel.textContent = '检查更新';
    sshFeedback.hidden = true;
  }

  function showSsh(mode, profile, focus = true) {
    sshMode = mode;
    selected = profile;
    enteringSecret = false;
    ssh.reset();
    hideSecret(false);
    const hasHosts = profiles.ssh.length > 0;
    sshHosts.hidden = mode === 'edit' || (mode === 'new' && hasHosts);
    sshNew.hidden = sshEdit.hidden = !hasHosts;
    sshPicker.value = profile?.id ?? '';
    savedHosts.sync();
    sshEdit.disabled = mode !== 'saved';
    ssh.hidden = mode === 'list';
    sshCheckUpdate.hidden = mode !== 'saved';
    byId('ssh-fields').hidden = mode === 'saved';
    byId('ssh-label-field').hidden = mode !== 'edit';
    byId('ssh-path-field').hidden = mode === 'saved';
    sshBack.hidden = !hasHosts || mode === 'saved';
    sshBack.textContent = mode === 'edit' ? '取消编辑' : '返回主机选择';
    if (profile) {
      const { target, label } = profile;
      sshHost.value = target.host;
      byId('ssh-port').value = target.port;
      byId('ssh-user').value = target.username;
      sshAuth.value = target.auth;
      sshKey.value = target.identityFile ?? '';
      sshPath.value = target.executable ?? '';
      sshLabel.value = label;
    }
    authentication.sync();
    resetSshFeedback();
    describeAuth();
    if (focus) {
      if (mode === 'list') savedHosts.focus();
      else if (mode === 'saved') {
        (sshSecretField.hidden ? sshConnect : sshSecret).focus();
      } else if (mode === 'edit') sshLabel.focus();
      else sshHost.focus();
    }
  }

  function renderSshHosts() {
    sshPicker.dataset.placeholder = profiles.ssh.length
      ? '选择 SSH 主机'
      : '暂无保存记录';
    sshPicker.replaceChildren(
      new Option('取消选择', ''),
      ...profiles.ssh.map((profile) => {
        const address = endpoint(profile.target);
        const option = new Option(profile.label || address, profile.id);
        if (profile.label) {
          option.dataset.detail = address;
          option.dataset.summary = profile.label + ' · ' + address;
        }
        return option;
      }),
    );
  }

  let sshOpened = false;
  let sshOpenPromise;
  function openSsh() {
    if (sshOpenPromise) return sshOpenPromise;
    sshOpened = true;
    if (profiles) {
      renderSshHosts();
      showSsh(profiles.ssh.length ? 'list' : 'new', undefined, false);
      sshOpenPromise = Promise.resolve();
      return sshOpenPromise;
    }
    sshOpenPromise = (async () => {
      await loadProfiles();
      renderSshHosts();
      showSsh(profiles.ssh.length ? 'list' : 'new', undefined, false);
      if (profilesError)
        feedback(
          sshFeedback,
          'error',
          '无法读取最近连接',
          textElement('p', profilesError, 'muted'),
        );
    })();
    return sshOpenPromise;
  }

  function requireSshCredential(message) {
    enteringSecret = true;
    describeAuth();
    feedback(sshFeedback, 'error', message);
    requestAnimationFrame(() => sshSecret.focus());
  }

  function showHostFingerprintConfirm(nextFingerprint, actionLabel, onConfirm) {
    const actions = textElement('div', '', 'feedback-actions');
    const cancelBtn = textElement('button', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', resetSshFeedback);
    const confirmBtn = textElement('button', actionLabel, 'primary');
    confirmBtn.type = 'button';
    confirmBtn.addEventListener('click', () => onConfirm(nextFingerprint));
    actions.append(cancelBtn, confirmBtn);
    feedback(
      sshFeedback,
      'confirm',
      '核对 SSH 主机指纹',
      textElement('code', nextFingerprint),
      actions,
    );
    confirmBtn.focus();
  }

  function checkSshUpdate(approvedFingerprint) {
    if (sshMode !== 'saved' || !selected) return;
    if (!sshSecretField.hidden && !sshSecret.reportValidity()) return;
    const profile = selected;
    const targetName = endpoint(profile.target);
    const isCurrentHost =
      currentTarget?.transport === 'ssh' &&
      currentTarget?.address === targetName;
    run(
      'ssh',
      ssh,
      sshFeedback,
      sshCancel,
      { operation: 'connect', checking: true, target: targetName },
      async (progressId) => {
        sshOffer = undefined;
        sshConnect.textContent = '连接 SSH';
        const result = await invoke('check_ssh_update', {
          request: {
            profileId: profile.id,
            secret: sshSecretField.hidden ? undefined : sshSecret.value,
            fingerprint: approvedFingerprint ?? fingerprint,
            progressId,
          },
        });
        if (result.status === 'confirm_host') {
          fingerprint = result.fingerprint;
          showHostFingerprintConfirm(
            result.fingerprint,
            '信任并继续检查',
            (trusted) => checkSshUpdate(trusted),
          );
          return result;
        }
        if (result.status === 'credential_required') {
          requireSshCredential(result.message);
          return result;
        }
        sshCheckLabel.textContent = '重新检查';
        renderUpdateCheck(sshFeedback, result, {
          targetName,
          isCurrentHost,
          onMissing: (offer) => {
            sshOffer = offer;
            sshConnect.textContent =
              !result.cached && result.downloaded > 0
                ? '继续安装并连接'
                : '安装并连接';
            requestAnimationFrame(() => sshConnect.focus());
          },
          onUpdate: (offer) => runSshUpdate(offer),
          onDismiss: resetSshFeedback,
        });
        return result;
      },
    );
  }

  function runSshUpdate(offer, approvedFingerprint) {
    if (sshMode !== 'saved' || !selected) return;
    if (!sshSecretField.hidden && !sshSecret.reportValidity()) return;
    const profile = selected;
    const targetName = endpoint(profile.target);
    run(
      'ssh',
      ssh,
      sshFeedback,
      sshCancel,
      {
        operation: 'update',
        version: offer.tag,
        asset: offer.asset,
        offer,
        target: targetName,
        onResume: () => runSshUpdate(offer, approvedFingerprint),
      },
      async (progressId) => {
        sshOffer = undefined;
        sshConnect.textContent = '连接 SSH';
        const result = await invoke('update_ssh', {
          request: {
            profileId: profile.id,
            secret: sshSecretField.hidden ? undefined : sshSecret.value,
            rememberSecret: rememberSecret.checked,
            fingerprint: approvedFingerprint ?? fingerprint,
            approved: offer,
            progressId,
          },
        });
        if (result.status === 'confirm_host') {
          fingerprint = result.fingerprint;
          showHostFingerprintConfirm(
            result.fingerprint,
            '信任并继续更新',
            (trusted) => runSshUpdate(offer, trusted),
          );
        } else if (result.status === 'credential_required') {
          requireSshCredential(result.message);
        } else if (result.status === 'ready') {
          sshSecret.value = '';
        }
        return result;
      },
    );
  }

  sshNew.addEventListener('click', () => showSsh('new'));
  sshPicker.addEventListener('change', () => {
    const profile = profiles.ssh.find((entry) => entry.id === sshPicker.value);
    showSsh(profile ? 'saved' : 'list', profile, Boolean(profile));
  });
  sshEdit.addEventListener('click', () => showSsh('edit', selected));
  sshBack.addEventListener('click', () => {
    if (sshMode === 'edit') showSsh('saved', selected);
    else showSsh('list');
  });
  sshCheckUpdate.addEventListener('click', () => checkSshUpdate());
  sshCancel.addEventListener('click', cancelConnection);
  byId('ssh-reenter-secret').addEventListener('click', () => {
    enteringSecret = true;
    describeAuth();
    sshSecret.focus();
  });
  ssh.addEventListener('input', (event) => {
    if (event.target === sshSecret || event.target === rememberSecret) return;
    resetSshFeedback();
    if (event.target === sshAuth) {
      sshSecret.value = '';
      hideSecret(false);
      describeAuth();
    }
  });

  async function changeRecord(command, args, next) {
    if (isBusy()) return;
    const controls = [...ssh.querySelectorAll('input, select, button')].filter(
      (control) => !control.disabled,
    );
    onBusy(true);
    for (const control of controls) control.disabled = true;
    let updated = false;
    try {
      profiles = await invoke(command, args);
      updated = true;
    } catch (error) {
      feedback(
        sshFeedback,
        'error',
        '无法更新记录',
        textElement('p', errorMessageOf(error), 'muted'),
      );
      reportTransportMainError(invoke, error, '无法更新 SSH 记录', 'SSH');
    } finally {
      for (const control of controls) control.disabled = false;
      onBusy(false);
    }
    if (updated) {
      renderSshHosts();
      next();
    }
  }

  async function removeSshHost(id) {
    if (isBusy()) return;
    onBusy(true);
    sshRecordError.textContent = '';
    try {
      profiles = await invoke('delete_ssh_profile', { id });
      renderSshHosts();
      if (!profiles.ssh.length) showSsh('new');
      else if (selected?.id === id) showSsh('list', undefined, false);
      else sshPicker.value = selected?.id ?? '';
    } catch (error) {
      sshRecordError.textContent = errorMessageOf(error);
      reportTransportMainError(invoke, error, '移除 SSH 记录失败', 'SSH');
    } finally {
      onBusy(false);
    }
  }

  ssh.addEventListener('submit', (event) => {
    event.preventDefault();
    const options = {
      host: sshHost.value,
      port: Number(byId('ssh-port').value),
      username: byId('ssh-user').value,
      auth: sshAuthMethod(),
      identityFile: sshKey.value.trim() || undefined,
      executable: sshPath.value.trim() || undefined,
    };
    if (sshMode === 'edit') {
      const id = selected.id;
      changeRecord(
        'save_ssh_profile',
        {
          id,
          label: sshLabel.value,
          target: options,
        },
        () => {
          const profile = profiles.ssh.find((entry) => entry.id === id);
          showSsh(
            profile ? 'saved' : profiles.ssh.length ? 'list' : 'new',
            profile,
          );
        },
      );
      return;
    }
    const approved = sshOffer;
    const saved = sshMode === 'saved';
    const targetName = endpoint(saved ? selected.target : options);
    run(
      'ssh',
      ssh,
      sshFeedback,
      sshCancel,
      {
        operation: approved ? 'install' : 'connect',
        version: approved?.tag ?? null,
        asset: approved?.asset ?? null,
        offer: approved ?? null,
        target: targetName,
        onResume: approved
          ? () => {
              sshOffer = approved;
              ssh.requestSubmit();
            }
          : null,
      },
      async (progressId) => {
        sshOffer = undefined;
        sshConnect.textContent = '连接 SSH';
        const result = await invoke('connect_ssh', {
          request: {
            target: saved ? undefined : options,
            profileId: saved ? selected.id : undefined,
            secret: sshSecretField.hidden ? undefined : sshSecret.value,
            rememberSecret: rememberSecret.checked,
            fingerprint,
            approved,
            progressId,
          },
        });
        if (result.status === 'confirm_host') {
          fingerprint = result.fingerprint;
          feedback(
            sshFeedback,
            'confirm',
            '核对 SSH 主机指纹',
            textElement('code', fingerprint),
          );
          sshConnect.textContent = '信任并连接';
        } else if (result.status === 'credential_required') {
          requireSshCredential(result.message);
        } else if (result.status === 'install') {
          sshOffer = result.offer;
          showInstall(sshFeedback, result, targetName);
          sshConnect.textContent =
            !result.cached && result.downloaded > 0
              ? '继续安装并连接'
              : '安装并连接';
        } else if (result.status === 'connected') {
          sshSecret.value = '';
          await close();
        }
        return result;
      },
    );
  });

  const wsl = byId('wsl-form');
  const wslDistro = byId('wsl-distro');
  const wslDistroPicker = mountPicker(wslDistro);
  const wslConnect = byId('wsl-connect');
  const wslCheckUpdate = byId('wsl-check-update');
  const wslCheckLabel = wslCheckUpdate.querySelector('span');
  const wslStatus = byId('wsl-status');
  const wslPath = byId('wsl-wingmate');
  const wslRefresh = byId('wsl-refresh');
  const wslFeedback = byId('wsl-feedback');
  const wslCancel = byId('wsl-cancel');
  let wslOpened = false;
  let wslLoadPromise;
  let wslOffer;

  function resetWslFeedback() {
    wslOffer = undefined;
    wslConnect.textContent = '连接 WSL';
    wslCheckLabel.textContent = '检查更新';
    wslFeedback.hidden = true;
  }

  function loadWsl() {
    if (wslLoadPromise) return wslLoadPromise;
    if (isBusy() || wslRefresh.disabled) return Promise.resolve();
    const previous = wslDistro.value;
    // 读取状态放在固定高度的选择器占位中并延迟 300ms 显示，避免快返回闪烁或状态行增删引起跳动。
    wslStatus.textContent = '';
    wslDistro.disabled =
      wslConnect.disabled =
      wslCheckUpdate.disabled =
      wslRefresh.disabled =
        true;
    wslDistroPicker.sync();
    const loadingTimer = setTimeout(() => {
      wslDistro.dataset.placeholder = '正在读取 WSL 发行版…';
      wslDistroPicker.sync();
    }, LOADING_DELAY_MS);
    resetWslFeedback();
    wslLoadPromise = (async () => {
      try {
        const [distros] = await Promise.all([
          invoke('list_wsl'),
          loadProfiles(),
        ]);
        const stored = profiles.wsl;
        const selectedName = distros.includes(previous)
          ? previous
          : distros.includes(stored?.distro)
            ? stored.distro
            : (distros[0] ?? '');
        wslDistro.dataset.placeholder = distros.length
          ? '选择发行版'
          : '未检测到 WSL 发行版';
        wslDistro.replaceChildren(
          ...distros.map((name) => new Option(name, name)),
        );
        wslDistro.value = selectedName;
        wslDistroPicker.sync();
        if (selectedName !== previous) {
          wslPath.value =
            selectedName === stored?.distro ? (stored.executable ?? '') : '';
        }
        wslDistro.disabled = !distros.length;
        wslConnect.disabled = wslCheckUpdate.disabled = !selectedName;
        wslStatus.textContent = !distros.length
          ? '请先在 Windows 中安装 WSL 发行版。'
          : stored && !distros.includes(stored.distro)
            ? '上次连接的发行版已不可用。'
            : '';
      } catch (error) {
        wslDistro.dataset.placeholder = '选择发行版';
        wslDistroPicker.sync();
        wslStatus.textContent = errorMessageOf(error);
        reportTransportMainError(invoke, error, '读取 WSL 发行版失败', 'WSL');
      } finally {
        clearTimeout(loadingTimer);
        wslRefresh.disabled = false;
        wslLoadPromise = undefined;
      }
    })();
    return wslLoadPromise;
  }

  async function ensureWslLoaded() {
    if (!wslOpened) {
      wslOpened = true;
      await loadWsl();
    } else if (wslLoadPromise) {
      await wslLoadPromise;
    }
  }

  function checkWslUpdate() {
    if (!wslDistro.value) return;
    const distro = wslDistro.value;
    const isCurrentHost =
      currentTarget?.transport === 'wsl' && currentTarget?.address === distro;
    run(
      'wsl',
      wsl,
      wslFeedback,
      wslCancel,
      { operation: 'connect', checking: true, target: distro },
      async (progressId) => {
        wslOffer = undefined;
        wslConnect.textContent = '连接 WSL';
        const result = await invoke('check_wsl_update', {
          distro,
          executable: wslPath.value.trim() || undefined,
          progressId,
        });
        const targetName = result.user ? `${distro} · ${result.user}` : distro;
        wslCheckLabel.textContent = '重新检查';
        renderUpdateCheck(wslFeedback, result, {
          targetName,
          isCurrentHost,
          onMissing: (offer) => {
            wslOffer = offer;
            wslConnect.textContent =
              !result.cached && result.downloaded > 0
                ? '继续安装并连接'
                : '安装并连接';
            requestAnimationFrame(() => wslConnect.focus());
          },
          onUpdate: (offer) => runWslUpdate(offer),
          onDismiss: resetWslFeedback,
        });
        return result;
      },
    );
  }

  function runWslUpdate(offer) {
    if (!wslDistro.value) return;
    const distro = wslDistro.value;
    run(
      'wsl',
      wsl,
      wslFeedback,
      wslCancel,
      {
        operation: 'update',
        version: offer.tag,
        asset: offer.asset,
        offer,
        target: distro,
        onResume: () => runWslUpdate(offer),
      },
      async (progressId) => {
        wslOffer = undefined;
        wslConnect.textContent = '连接 WSL';
        const result = await invoke('update_wsl', {
          distro,
          executable: wslPath.value.trim() || undefined,
          approved: offer,
          progressId,
        });
        if (result.status === 'ready') {
          wslPath.value = '';
        }
        return result;
      },
    );
  }

  wslDistro.addEventListener('change', () => {
    wslConnect.disabled = wslCheckUpdate.disabled = !wslDistro.value;
    wslStatus.textContent = '';
    wslPath.value =
      wslDistro.value === profiles?.wsl?.distro
        ? (profiles.wsl.executable ?? '')
        : '';
    resetWslFeedback();
  });
  wslPath.addEventListener('input', resetWslFeedback);
  wslRefresh.addEventListener('click', loadWsl);
  wslCheckUpdate.addEventListener('click', checkWslUpdate);
  wslCancel.addEventListener('click', cancelConnection);
  wsl.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!wslDistro.value) return;
    const approved = wslOffer;
    const distro = wslDistro.value;
    run(
      'wsl',
      wsl,
      wslFeedback,
      wslCancel,
      {
        operation: approved ? 'install' : 'connect',
        version: approved?.tag ?? null,
        asset: approved?.asset ?? null,
        offer: approved ?? null,
        target: distro,
        onResume: approved
          ? () => {
              wslOffer = approved;
              wsl.requestSubmit();
            }
          : null,
      },
      async (progressId) => {
        wslOffer = undefined;
        wslConnect.textContent = '连接 WSL';
        const result = await invoke('connect_wsl', {
          distro,
          executable: wslPath.value.trim() || undefined,
          approved,
          progressId,
        });
        if (result.status === 'install') {
          wslOffer = result.offer;
          showInstall(wslFeedback, result, distro + ' · ' + result.user);
          wslConnect.textContent =
            !result.cached && result.downloaded > 0
              ? '继续安装并连接'
              : '安装并连接';
        } else if (result.status === 'connected') {
          await close();
        }
        return result;
      },
    );
  });

  wireTabs(
    methods.filter((tab) => !tab.hidden),
    (tab) => {
      if (tab.id === 'ssh-method') openSsh();
      if (tab.id === 'wsl-method') ensureWslLoaded();
    },
    () => isBusy() || hydrating,
  );
  return {
    async hydrate(snapshot) {
      const initial = hasPendingSnapshot ? pendingSnapshot : snapshot;
      hasPendingSnapshot = false;
      pendingSnapshot = undefined;
      if (!initial) {
        hydrated = true;
        return false;
      }
      let latest = initial;
      hydrating = true;
      try {
        await ensureMethodVisible(initial.kind, initial);
      } finally {
        hydrating = false;
        if (hasPendingSnapshot) {
          latest = pendingSnapshot;
          hasPendingSnapshot = false;
          pendingSnapshot = undefined;
        }
        hydrated = true;
        applySnapshot(latest);
      }
      return Boolean(latest);
    },
    running: () => Boolean(active?.running),
    backgroundable: () => Boolean(active?.installing),
  };
}
