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
};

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

export function setupTransports({
  invoke,
  supportsWsl,
  close,
  passwordEye,
  wireTabs,
  onBusy,
  isBusy,
}) {
  const methods = [...document.querySelectorAll('#methods button')];
  byId('wsl-method').hidden = !supportsWsl;
  const navigation = [
    ...document.querySelectorAll('#panel-tabs button'),
    ...methods,
  ];
  let sequence = 0;
  let active;

  window.addEventListener('wingmate:transport-progress', ({ detail }) => {
    const [id, stage, completed, total] = detail;
    if (active?.id !== id || (active.cancelling && stage !== 'verify')) return;
    const { label, bytes, bar, cancel } = active;
    const text = stageLabels[stage];
    if (label.textContent !== text) label.textContent = text;
    active.committing = stage === 'verify';
    byId('close').disabled = active.committing;
    cancel.disabled = active.cancelling || active.committing;
    cancel.textContent = active.committing ? '正在完成安装' : '取消连接';
    if (total === null) {
      bytes.textContent = '';
      bar.removeAttribute('value');
      bar.removeAttribute('aria-valuetext');
    } else {
      const mib = (size) => (size / 1048576).toFixed(1);
      const percent = Math.floor((completed * 100) / total);
      bytes.textContent = mib(completed) + ' / ' + mib(total) + ' MiB';
      bar.max = total;
      bar.value = completed;
      bar.setAttribute('aria-valuetext', percent + '%');
    }
  });

  async function run(form, view, cancel, operation) {
    if (isBusy()) return;
    onBusy(true);
    const inputs = [
      ...form
        .closest('.transport-section')
        .querySelectorAll('input, select, button'),
    ].filter((control) => control !== cancel && !control.disabled);
    for (const control of inputs) control.disabled = true;
    for (const tab of navigation) tab.setAttribute('aria-disabled', 'true');
    const progress = byId(
      'install-progress-template',
    ).content.firstElementChild.cloneNode(true);
    const job = {
      id: ++sequence,
      label: progress.querySelector('.install-stage'),
      bytes: progress.querySelector('.install-bytes'),
      bar: progress.querySelector('progress'),
      cancel,
      committing: false,
      cancelling: false,
    };
    active = job;
    job.label.textContent = stageLabels.check;
    view.dataset.tone = 'progress';
    view.replaceChildren(progress);
    view.hidden = false;
    cancel.textContent = '取消连接';
    cancel.hidden = false;
    cancel.disabled = true;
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
      active = undefined;
      byId('close').disabled = false;
      if (view.dataset.tone === 'progress') view.hidden = true;
      cancel.hidden = true;
      for (const tab of navigation) tab.removeAttribute('aria-disabled');
      for (const control of inputs) control.disabled = false;
      onBusy(false);
      form.querySelector('[type="submit"]').focus();
    }
  }

  async function cancelConnection() {
    if (!active || active.cancel.disabled) return;
    const job = active;
    job.cancelling = true;
    job.label.textContent = '正在取消连接';
    job.cancel.disabled = true;
    try {
      await invoke('cancel_transport_connection', { id: job.id });
    } catch (error) {
      if (active !== job) return;
      job.cancelling = false;
      job.label.textContent = String(error);
      job.cancel.disabled = job.committing;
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
      sshAuth.value = target.auth === 'key' ? 'key' : 'password';
      if (mode === 'edit' && target.auth === 'agent')
        sshAuth.selectedIndex = -1;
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
    run(ssh, sshFeedback, sshCancel, async (progressId) => {
      const approved = sshOffer;
      sshOffer = undefined;
      sshConnect.textContent = '连接 SSH';
      const saved = sshMode === 'saved';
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
        showInstall(sshFeedback, result, endpoint(options));
        sshConnect.textContent = '安装并连接';
      } else {
        sshSecret.value = '';
        active.committing = false;
        await close();
      }
    });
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
    run(wsl, wslFeedback, wslCancel, async (progressId) => {
      const approved = wslOffer;
      wslOffer = undefined;
      wslConnect.textContent = '连接 WSL';
      const result = await invoke('connect_wsl', {
        distro: wslDistro.value,
        executable: wslPath.value.trim() || undefined,
        approved,
        progressId,
      });
      if (result.status === 'install') {
        wslOffer = result.offer;
        showInstall(wslFeedback, result, wslDistro.value + ' · ' + result.user);
        wslConnect.textContent = '安装并连接';
      } else {
        active.committing = false;
        await close();
      }
    });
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
    running: () => Boolean(active),
    committing: () => Boolean(active?.committing),
  };
}
