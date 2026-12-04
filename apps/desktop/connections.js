import { mountPicker } from './picker.js';
import {
  createProgressCard,
  renderProgressCard,
  setupTransports,
} from './transports.js';

const { invoke } = window.__TAURI_INTERNALS__;
const { theme, address, transport, hostId, anchor, supportsWsl } =
  window.wingmateConnections;
const panel = document.querySelector('dialog');
const tabs = [...document.querySelectorAll('#panel-tabs [role="tab"]')];
const form = document.querySelector('form');
const link = document.getElementById('link');
const hostPicker = document.getElementById('host-picker');
mountPicker(hostPicker, forgetHost);
const message = document.getElementById('message');
const localWebStatus = document.getElementById('local-web-status');
const localPair = document.getElementById('local-pair');
const shareStatus = document.getElementById('share-status');
const shareEnable = document.getElementById('share-enable');
const sharePair = document.getElementById('share-pair');
const shareResult = document.getElementById('share-result');
const shareCollapsed = document.getElementById('share-collapsed');
const shareCollapsedStatus = document.getElementById('share-collapsed-status');
const shareExpand = document.getElementById('share-expand');
const shareCard = document.getElementById('share-card');
const shareCollapse = document.getElementById('share-collapse');
const shareExpiry = document.getElementById('share-expiry');
const shareLink = document.getElementById('share-link');
const shareCode = document.getElementById('share-code');
const sharePinRow = document.getElementById('share-pin-row');
const sharePin = document.getElementById('share-pin');
const sharePinCopy = document.getElementById('share-pin-copy');
const shareCopy = document.getElementById('share-copy');
const shareAddress = document.getElementById('share-address');
const shareAddressPicker = document.getElementById('share-address-picker');
const shareAddressTrigger = shareAddressPicker.querySelector('summary');
const shareAddressValue = document.getElementById('share-address-value');
const shareAddressOptions = document.getElementById('share-address-options');

document.documentElement.dataset.theme = theme;
document.documentElement.style.setProperty('--anchor-top', `${anchor.top}px`);
document.documentElement.style.setProperty(
  '--anchor-right',
  `${anchor.right}px`,
);
panel.showModal();

function report(error) {
  message.textContent = String(error);
}

let closing = false;
let transports;
async function close(restoreFocus = true) {
  if (closing) return;
  closing = true;
  clearInterval(shareCountdownTimer);
  shareCountdownTimer = undefined;
  clearInterval(tunnelCountdownTimer);
  tunnelCountdownTimer = undefined;
  const animation =
    !restoreFocus || matchMedia('(prefers-reduced-motion: reduce)').matches
      ? null
      : panel.animate(
          [
            { opacity: 1 },
            { opacity: 0, transform: 'translateY(-5px) scale(0.985)' },
          ],
          { duration: 120, easing: 'ease-in', fill: 'forwards' },
        );
  try {
    await animation?.finished;
    await invoke('close_connections', { restoreFocus });
  } catch (error) {
    animation?.cancel();
    closing = false;
    report(error);
  }
}
document.getElementById('close').addEventListener('click', () => close());
window.addEventListener('blur', () => {
  if (!connectionBusy || transports?.backgroundable()) close(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented) {
    event.preventDefault();
    close();
  }
});
panel.addEventListener('cancel', (event) => {
  event.preventDefault();
  close();
});
document.addEventListener('pointerdown', (event) => {
  const { left, right, top, bottom } = panel.getBoundingClientRect();
  if (
    event.clientX < left ||
    event.clientX > right ||
    event.clientY < top ||
    event.clientY > bottom
  ) {
    close();
  }
});

const recent = invoke('connection_history').catch((error) => {
  report(error);
  return [];
});

let savedHosts = [];
const hostRoutes = document.getElementById('host-routes');
const hostRouteOptions = document.getElementById('host-route-options');
const routeLabel = (route) =>
  ({
    web: route.origin?.startsWith('https:') ? '公网' : '局域网',
    quick: '临时隧道',
    named: '具名隧道',
    lan: '局域网',
  })[route.mode || route.kind] || '网页';

function renderSavedHosts(saved) {
  const hosts = saved
    .map((host) => ({
      ...host,
      routes: host.routes.filter((route) => route.kind === 'web'),
    }))
    .filter((host) => host.routes.length > 0);
  savedHosts = hosts;
  const currentOrigin = window.wingmateConnections.origin;
  const currentHost = currentOrigin
    ? hosts.find((host) =>
        host.routes.some((route) => route.origin === currentOrigin),
      )
    : undefined;
  const selected = hostPicker.value || currentHost?.host_id || '';
  hostPicker.replaceChildren(
    new Option('取消选择', ''),
    ...hosts.map((host) => {
      const [preferred] = host.routes;
      const option = new Option(host.name || preferred.origin, host.host_id);
      option.dataset.detail = [...new Set(host.routes.map(routeLabel))].join(
        ' · ',
      );
      return option;
    }),
  );
  hostPicker.value = hosts.some((host) => host.host_id === selected)
    ? selected
    : '';
  document.getElementById('saved').hidden = !hosts.length;
  showHostRoutes();
}

function showHostRoutes() {
  const host = savedHosts.find((item) => item.host_id === hostPicker.value);
  hostRoutes.hidden = !host;
  hostRouteOptions.replaceChildren();
  if (!host) return;
  const id = document.createElement('code');
  id.textContent = host.host_id;
  id.style.userSelect = 'all';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = '复制主机 ID';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(host.host_id);
      report('已复制主机 ID');
    } catch {
      getSelection()?.selectAllChildren(id);
    }
  });
  hostRouteOptions.append(id, copy);
  const routes = host.routes.map((route) => ({
    ...route,
    mode: host.advertised?.find((item) => item.origin === route.origin)?.kind,
  }));
  for (const route of host.advertised || []) {
    if (!routes.some((item) => item.origin === route.origin))
      routes.push({
        kind: 'web',
        mode: route.kind,
        origin: route.origin,
        unpaired: true,
      });
  }
  for (const route of routes) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent =
      routeLabel(route) +
      ' · ' +
      route.origin +
      (route.unpaired ? ' · 需配对' : '');
    button.addEventListener('click', () =>
      selectRoute(route, host.host_id, false),
    );
    hostRouteOptions.append(button);
  }
}

function selectRoute(route, expectedId, auto) {
  if (connectionBusy) return;
  link.value = route.origin;
  clearLogin();
  connectRemote(
    route.origin,
    undefined,
    undefined,
    message,
    route.origin,
    expectedId,
    auto ? 'auto' : route.unpaired ? 'pair' : 'exact',
  );
}

recent.then(renderSavedHosts);
window.addEventListener('wingmate:connection-records', () =>
  invoke('connection_history').then(renderSavedHosts).catch(report),
);
hostPicker.addEventListener('change', () => {
  showHostRoutes();
  const host = savedHosts.find((item) => item.host_id === hostPicker.value);
  if (host) selectRoute(host.routes[0], host.host_id, true);
});

async function forgetHost(key) {
  if (connectionBusy) return;
  connectionBusy = true;
  report('');
  try {
    const hosts = await invoke('forget_host', { key });
    renderSavedHosts(hosts);
    if (!savedHosts.length) link.focus();
  } catch (error) {
    report(error);
  } finally {
    connectionBusy = false;
  }
}

const current = document.getElementById('current');
current.textContent = '当前主机 · ' + (address || '本机');
current.hidden = false;

async function act(button, operation) {
  if (button.disabled) return;
  button.disabled = true;
  message.textContent = '';
  try {
    await operation();
  } catch (error) {
    report(error);
  } finally {
    button.disabled = false;
  }
}

function passwordEye(input, toggle) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'password-eye';
  button.setAttribute('aria-controls', input.id);
  button.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/><path class="eye-slash" d="m4 4 16 16"/></svg>';
  function setVisible(visible) {
    input.type = visible ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(visible));
    button.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
  }
  setVisible(false);
  button.addEventListener('click', () =>
    toggle ? toggle(setVisible, button) : setVisible(input.type === 'password'),
  );
  input.after(button);
  return setVisible;
}

const manualAuth = document.getElementById('manual-auth');
const lanSearch = document.getElementById('scan-lan');
const lanStatus = document.getElementById('lan-search-status');
const lanHosts = document.getElementById('lan-hosts');
const lanLoginTemplate = document.getElementById('lan-login-template');
let scanGeneration = 0;
let activeScan;
let connectionBusy = false;
let selectedHost;
let activeLogin;

function clearLogin() {
  selectedHost?.setAttribute('aria-expanded', 'false');
  selectedHost = undefined;
  activeLogin?.remove();
  activeLogin = undefined;
}

async function connectRemote(
  address,
  password,
  row,
  errorStatus = message,
  requestedAddress = address,
  expectedHostId,
  mode,
) {
  if (connectionBusy) return;
  connectionBusy = true;
  link.disabled = hostPicker.disabled = true;
  errorStatus.textContent = '';
  try {
    const result = await invoke('connect_remote', {
      link: address,
      password,
      requested: requestedAddress,
      expectedHostId,
      mode,
    });
    if (result.needs_password || result.needs_pairing) {
      if (
        hostId &&
        result.host_id === hostId &&
        result.origin !== window.wingmateConnections.origin &&
        mode === 'exact'
      )
        mode = 'pair';
      clearLogin();
      const item = lanLoginTemplate.content.firstElementChild.cloneNode(true);
      const login = item.querySelector('.lan-login');
      const input = login.querySelector('input');
      const button = login.querySelector('[type="submit"]');
      const error = login.querySelector('.input-error');
      login.hidden = !result.needs_password;
      const allowInvitation = result.needs_pairing || mode === 'pair';
      item.querySelector('.pair-required').hidden = !allowInvitation;
      selectedHost = row;
      activeLogin = item;
      if (row) {
        row.setAttribute('aria-expanded', 'true');
        row.after(item);
      } else manualAuth.append(item);
      if (allowInvitation) {
        const pairing = item.querySelector('.pair-required');
        const invitation = pairing.elements.invitation;
        const pairLabel = pairing.querySelector('.pair-label');
        const pairHint = pairing.querySelector('.pair-hint');
        const pairError = pairing.querySelector('.input-error');
        const pairButton = pairing.querySelector('[type="submit"]');
        const lanPair = Boolean(result.lan);
        pairLabel.textContent = lanPair
          ? '6 位配对码或配对链接'
          : '此入口的配对链接';
        invitation.placeholder = lanPair
          ? '输入主机 6 位配对码或粘贴链接'
          : '粘贴此入口的配对链接';
        if (result.needs_pairing && lanPair) {
          pairHint.textContent =
            '此主机未启用局域网密码，请在主机生成配对码后输入 6 位数字或粘贴配对链接。';
          pairHint.hidden = false;
        } else {
          pairHint.textContent = '';
          pairHint.hidden = true;
        }
        pairing.addEventListener('submit', async (event) => {
          event.preventDefault();
          pairError.textContent = '';
          const target = resolvePairingInput(
            invitation.value,
            result.origin,
            lanPair,
          );
          if (!target) {
            pairError.textContent = lanPair
              ? '请输入 6 位配对码或完整配对链接'
              : '请粘贴此入口的完整配对链接';
            return;
          }
          pairButton.disabled = true;
          await connectRemote(
            target,
            undefined,
            row,
            pairError,
            result.origin,
            result.host_id,
            mode === 'pair' ? 'pair' : 'exact',
          );
          pairButton.disabled = false;
        });
        invitation.focus();
      }
      if (result.needs_password) {
        passwordEye(input);
        login.addEventListener('submit', async (event) => {
          event.preventDefault();
          button.disabled = true;
          await connectRemote(
            result.origin,
            input.value,
            row,
            error,
            result.origin,
            result.host_id,
            mode === 'pair' ? 'pair' : 'exact',
          );
          button.disabled = false;
        });
        input.focus();
      }
      return;
    }
    if (mode === 'pair') {
      clearLogin();
      renderSavedHosts(await invoke('connection_history'));
      report('备用入口已配对');
    } else close();
  } catch (error) {
    errorStatus.textContent = String(error);
  } finally {
    connectionBusy = false;
    link.disabled = hostPicker.disabled = false;
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (connectionBusy) return;
  clearLogin();
  act(form.querySelector('button'), () =>
    connectRemote(
      link.value,
      undefined,
      undefined,
      message,
      link.value,
      undefined,
      'manual',
    ),
  );
});
link.addEventListener('input', () => {
  if (!connectionBusy) clearLogin();
});

const connectTab = document.getElementById('connect-tab');
const tunnelTab = document.getElementById('tunnel-tab');

transports = setupTransports({
  invoke,
  supportsWsl,
  currentTarget: { address, transport },
  close,
  passwordEye,
  showTab,
  activateConnectTab() {
    showTab(tabs, connectTab);
    selectTab(connectTab);
  },
  wireTabs,
  onBusy(busy) {
    connectionBusy = busy;
  },
  isBusy: () => connectionBusy,
  onActivity(snapshot) {
    if (!snapshot) {
      delete connectTab.dataset.activity;
    } else if (snapshot.error) {
      connectTab.dataset.activity = 'error';
    } else if (snapshot.stage === 'ready') {
      connectTab.dataset.activity = 'ready';
    } else if (snapshot.installing) {
      connectTab.dataset.activity = 'running';
    } else {
      delete connectTab.dataset.activity;
    }
  },
});

function resolvePairingInput(raw, origin, allowShortCode) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      trimmed,
    )
  ) {
    return `${origin}/?auth=${trimmed}`;
  }
  if (allowShortCode) {
    const compact = trimmed.replace(/[\s-]+/g, '');
    if (/^\d{6}$/.test(compact)) return `${origin}/?auth=${compact}`;
  }
  return null;
}

function formatPairingPin(code) {
  return code && code.length === 6
    ? `${code.slice(0, 3)} ${code.slice(3)}`
    : code || '';
}

window.wingmateLanHost = (id, host) => {
  if (id !== scanGeneration) return;
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'lan-host';
  row.setAttribute('aria-expanded', 'false');
  const address = new URL(host.origin).host;
  const text = document.createElement('span');
  if (host.name?.trim()) {
    const name = document.createElement('span');
    name.className = 'lan-host-name';
    name.textContent = host.name;
    text.append(name);
  }
  const endpoint = document.createElement('span');
  endpoint.className = 'muted';
  endpoint.textContent = address;
  text.append(endpoint);
  const meta = document.createElement('span');
  meta.className = 'lan-host-meta';
  const badge = document.createElement('span');
  badge.className = 'lan-host-badge';
  if (host.paired) {
    badge.dataset.state = 'paired';
    badge.textContent = '已配对';
  } else if (host.password) {
    badge.textContent = '密码登录';
  } else {
    badge.textContent = '需配对';
  }
  const arrow = document.createElement('span');
  arrow.className = 'lan-host-arrow';
  arrow.setAttribute('aria-hidden', 'true');
  arrow.textContent = '⌄';
  meta.append(badge, arrow);
  row.append(text, meta);
  row.addEventListener('click', () => {
    if (connectionBusy) return;
    const toggle = row === selectedHost;
    clearLogin();
    if (!toggle)
      connectRemote(
        host.origin,
        undefined,
        row,
        message,
        host.origin,
        host.host_id,
      );
  });
  lanHosts.append(row);
};

lanSearch.addEventListener('click', () => {
  if (activeScan !== undefined) {
    const scan = activeScan;
    ++scanGeneration;
    activeScan = undefined;
    lanSearch.textContent = '搜索局域网';
    lanStatus.textContent = '已取消搜索';
    invoke('cancel_lan_scan', { scan }).catch(report);
    return;
  }
  if (connectionBusy) return;
  (async () => {
    clearLogin();
    const scan = ++scanGeneration;
    activeScan = scan;
    lanHosts.replaceChildren();
    lanStatus.textContent = '正在搜索…';
    lanSearch.textContent = '取消搜索';
    try {
      await recent;
      if (scan !== scanGeneration) return;
      const timedOut = await invoke('scan_lan', { scan });
      if (scan !== scanGeneration) return;
      if (timedOut === null) {
        lanStatus.textContent = '已取消搜索';
        return;
      }
      const count = lanHosts.querySelectorAll('.lan-host').length;
      lanStatus.textContent = timedOut
        ? count
          ? `搜索超时，已找到 ${count} 台主机`
          : '搜索超时，请确认在同一局域网且已开启分享。'
        : count
          ? `找到 ${count} 台主机`
          : '未发现主机，请确认在同一局域网且已开启分享。';
    } catch (error) {
      if (scan === scanGeneration) lanStatus.textContent = String(error);
    } finally {
      if (scan === scanGeneration) {
        activeScan = undefined;
        lanSearch.textContent = '搜索局域网';
      }
    }
  })();
});

const sharePanel = document.getElementById('share');
let sharePoll;
let shareRequest = 0;
let shareBusy = false;
let lanPairingId;
let lanPairingExpires;

async function updateShare(action = 'status') {
  clearTimeout(sharePoll);
  const request = ++shareRequest;
  shareBusy = action !== 'status';
  if (action === 'pair') renderPairings([]);
  try {
    const status = await invoke('local_share', { command: { action } });
    if (request !== shareRequest) return;
    localWebStatus.textContent = status.local_address
      ? `本机浏览器 · ${status.local_address}`
      : '本机 Web 入口不可用';
    localPair.hidden = !status.local_address;
    shareStatus.textContent =
      status.web_error ??
      (status.address ? `局域网分享 · ${status.address}` : '局域网分享已关闭');
    shareEnable.hidden = Boolean(status.address);
    sharePair.hidden = !status.address;
    if (
      lanPasswordForm.hidden ||
      status.lan_password_enabled !== lanPasswordEnabled
    )
      renderLanPassword(status.lan_password_enabled);
    if (action === 'pair') {
      lanPairingId = status.lan_pairing_id;
      lanPairingExpires = status.pairing_expires_at;
      renderPairings(
        status.pairings ?? [],
        status.lan_endpoints ?? [],
        status.pairing_code,
      );
    } else if (
      selectedPairing &&
      (!status.address ||
        lanPairingExpires * 1000 <= Date.now() ||
        (lanPairingId && lanPairingId !== status.lan_pairing_id))
    ) {
      renderPairings([]);
    }
  } catch (error) {
    if (request === shareRequest) {
      if (action !== 'status') throw error;
      shareStatus.textContent = '无法读取分享状态';
      renderPairings([]);
      report(error);
    }
  } finally {
    if (request === shareRequest) {
      shareBusy = false;
      if (!sharePanel.hidden) sharePoll = setTimeout(updateShare, 1500);
    }
  }
}

const lanPasswordForm = document.getElementById('lan-password-form');
const lanPasswordInput = document.getElementById('local-lan-password');
const lanPasswordEdit = document.getElementById('lan-password-edit');
const lanPasswordSave = document.getElementById('lan-password-save');
const lanPasswordDisable = document.getElementById('lan-password-disable');
const lanPasswordNote = document.getElementById('lan-password-note');
const lanPasswordStatus = document.getElementById('lan-password-status');
let lanPasswordEnabled = false;
let editingLanPassword = false;
let revealGeneration = 0;
const showLanPassword = passwordEye(lanPasswordInput, (setVisible, button) => {
  const generation = ++revealGeneration;
  if (lanPasswordInput.type === 'text') {
    if (!editingLanPassword) lanPasswordInput.value = '';
    setVisible(false);
  } else if (editingLanPassword) setVisible(true);
  else
    act(button, async () => {
      const status = await invoke('local_share', {
        command: { action: 'lan_password_reveal' },
      });
      if (generation !== revealGeneration || editingLanPassword) return;
      lanPasswordInput.value = status.lan_password;
      setVisible(true);
    });
});

function renderLanPassword(enabled, editing = false) {
  ++revealGeneration;
  lanPasswordEnabled = Boolean(enabled);
  editingLanPassword = editing;
  const showField = enabled || editing;
  lanPasswordForm.hidden = false;
  lanPasswordInput.parentElement.hidden = !showField;
  lanPasswordInput.readOnly = !editing;
  lanPasswordInput.required = editing;
  lanPasswordInput.value = '';
  lanPasswordInput.placeholder = editing ? '至少 8 个字符' : '••••••••';
  showLanPassword(false);
  lanPasswordStatus.hidden = showField;
  lanPasswordEdit.textContent = enabled ? '修改' : '设置';
  lanPasswordEdit.hidden = editing;
  lanPasswordSave.hidden = !editing;
  lanPasswordNote.hidden = !editing;
  lanPasswordDisable.hidden = !enabled || editing;
  if (editing) lanPasswordInput.focus();
}

lanPasswordEdit.addEventListener('click', () =>
  renderLanPassword(lanPasswordEnabled, true),
);
document.getElementById('lan-password-cancel').addEventListener('click', () => {
  renderLanPassword(lanPasswordEnabled);
  lanPasswordEdit.focus();
});
lanPasswordForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!editingLanPassword) return;
  act(lanPasswordSave, async () => {
    const status = await invoke('local_share', {
      command: {
        action: 'lan_password_set',
        password: lanPasswordInput.value,
        recoverable: true,
      },
    });
    renderLanPassword(status.lan_password_enabled);
    lanPasswordEdit.focus();
  });
});
lanPasswordDisable.addEventListener('click', () =>
  act(lanPasswordDisable, async () => {
    const status = await invoke('local_share', {
      command: { action: 'lan_password_disable' },
    });
    renderLanPassword(status.lan_password_enabled);
    lanPasswordEdit.focus();
  }),
);

const lanKindLabels = {
  wifi: 'Wi-Fi',
  ethernet: '有线',
  bridge: '网桥',
  bond: '链路聚合',
  vlan: 'VLAN',
  vpn: 'VPN',
  virtual: '虚拟网卡',
  wsl: 'WSL',
  hyper_v: 'Hyper-V',
};

const redundantLanNames = {
  wifi: /^(wi-?fi|wlan)$/i,
  ethernet: /^(以太网|ethernet)$/i,
  wsl: /^wsl$/i,
  hyper_v: /^hyper-?v$/i,
  vpn: /^vpn$/i,
};

function describeLanEndpoint(address, endpoints = []) {
  const endpoint = endpoints.find((candidate) => candidate.address === address);
  const kind = lanKindLabels[endpoint?.kind] ?? '';
  const rawName = endpoint?.name?.trim() ?? '';
  const redundant =
    !rawName ||
    rawName.toLowerCase() === kind.toLowerCase() ||
    Boolean(redundantLanNames[endpoint?.kind]?.test(rawName));
  const name = redundant ? '' : rawName;
  const full = [kind, rawName].filter(Boolean).join(' · ');
  return { kind, name, rawName, full };
}

function formatExpiry(expires) {
  if (!expires) return { expired: false, countdown: false, text: '' };
  const remaining = Math.ceil((expires * 1000 - Date.now()) / 1000);
  if (remaining <= 0) return { expired: true, countdown: false, text: '' };
  if (remaining < 3600) {
    const minutes = Math.floor(remaining / 60);
    const seconds = String(remaining % 60).padStart(2, '0');
    return {
      expired: false,
      countdown: true,
      text: `${minutes}:${seconds} 后失效`,
    };
  }
  return {
    expired: false,
    countdown: false,
    text: `${inviteTime(expires)} 到期`,
  };
}

let selectedPairing;
let sharePairingCode = '';
let sharePairingCollapsed = false;
let shareCopyTimer;
let sharePinCopyTimer;
let shareCountdownTimer;

function resetShareCopy() {
  clearTimeout(shareCopyTimer);
  shareCopy.textContent = '复制链接';
  shareCopy.classList.remove('copied');
}

function resetSharePinCopy() {
  clearTimeout(sharePinCopyTimer);
  sharePinCopy.textContent = '复制';
  sharePinCopy.classList.remove('copied');
}

function stopShareCountdown() {
  clearInterval(shareCountdownTimer);
  shareCountdownTimer = undefined;
}

function syncShareCountdown() {
  if (!selectedPairing || !lanPairingExpires) {
    stopShareCountdown();
    shareExpiry.textContent = '';
    shareCollapsedStatus.textContent = '';
    return;
  }
  const expiry = formatExpiry(lanPairingExpires);
  if (expiry.expired) {
    renderPairings([]);
    return;
  }
  shareExpiry.textContent = `可用一次 · ${expiry.text}`;
  shareCollapsedStatus.textContent = `配对码已收起 · ${expiry.text}`;
  if (!sharePanel.hidden && expiry.countdown && !shareCountdownTimer) {
    shareCountdownTimer = setInterval(syncShareCountdown, 1000);
  } else if (sharePanel.hidden || !expiry.countdown) {
    stopShareCountdown();
  }
}

function setShareCollapsed(collapsed, moveFocus = false) {
  sharePairingCollapsed = Boolean(collapsed);
  shareCollapsed.hidden = !sharePairingCollapsed;
  shareCard.hidden = sharePairingCollapsed;
  if (sharePairingCollapsed) {
    shareAddressPicker.open = false;
    shareLink.hidden = true;
    shareLink.textContent = '';
  }
  if (moveFocus) {
    (sharePairingCollapsed ? shareExpand : shareCollapse).focus();
  }
}

function fillAddressDisplay(container, pairing) {
  const ip = container.querySelector('.lan-addr-ip');
  const kind = container.querySelector('.lan-addr-kind');
  const name = container.querySelector('.lan-addr-name');
  ip.textContent = pairing.address;
  kind.textContent = pairing.kind;
  kind.hidden = !pairing.kind;
  name.textContent = pairing.name;
  name.hidden = !pairing.name;
  container.title = pairing.tooltip;
}

function selectPairing(pairing) {
  selectedPairing = pairing;
  shareLink.hidden = true;
  shareLink.textContent = '';
  message.textContent = '';
  resetShareCopy();
  if (!pairing) {
    shareCode.removeAttribute('src');
    stopShareCountdown();
    return;
  }
  fillAddressDisplay(shareAddress, pairing);
  fillAddressDisplay(shareAddressValue, pairing);
  shareAddressTrigger.title = pairing.tooltip;
  shareAddressTrigger.setAttribute(
    'aria-label',
    `切换配对地址，当前 ${pairing.tooltip}`,
  );
  shareCode.alt = `${pairing.address} 的配对二维码`;
  shareCode.src = 'data:image/svg+xml,' + encodeURIComponent(pairing.qr);
  for (const option of shareAddressOptions.children) {
    option.setAttribute(
      'aria-pressed',
      String(option.dataset.address === pairing.address),
    );
  }
  syncShareCountdown();
}

function renderPairings(entries, endpoints = [], pairingCode = '') {
  const previousAddress = selectedPairing?.address;
  sharePairingCode = entries.length ? pairingCode || '' : '';
  resetSharePinCopy();
  sharePinRow.hidden = !sharePairingCode;
  sharePin.textContent = formatPairingPin(sharePairingCode);
  const pairings = entries.map((entry) => {
    const address = new URL(entry.url).host;
    const { kind, name, full } = describeLanEndpoint(address, endpoints);
    const tooltip = [address, full].filter(Boolean).join(' · ');
    return { ...entry, address, kind, name, tooltip };
  });
  shareResult.hidden = !pairings.length;
  sharePair.textContent = pairings.length ? '重新生成' : '生成配对码';
  if (!pairings.length) {
    lanPairingId = undefined;
    lanPairingExpires = undefined;
    stopShareCountdown();
  }
  setShareCollapsed(false);
  shareAddressPicker.open = false;
  shareAddressPicker.hidden = pairings.length < 2;
  shareAddress.hidden = !shareAddressPicker.hidden;
  shareAddressOptions.replaceChildren();
  if (!shareAddressPicker.hidden) {
    for (const pairing of pairings) {
      const option = document.createElement('button');
      option.type = 'button';
      option.dataset.address = pairing.address;
      option.title = pairing.tooltip;
      const main = document.createElement('span');
      main.className = 'lan-option-main';
      const ip = document.createElement('code');
      ip.className = 'lan-addr-ip';
      ip.textContent = pairing.address;
      const meta = document.createElement('span');
      meta.className = 'lan-option-meta';
      if (pairing.kind) {
        const kind = document.createElement('span');
        kind.className = 'lan-addr-kind';
        kind.textContent = pairing.kind;
        meta.append(kind);
      }
      const check = document.createElement('span');
      check.className = 'lan-option-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';
      meta.append(check);
      main.append(ip, meta);
      option.append(main);
      if (pairing.name) {
        const name = document.createElement('span');
        name.className = 'lan-option-name';
        name.textContent = pairing.name;
        option.append(name);
      }
      option.addEventListener('click', () => {
        selectPairing(pairing);
        shareAddressPicker.open = false;
        shareAddressTrigger.focus();
      });
      shareAddressOptions.append(option);
    }
  }
  selectPairing(
    pairings.find((pairing) => pairing.address === previousAddress) ??
      pairings[0],
  );
}

shareCollapse.addEventListener('click', () => setShareCollapsed(true, true));
shareExpand.addEventListener('click', () => {
  if (!selectedPairing) return;
  syncShareCountdown();
  if (!selectedPairing) return;
  setShareCollapsed(false, true);
});

shareAddressPicker.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !shareAddressPicker.open) return;
  event.preventDefault();
  shareAddressPicker.open = false;
  shareAddressTrigger.focus();
});
shareAddressPicker.addEventListener('focusout', (event) => {
  if (!shareAddressPicker.contains(event.relatedTarget))
    shareAddressPicker.open = false;
});
document.addEventListener('pointerdown', (event) => {
  if (!shareAddressPicker.contains(event.target))
    shareAddressPicker.open = false;
});

function selectTab(tab) {
  message.textContent = '';
  clearTimeout(tunnelPoll);
  clearTimeout(sharePoll);
  if (tab.id !== 'share-tab') stopShareCountdown();
  if (tab.id !== 'tunnel-tab') stopTunnelCountdown();
  if (tab.id === 'tunnel-tab') {
    syncTunnelCountdown();
    if (!tunnelBusy) updateTunnel();
  }
  if (tab.id !== 'share-tab' && !lanPasswordForm.hidden)
    renderLanPassword(lanPasswordEnabled);
  if (tab.id === 'share-tab') {
    syncShareCountdown();
    if (!shareBusy) updateShare();
  }
}

function showTab(tabs, tab) {
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    document.getElementById(item.getAttribute('aria-controls')).hidden =
      !selected;
  }
}

function wireTabs(tabs, select, locked) {
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      if (locked()) return;
      showTab(tabs, tab);
      select(tab);
    });
    tab.addEventListener('keydown', (event) => {
      const target =
        event.key === 'Home'
          ? tabs[0]
          : event.key === 'End'
            ? tabs.at(-1)
            : event.key === 'ArrowLeft'
              ? tabs.at(tabs.indexOf(tab) - 1)
              : event.key === 'ArrowRight'
                ? tabs[(tabs.indexOf(tab) + 1) % tabs.length]
                : null;
      if (!target || locked()) return;
      event.preventDefault();
      showTab(tabs, target);
      select(target);
      target.focus();
    });
  }
}

wireTabs(tabs, selectTab, () =>
  Boolean(transports?.running() && !transports?.backgroundable()),
);
shareEnable.addEventListener('click', () =>
  act(shareEnable, () => updateShare('enable')),
);
sharePair.addEventListener('click', () =>
  act(sharePair, () => updateShare('pair')),
);
localPair.addEventListener('click', () => {
  if (localPair.hasAttribute('aria-disabled')) return;
  act(localPair, async () => {
    const status = await invoke('local_share', {
      command: { action: 'pair_local' },
    });
    try {
      await navigator.clipboard.writeText(status.pairing_url);
    } catch {
      throw new Error('复制本机配对链接失败，请重试。');
    }
    const label = localPair.textContent;
    localPair.textContent = '已复制';
    localPair.setAttribute('aria-disabled', 'true');
    setTimeout(() => {
      localPair.textContent = '5 分钟有效';
      setTimeout(() => {
        localPair.textContent = label;
        localPair.removeAttribute('aria-disabled');
      }, 3000);
    }, 1000);
  });
});
sharePinCopy.addEventListener('click', async () => {
  if (!sharePairingCode) return;
  try {
    await navigator.clipboard.writeText(sharePairingCode);
  } catch {
    report('复制配对码失败，请手动输入。');
    return;
  }
  resetSharePinCopy();
  sharePinCopy.textContent = '已复制';
  sharePinCopy.classList.add('copied');
  sharePinCopyTimer = setTimeout(resetSharePinCopy, 1800);
});
shareCopy.addEventListener('click', async () => {
  const pairing = selectedPairing;
  if (!pairing) return;
  try {
    await navigator.clipboard.writeText(pairing.url);
  } catch {
    if (pairing !== selectedPairing) return;
    shareLink.textContent = pairing.url;
    shareLink.hidden = false;
    const range = document.createRange();
    range.selectNodeContents(shareLink);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    report('请复制选中的配对链接');
    return;
  }
  if (pairing !== selectedPairing) return;
  resetShareCopy();
  message.textContent = '';
  shareLink.hidden = true;
  shareLink.textContent = '';
  shareCopy.textContent = '已复制';
  shareCopy.classList.add('copied');
  shareCopyTimer = setTimeout(resetShareCopy, 1000);
});

const tunnelPanel = document.getElementById('tunnel');
const tunnelModes = [...tunnelPanel.querySelectorAll('[data-mode]')];
const tunnelStatus = document.getElementById('tunnel-status');
const tunnelProgressSlot = document.getElementById('tunnel-progress-slot');
const tunnelProgressCard = createProgressCard('公网隧道准备进度');
tunnelProgressSlot.append(tunnelProgressCard);
const tunnelAddress = document.getElementById('tunnel-address');
const tunnelHint = document.getElementById('tunnel-hint');
const tunnelStart = document.getElementById('tunnel-start');
const tunnelStop = document.getElementById('tunnel-stop');
const tunnelPair = document.getElementById('tunnel-pair');
const tunnelSettings = document.getElementById('tunnel-settings');
const tunnelResult = document.getElementById('tunnel-result');
const tunnelCode = document.getElementById('tunnel-code');
const tunnelCopy = document.getElementById('tunnel-copy');
const tunnelLink = document.getElementById('tunnel-link');
const tunnelInvite = document.getElementById('tunnel-invite');
const tunnelDuration = document.getElementById('tunnel-duration');
const tunnelExpiry = document.getElementById('tunnel-expiry');
const tunnelPairExpiry = document.getElementById('tunnel-pair-expiry');
const tunnelRevoke = document.getElementById('tunnel-revoke');

let tunnel;
let tunnelMode;
let tunnelPairing;
let tunnelPoll;
let tunnelCountdownTimer;
let tunnelRequest = 0;
let tunnelBusy = false;
let tunnelReadError;
let tunnelInviteExpires;

function inviteTime(value) {
  return new Date(value * 1000).toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function stopTunnelCountdown() {
  clearInterval(tunnelCountdownTimer);
  tunnelCountdownTimer = undefined;
}

function syncTunnelCountdown() {
  if (!tunnelPairing) {
    stopTunnelCountdown();
    tunnelPairExpiry.textContent = '';
    return;
  }
  if (tunnelPairing.named && !tunnelPairing.expires) {
    stopTunnelCountdown();
    tunnelPairExpiry.textContent = '可用一次';
    return;
  }
  const expiry = formatExpiry(tunnelPairing.expires);
  if (expiry.expired) {
    showTunnelPairing(null);
    renderTunnel();
    return;
  }
  tunnelPairExpiry.textContent = expiry.text
    ? `可用一次 · ${expiry.text}`
    : '可用一次';
  if (!tunnelPanel.hidden && expiry.countdown && !tunnelCountdownTimer) {
    tunnelCountdownTimer = setInterval(syncTunnelCountdown, 1000);
  } else if (tunnelPanel.hidden || !expiry.countdown) {
    stopTunnelCountdown();
  }
}

function showTunnelPairing(pairing) {
  tunnelPairing = pairing;
  tunnelResult.hidden = !pairing;
  tunnelLink.hidden = true;
  tunnelLink.textContent = '';
  tunnelCopy.textContent = '复制链接';
  if (pairing) {
    tunnelCode.src = 'data:image/svg+xml,' + encodeURIComponent(pairing.qr);
    syncTunnelCountdown();
  } else {
    tunnelCode.removeAttribute('src');
    stopTunnelCountdown();
    tunnelPairExpiry.textContent = '';
  }
}

function renderTunnel() {
  const mode = tunnelMode ?? tunnel?.mode ?? 'quick';
  const running = Boolean(tunnel?.url);
  const progress = tunnel?.progress;
  const switching = running && tunnel.mode !== mode;
  const needsSettings = mode === 'named' && !tunnel?.hostname;
  const downloading = progress?.stage === 'download';
  const stages = {
    check: '正在检查 cloudflared…',
    download: '正在下载 cloudflared',
    extract: '正在解压 cloudflared…',
    verify: '正在校验 cloudflared…',
    connect: '正在连接 Cloudflare…',
  };
  if (progress) tunnelTab.dataset.activity = 'running';
  else delete tunnelTab.dataset.activity;
  const showProgressCard = Boolean(
    progress && !tunnelReadError && !tunnel?.error,
  );
  tunnelStatus.hidden = showProgressCard;
  tunnelProgressSlot.hidden = !showProgressCard;
  if (showProgressCard) {
    renderProgressCard(tunnelProgressCard, {
      stageLabel: stages[progress.stage] ?? '正在准备公网隧道…',
      completed: progress.received ?? 0,
      total: downloading && progress.total ? progress.total : null,
      bytesText:
        downloading && !progress.total && progress.received
          ? `已下载 ${(progress.received / 1048576).toFixed(1)} MiB`
          : undefined,
      hint: '收起浮窗后会在后台继续',
    });
  } else {
    const text =
      tunnelReadError ??
      tunnel?.error ??
      (running
        ? '隧道已开启'
        : tunnel
          ? '隧道已关闭'
          : '请更新 Wingmate 管理服务');
    if (tunnelStatus.textContent !== text) tunnelStatus.textContent = text;
  }
  tunnelAddress.textContent = tunnel?.url ?? '';
  tunnelAddress.title = tunnelAddress.textContent;
  tunnelAddress.hidden = !running;
  const originHint = tunnel?.named_service
    ? `Cloudflare Service URL 使用 ${tunnel.named_service}。`
    : '';
  tunnelHint.textContent = needsSettings
    ? '先在 Wingmate 后台服务详情页填写域名和 Tunnel Token。'
    : switching
      ? '切换会断开现有公网连接。'
      : mode === 'quick'
        ? '连接器重启后会分配新地址，需要重新配对。'
        : originHint;
  tunnelHint.hidden = !tunnelHint.textContent;
  tunnelStart.hidden =
    !tunnel ||
    Boolean(progress) ||
    needsSettings ||
    (running && !switching && mode === 'quick');
  tunnelStart.textContent = switching
    ? '切换并重启'
    : running
      ? '重启隧道'
      : '开启隧道';
  tunnelStop.hidden = !tunnel?.mode;
  const canPair = running && !switching;
  tunnelPair.hidden = !canPair;
  tunnelPair.textContent = tunnelPairing ? '重新生成' : '生成配对码';
  tunnelInvite.hidden = mode !== 'named' || !tunnelInviteExpires;
  tunnelDuration.hidden = !canPair || tunnel?.mode !== 'named';
  tunnelExpiry.textContent = tunnelInviteExpires
    ? `${inviteTime(tunnelInviteExpires)} 到期`
    : '';
  tunnelRevoke.hidden = !tunnelInviteExpires;
  tunnelSettings.hidden = !needsSettings || !tunnel;
  for (const button of tunnelModes) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    button.disabled = tunnelBusy || Boolean(progress);
  }
  for (const control of [
    tunnelStart,
    tunnelStop,
    tunnelPair,
    tunnelSettings,
    tunnelDuration,
    tunnelRevoke,
  ])
    control.disabled = tunnelBusy;
}

async function updateTunnel(command = { action: 'status' }) {
  clearTimeout(tunnelPoll);
  const id = ++tunnelRequest;
  if (command.action !== 'status') {
    tunnelBusy = true;
    showTunnelPairing(null);
    message.textContent = '';
    renderTunnel();
  }
  try {
    const status = await invoke('local_share', { command });
    if (id !== tunnelRequest) return;
    tunnelReadError = undefined;
    if (status.tunnel?.url !== tunnel?.url) showTunnelPairing(null);
    tunnel = status.tunnel;
    tunnelInviteExpires = status.tunnel_invite_expires_at;
    if (command.action === 'tunnel_pair' && status.pairings?.[0]) {
      showTunnelPairing({
        ...status.pairings[0],
        id: status.tunnel_pairing_id,
        expires: status.pairing_expires_at,
        named: tunnel.mode === 'named',
      });
    } else if (
      tunnelPairing &&
      (tunnelPairing.expires * 1000 <= Date.now() ||
        (tunnelPairing.id && tunnelPairing.id !== status.tunnel_pairing_id) ||
        (tunnelPairing.named && tunnelInviteExpires !== tunnelPairing.expires))
    )
      showTunnelPairing(null);
  } catch (error) {
    if (id !== tunnelRequest) return;
    if (command.action === 'status') {
      tunnelReadError = String(error);
      showTunnelPairing(null);
    } else if (!tunnelPanel.hidden) report(error);
  } finally {
    if (id === tunnelRequest) {
      tunnelBusy = false;
      renderTunnel();
      if (!tunnelPanel.hidden)
        tunnelPoll = setTimeout(updateTunnel, tunnel?.progress ? 350 : 1500);
    }
  }
}

for (const button of tunnelModes)
  button.addEventListener('click', () => {
    tunnelMode = button.dataset.mode;
    renderTunnel();
  });
tunnelStart.addEventListener('click', () =>
  updateTunnel({
    action: 'tunnel_start',
    mode: tunnelMode ?? tunnel?.mode ?? 'quick',
  }),
);
tunnelStop.addEventListener('click', () =>
  updateTunnel({ action: 'tunnel_stop' }),
);
tunnelPair.addEventListener('click', () =>
  updateTunnel({
    action: 'tunnel_pair',
    long_lived: tunnel.mode === 'named' && tunnelDuration.value === '24h',
  }),
);
tunnelRevoke.addEventListener('click', () =>
  updateTunnel({ action: 'tunnel_revoke' }),
);
tunnelSettings.addEventListener('click', () =>
  act(tunnelSettings, () => invoke('open_tunnel_settings')),
);
tunnelCopy.addEventListener('click', () =>
  act(tunnelCopy, async () => {
    const pairing = tunnelPairing;
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.url);
      if (pairing === tunnelPairing) tunnelCopy.textContent = '已复制';
    } catch {
      if (pairing !== tunnelPairing) return;
      tunnelLink.textContent = pairing.url;
      tunnelLink.hidden = false;
      report('请手动复制配对链接');
    }
  }),
);

const transportRestore = invoke('transport_status')
  .catch(() => null)
  .then((snapshot) => transports.hydrate(snapshot));

invoke('local_share', { command: { action: 'status' } })
  .catch(() => null)
  .then(async (shareStatus) => {
    if (shareStatus?.tunnel) {
      tunnel = shareStatus.tunnel;
      tunnelInviteExpires = shareStatus.tunnel_invite_expires_at;
      if (tunnel.progress) tunnelTab.dataset.activity = 'running';
    }
    const restoredTransport = await transportRestore;
    if (!restoredTransport && shareStatus?.tunnel?.progress) {
      tunnelTab.click();
    }
  });
