import { mountPicker } from './picker.js';

const byId = (id) => document.getElementById(id);

const stageLabels = {
  check: '正在检查连接',
  login: '正在验证身份',
  prepare: '正在准备远端 Wingmate',
  download: '正在下载发行包',
  transfer: '正在传输发行包',
  verify: '正在校验并安装',
  connect: '正在打开工作台',
  ready: '远端 Wingmate 已就绪',
};

const stepOrder = ['download', 'transfer', 'verify', 'connect'];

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

function feedback(view, tone, title, ...children) {
  view.dataset.tone = tone;
  const heading = textElement('strong', title);
  heading.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  view.replaceChildren(heading, ...children);
  view.hidden = false;
}

function showInstall(view, { offer, path }, targetName) {
  const details = document.createElement('dl');
  for (const [key, value] of [
    ['目标', targetName],
    ['版本', offer.tag + ' · ' + Math.ceil(offer.size / 1048576) + ' MiB'],
    ['路径', path],
  ]) {
    details.append(textElement('dt', key, 'muted'), textElement('dd', value));
  }
  feedback(view, 'confirm', '安装 Wingmate 后连接', details);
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

  if (state.stage === 'ready') {
    card.dataset.state = 'ready';
    stageEl.textContent = stageLabels.ready;
    percentEl.textContent = bytesEl.textContent = hintEl.textContent = '';
    targetEl.textContent = `${state.target ? `${state.target} · ` : ''}安装已完成，可随时进入工作台`;
    targetEl.hidden = false;
    stepsEl.hidden = true;
    readyActions.hidden = false;
    return;
  }

  readyActions.hidden = true;
  const text =
    state.stageLabel ??
    (state.cancelling && state.stage !== 'verify'
      ? '正在取消连接'
      : (stageLabels[state.stage] ?? '正在连接'));
  if (stageEl.textContent !== text) stageEl.textContent = text;
  targetEl.textContent = state.installing && state.target ? state.target : '';
  targetEl.hidden = !targetEl.textContent;

  const measured = state.total != null && state.total > 0;
  card.dataset.state = measured ? 'determinate' : 'indeterminate';
  if (measured) {
    const percent = Math.min(
      100,
      Math.floor((state.completed * 100) / state.total),
    );
    percentEl.textContent = `${percent}%`;
    barEl.style.width = `${percent}%`;
    trackEl.setAttribute('aria-valuenow', String(percent));
    trackEl.setAttribute('aria-valuetext', `${percent}%`);
    bytesEl.textContent = formatBytes(
      state.completed,
      state.total,
      state.bytesPerSecond,
    );
  } else {
    percentEl.textContent = barEl.style.width = '';
    trackEl.removeAttribute('aria-valuenow');
    trackEl.removeAttribute('aria-valuetext');
    bytesEl.textContent = state.bytesText ?? '';
  }

  hintEl.textContent =
    state.hint ??
    (state.installing && !state.cancelling ? '收起浮窗后会在后台继续' : '');
  stepsEl.hidden = !state.installing;
  if (state.installing) {
    const current = {
      download: 0,
      transfer: 1,
      verify: 2,
      prepare: 3,
      connect: 3,
    }[state.stage];
    for (const item of stepsEl.children) {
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
  close,
  passwordEye,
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

  const sectionOf = (kind) =>
    kind === 'ssh'
      ? { form: ssh, view: sshFeedback, cancel: sshCancel }
      : { form: wsl, view: wslFeedback, cancel: wslCancel };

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
    const installing = Boolean(snapshot?.installing);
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
      installing,
      stage: snapshot?.stage ?? 'check',
      cancelling: Boolean(snapshot?.cancelling),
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
    cancel.textContent = '取消连接';
    cancel.hidden = false;
    cancel.disabled = !snapshot || snapshot.stage === 'verify';
    renderProgressCard(
      card,
      snapshot ?? { stage: 'check', completed: 0, total: null },
    );
    return job;
  }

  function renderTerminal(snapshot) {
    const { view } = sectionOf(snapshot.kind);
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
        snapshot.target ? `${snapshot.target} 安装失败` : '连接失败',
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
        if (view.dataset.tone !== 'error')
          renderTerminal({ ...snapshot, error: String(error) });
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
    byId('connect-tab').click();
    if (kind === 'ssh') {
      byId('ssh-method').click();
      await openSsh();
      const profile =
        snapshot?.profileId &&
        profiles?.ssh.find((entry) => entry.id === snapshot.profileId);
      if (profile) showSsh('saved', profile, false);
      else if (ssh.hidden) showSsh('new', undefined, false);
    } else if (kind === 'wsl' && supportsWsl) {
      byId('wsl-method').click();
      if (!wslOpened) {
        wslOpened = true;
        await loadWsl();
      }
      if (
        snapshot?.target &&
        [...wslDistro.options].some((opt) => opt.value === snapshot.target)
      ) {
        wslDistro.value = snapshot.target;
        wslConnect.disabled = false;
      }
    }
  }

  function applySnapshot(snapshot) {
    onActivity?.(snapshot);
    if (!snapshot) {
      if (active && !active.ownRequest) {
        const prev = clearActive({ keepFeedback: active.cancelling });
        if (prev?.cancelling) feedback(prev.view, 'notice', '已取消连接');
      }
      return;
    }
    if (snapshot.error || snapshot.stage === 'ready') {
      if (snapshot.error && active?.ownRequest) return;
      clearActive({ keepFeedback: true });
      renderTerminal(snapshot);
      return;
    }
    if (!active) attachJob(snapshot.kind, snapshot, false);
    active.jobId ??= snapshot.id;
    if (active.jobId !== snapshot.id) return;
    active.installing = Boolean(snapshot.installing);
    active.stage = snapshot.stage;
    active.cancelling = Boolean(snapshot.cancelling);
    active.cancel.disabled = active.cancelling || snapshot.stage === 'verify';
    active.cancel.textContent =
      snapshot.stage === 'verify' ? '正在完成安装' : '取消连接';
    renderProgressCard(active.card, snapshot);
  }

  window.addEventListener('wingmate:transport-state', ({ detail }) =>
    applySnapshot(detail),
  );

  async function run(kind, form, view, cancel, installing, target, operation) {
    if (isBusy()) return;
    const job = attachJob(
      kind,
      {
        id: null,
        kind,
        target,
        installing,
        stage: 'check',
        completed: 0,
        total: null,
        cancelling: false,
      },
      true,
    );
    try {
      await operation(job.id);
    } catch (error) {
      if (String(error) === '连接已取消')
        feedback(view, 'notice', '已取消连接');
      else
        feedback(
          view,
          'error',
          '连接失败',
          textElement('p', String(error), 'muted'),
        );
    } finally {
      if (active === job) {
        clearActive({
          keepFeedback: view.dataset.tone !== 'progress',
          focusSubmit: true,
        });
      }
    }
  }

  async function cancelConnection() {
    if (!active || active.cancel.disabled) return;
    const job = active;
    job.cancelling = true;
    job.cancel.disabled = true;
    renderProgressCard(job.card, {
      stage: job.stage,
      installing: job.installing,
      cancelling: true,
      completed: 0,
      total: null,
    });
    try {
      await invoke('cancel_transport_connection', {
        id: job.ownRequest ? job.id : undefined,
        jobId: job.jobId ?? undefined,
      });
    } catch (error) {
      if (active !== job) return;
      job.cancelling = false;
      job.cancel.disabled = job.stage === 'verify';
      job.card.querySelector('.install-stage').textContent = String(error);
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
  const sshCancel = byId('ssh-cancel');
  const sshBack = byId('ssh-back');
  const sshEdit = byId('ssh-edit');
  const sshLabel = byId('ssh-label');
  const hideSecret = passwordEye(sshSecret);
  let profiles;
  let profilesPromise;
  let profilesError;
  let sshMode = 'list';
  let selected;
  let fingerprint;
  let sshOffer;
  let enteringSecret = false;

  function loadProfiles() {
    profilesPromise ??= invoke('transport_profiles')
      .then((result) => {
        profiles = result;
      })
      .catch((error) => {
        profilesError = String(error);
        profiles = { ssh: [], wsl: null };
      });
    return profilesPromise;
  }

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
  async function openSsh() {
    if (sshOpened) return;
    sshOpened = true;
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
        textElement('p', String(error), 'muted'),
      );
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
      sshRecordError.textContent = String(error);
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
      Boolean(approved),
      targetName,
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
          enteringSecret = true;
          describeAuth();
          feedback(sshFeedback, 'error', result.message);
          requestAnimationFrame(() => sshSecret.focus());
        } else if (result.status === 'install') {
          sshOffer = result.offer;
          showInstall(sshFeedback, result, targetName);
          sshConnect.textContent = '安装并连接';
        } else if (result.status === 'connected') {
          sshSecret.value = '';
          await close();
        }
      },
    );
  });

  const wsl = byId('wsl-form');
  const wslDistro = byId('wsl-distro');
  mountPicker(wslDistro);
  const wslConnect = byId('wsl-connect');
  const wslStatus = byId('wsl-status');
  const wslPath = byId('wsl-wingmate');
  const wslRefresh = byId('wsl-refresh');
  const wslFeedback = byId('wsl-feedback');
  const wslCancel = byId('wsl-cancel');
  let wslOpened = false;
  let requestedRoute;
  let wslOffer;

  function resetWslFeedback() {
    wslOffer = undefined;
    wslConnect.textContent = '连接 WSL';
    wslFeedback.hidden = true;
  }

  async function loadWsl() {
    if (isBusy() || wslRefresh.disabled) return;
    const previous = wslDistro.value;
    wslStatus.textContent = '正在读取 WSL 发行版…';
    wslDistro.disabled = wslConnect.disabled = wslRefresh.disabled = true;
    resetWslFeedback();
    try {
      const [distros] = await Promise.all([invoke('list_wsl'), loadProfiles()]);
      const stored = profiles.wsl;
      const route = requestedRoute;
      const selectedName = route
        ? distros.includes(route.distro)
          ? route.distro
          : ''
        : distros.includes(previous)
          ? previous
          : distros.includes(stored?.distro)
            ? stored.distro
            : (distros[0] ?? '');
      wslDistro.replaceChildren(
        ...distros.map((name) => new Option(name, name)),
      );
      wslDistro.value = selectedName;
      if (selectedName) requestedRoute = undefined;
      if (route || selectedName !== previous) {
        wslPath.value =
          selectedName === route?.distro
            ? (route.executable ?? '')
            : selectedName === stored?.distro
              ? (stored.executable ?? '')
              : '';
      }
      wslDistro.disabled = !distros.length;
      wslConnect.disabled = !selectedName;
      wslStatus.textContent = !distros.length
        ? '请先在 Windows 中安装 WSL 发行版。'
        : route && !selectedName
          ? '所选发行版已不可用，请重新选择。'
          : stored && !distros.includes(stored.distro)
            ? '上次连接的发行版已不可用。'
            : '';
    } catch (error) {
      wslStatus.textContent = String(error);
    } finally {
      wslRefresh.disabled = false;
    }
  }

  wslDistro.addEventListener('change', () => {
    requestedRoute = undefined;
    wslConnect.disabled = !wslDistro.value;
    wslStatus.textContent = '';
    wslPath.value =
      wslDistro.value === profiles?.wsl?.distro
        ? (profiles.wsl.executable ?? '')
        : '';
    resetWslFeedback();
  });
  wslPath.addEventListener('input', resetWslFeedback);
  wslRefresh.addEventListener('click', loadWsl);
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
      Boolean(approved),
      distro,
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
          wslConnect.textContent = '安装并连接';
        } else if (result.status === 'connected') {
          await close();
        }
      },
    );
  });

  wireTabs(
    methods.filter((tab) => !tab.hidden),
    (tab) => {
      if (tab.id === 'ssh-method') openSsh();
      if (tab.id === 'wsl-method' && !wslOpened) {
        wslOpened = true;
        loadWsl();
      }
    },
    isBusy,
  );
  return {
    async selectRoute(route) {
      if (isBusy()) return;
      if (route.kind === 'ssh') {
        byId('ssh-method').click();
        await loadProfiles();
        const profile = profiles.ssh.find(
          (entry) => entry.id === route.profile_id,
        );
        if (profile) showSsh('saved', profile);
        else sshRecordError.textContent = '所选 SSH 配置已删除，请重新选择。';
      } else {
        requestedRoute = route;
        byId('wsl-method').click();
        await loadWsl();
      }
    },
    async hydrate(snapshot) {
      if (!snapshot) return false;
      await ensureMethodVisible(snapshot.kind, snapshot);
      applySnapshot(snapshot);
      return true;
    },
    running: () => Boolean(active?.running),
    backgroundable: () => Boolean(active?.installing),
  };
}
