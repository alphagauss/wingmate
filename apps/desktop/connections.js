import { normalizeError } from './_wingmate/errors/core.js';
import { createInlineErrorNotice } from './_wingmate/errors/dom.js';
import {
  animatePopoverExit,
  attachLayoutFlow,
  attachTabIndicator,
  createContentReveal,
  installMotionVisibility,
} from './_wingmate/motion/core.js';
import { mountPicker, positionDropdown } from './picker.js';
import {
  createProgressCard,
  renderProgressCard,
  setupTransports,
} from './transports.js';

const { invoke } = window.__TAURI_INTERNALS__;
const {
  theme,
  address,
  transport,
  hostId,
  anchor,
  supportsWsl,
  history: initialHistory,
  profiles: initialProfiles,
} = window.wingmateConnections;
const panel = document.querySelector('dialog');
const tabs = [...document.querySelectorAll('#panel-tabs [role="tab"]')];
const form = document.querySelector('form');
const link = document.getElementById('link');
const hostPicker = document.getElementById('host-picker');
mountPicker(hostPicker, forgetHost);
const message = document.getElementById('message');
const errorNoticeHost = document.getElementById('error-notice');
const inlineError = createInlineErrorNotice(errorNoticeHost, {
  source: '远程连接',
  dismissible: true,
});
const localWebStatus = document.getElementById('local-web-status');
const localPair = document.getElementById('local-pair');
const shareStatus = document.getElementById('share-status');
const shareEnable = document.getElementById('share-enable');
const sharePair = document.getElementById('share-pair');
const shareToggle = document.getElementById('share-toggle');
const shareResult = document.getElementById('share-result');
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

function syncMainError(error, title, source = '远程连接', identity) {
  const problem = normalizeError(error);
  const heading = title || problem.message || '操作失败';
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
      identity: identity || null,
      details: details || null,
      code:
        problem.code && problem.code !== 'client_error' ? problem.code : null,
      overlay: false,
    },
  }).catch(() => {});
}

function report(
  error,
  { notice = false, title, source = '远程连接', sync = true } = {},
) {
  if (!error) {
    message.textContent = '';
    inlineError.clear();
    return;
  }
  if (
    notice ||
    (typeof error === 'string' &&
      !title &&
      !/失败|无法|无效|错误|异常/.test(error))
  ) {
    inlineError.clear();
    message.textContent =
      typeof error === 'string' ? error : normalizeError(error).message;
    return;
  }
  message.textContent = '';
  inlineError.show(error, { title, source });
  if (sync) syncMainError(error, title, source);
}

const releaseMotionVisibility = installMotionVisibility();
// 仅对点击局域网主机行展开/收起登录框的局部列表启用补位；
// 各页签与表单面板的首次异步加载及切换直接落位，不触发整块平移补位。
const layoutTargets = ['#lan-hosts']
  .map((target) => document.querySelector(target))
  .filter(Boolean);

let layoutCleanups = [];
let panelTabsIndicator;
let methodsIndicator;
let tunnelModesIndicator;
let layoutDisposed = false;
// 延后到首帧之后再批量挂载布局补位与滑块指示器，避免弹出首帧出现连续的写-读强制同步回流。
const layoutAttachFrame = requestAnimationFrame(() => {
  if (layoutDisposed) return;
  for (const element of layoutTargets) {
    element.classList.add('wm-layout-scope');
  }
  layoutCleanups = layoutTargets.map((element) => attachLayoutFlow(element));
  panelTabsIndicator = attachTabIndicator(
    document.getElementById('panel-tabs'),
    { className: 'panel-tab-indicator' },
  );
  methodsIndicator = attachTabIndicator(document.getElementById('methods'), {
    className: 'segmented-indicator',
  });
  tunnelModesIndicator = attachTabIndicator(
    document.getElementById('tunnel-modes'),
    { className: 'segmented-indicator' },
  );
});

const disposeMotion = () => {
  if (layoutDisposed) return;
  layoutDisposed = true;
  cancelAnimationFrame(layoutAttachFrame);
  inlineError.destroy();
  panelTabsIndicator?.destroy();
  panelTabsIndicator = undefined;
  methodsIndicator?.destroy();
  methodsIndicator = undefined;
  tunnelModesIndicator?.destroy();
  tunnelModesIndicator = undefined;
  for (const cleanup of layoutCleanups) cleanup();
  layoutCleanups = [];
  window.removeEventListener('scroll', onShareAddressScroll, true);
  window.removeEventListener('resize', syncShareAddressPosition);
  releaseMotionVisibility();
};
window.addEventListener('pagehide', disposeMotion, { once: true });

let closing = false;
let transports;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(shareCountdownTimer);
  shareCountdownTimer = undefined;
  clearInterval(tunnelCountdownTimer);
  tunnelCountdownTimer = undefined;
  const animation = animatePopoverExit(panel, { offsetY: -4, scale: 0.985 });
  try {
    await animation?.finished;
    await invoke('close_connections');
    disposeMotion();
  } catch (error) {
    animation?.cancel();
    closing = false;
    report(error);
  }
}
document.getElementById('close').addEventListener('click', () => close());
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
  if (
    event.target instanceof Element &&
    event.target.closest('.picker-list, #share-address-options')
  ) {
    return;
  }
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

const recent = Array.isArray(initialHistory)
  ? Promise.resolve(initialHistory)
  : invoke('connection_history').catch((error) => {
      report(error);
      return [];
    });

let savedHosts = [];
let routeProbeGeneration = 0;
const hostRoutes = document.getElementById('host-routes');
const hostRouteOptions = document.getElementById('host-route-options');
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
const routeLabel = (route) => {
  const mode = route.mode || route.kind;
  if (
    mode === 'lan' ||
    (mode === 'web' && !route.origin?.startsWith('https:'))
  ) {
    const nic = lanKindLabels[route.interface_kind];
    return nic ? `局域网 · ${nic}` : '局域网';
  }
  return (
    {
      web: '公网',
      public: '公网',
      quick: '临时隧道',
      named: '具名隧道',
    }[mode] || '网页'
  );
};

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

function buildRouteButton(route, host, isCurrentHost, currentOrigin) {
  const isCurrent = isCurrentHost && route.origin === currentOrigin;
  const button = document.createElement('button');
  button.type = 'button';
  const suffix = isCurrent
    ? ' · 当前'
    : !route.can_exchange
      ? ' · 需配对'
      : isCurrentHost
        ? ' · 切换'
        : ' · 连接';
  button.textContent = `${routeLabel(route)} · ${route.origin}${suffix}`;
  if (isCurrent) {
    button.disabled = true;
  } else {
    button.addEventListener('click', () =>
      selectRoute(route, host.host_id, false),
    );
  }
  return button;
}

function showHostRoutes() {
  const host = savedHosts.find((item) => item.host_id === hostPicker.value);
  hostRoutes.hidden = !host;
  hostRouteOptions.replaceChildren();
  const generation = ++routeProbeGeneration;
  if (!host) return;
  const id = document.createElement('span');
  id.className = 'route-hint host-short-id';
  id.textContent = host.host_id.slice(0, 8);
  id.title = `主机 ID：${host.host_id}`;
  const listSlot = document.createElement('div');
  const probing = document.createElement('p');
  probing.className = 'route-hint';
  probing.textContent = '正在检测可用入口…';
  listSlot.append(probing);
  hostRouteOptions.append(id, listSlot);

  const isCurrentHost = Boolean(hostId && host.host_id === hostId);
  const currentOrigin = window.wingmateConnections.origin;
  invoke('probe_host_routes', { hostId: host.host_id })
    .then((probed) => {
      if (generation !== routeProbeGeneration) return;
      listSlot.replaceChildren();
      const reachable = [];
      const unreachable = [];
      for (const route of probed) {
        const isCurrent = isCurrentHost && route.origin === currentOrigin;
        if (route.reachable || isCurrent) reachable.push(route);
        else unreachable.push(route);
      }
      if (reachable.length > 0) {
        for (const route of reachable) {
          listSlot.append(
            buildRouteButton(route, host, isCurrentHost, currentOrigin),
          );
        }
      } else {
        const empty = document.createElement('p');
        empty.className = 'route-hint';
        empty.textContent = '当前没有可达入口';
        listSlot.append(empty);
      }
      if (unreachable.length > 0) {
        const details = document.createElement('details');
        details.className = 'unreachable-routes';
        const summary = document.createElement('summary');
        summary.textContent = `暂不可达（${unreachable.length}）`;
        const container = document.createElement('div');
        container.className = 'unreachable-route-list';
        for (const route of unreachable) {
          container.append(
            buildRouteButton(route, host, isCurrentHost, currentOrigin),
          );
        }
        details.append(summary, container);
        listSlot.append(details);
      }
    })
    .catch(() => {
      if (generation !== routeProbeGeneration) return;
      listSlot.replaceChildren();
      const fallback = document.createElement('p');
      fallback.className = 'route-hint';
      fallback.textContent = '无法检测可用入口';
      listSlot.append(fallback);
    });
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
    auto ? 'auto' : route.can_exchange === false ? 'pair' : 'exact',
  );
}

if (Array.isArray(initialHistory)) renderSavedHosts(initialHistory);
else recent.then(renderSavedHosts);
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
// 首帧同步填充当前主机与已保存主机后再打开浮窗，避免出现先空壳闪现再跳动。
if (!panel.open) panel.showModal();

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

let activeLoginReveal;
const exitingLogins = new Set();

function flushExitingLogins() {
  for (const entry of exitingLogins) {
    entry.reveal.destroy();
    entry.node.remove();
  }
  exitingLogins.clear();
}

function clearLogin(animate = false) {
  selectedHost?.setAttribute('aria-expanded', 'false');
  selectedHost = undefined;
  const node = activeLogin;
  const reveal = activeLoginReveal;
  activeLogin = undefined;
  activeLoginReveal = undefined;
  if (!animate) flushExitingLogins();
  if (!node) return;
  if (animate && reveal) {
    const entry = { node, reveal };
    exitingLogins.add(entry);
    reveal.setOpen(false);
    return;
  }
  reveal?.destroy();
  node.remove();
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
      const revealViewport = item.querySelector('.wm-reveal-viewport');
      const revealContent = item.querySelector('.wm-reveal-content');
      if (revealViewport && revealContent) {
        const reveal = createContentReveal(
          item,
          revealViewport,
          revealContent,
          {
            initialOpen: false,
            onSettled(isOpen) {
              if (!isOpen) {
                for (const entry of exitingLogins) {
                  if (entry.node === item) exitingLogins.delete(entry);
                }
                reveal.destroy();
                item.remove();
              }
            },
          },
        );
        activeLoginReveal = reveal;
        reveal.setOpen(true);
      }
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
      report('备用入口已配对', { notice: true });
    } else close();
  } catch (error) {
    const problem = normalizeError(error);
    if (errorStatus === message) {
      report(error, { title: '连接远程主机失败' });
    } else {
      errorStatus.textContent = problem.message;
      syncMainError(error, '连接远程主机失败');
    }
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
  initialProfiles,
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
    clearLogin(toggle);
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
      if (scan === scanGeneration) {
        lanStatus.textContent = normalizeError(error).message;
        syncMainError(error, '局域网搜索失败');
      }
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
let shareAutoRefreshing = false;
let lanPairingId;
let lanPairingExpires;

function applyShareStatus(status, { action = 'status' } = {}) {
  if (!status) return;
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
    shareAutoRefreshing = false;
    lanPairingId = status.lan_pairing_id;
    lanPairingExpires = status.pairing_expires_at;
    renderPairings(
      status.pairings ?? [],
      status.lan_endpoints ?? [],
      status.pairing_code,
    );
  } else if (selectedPairing) {
    if (!status.address) {
      renderPairings([]);
    } else {
      const nearExpiry =
        Boolean(lanPairingExpires) &&
        lanPairingExpires * 1000 - Date.now() <= 2000;
      const expiredNow =
        Boolean(lanPairingExpires) && lanPairingExpires * 1000 <= Date.now();
      const idChanged =
        Boolean(lanPairingId) && lanPairingId !== status.lan_pairing_id;
      if (expiredNow || (nearExpiry && !status.lan_pairing_id)) {
        if (canAutoRefreshShare()) refreshLanPairing();
        else renderPairings([]);
      } else if (idChanged) {
        renderPairings([]);
      }
    }
  }
}

async function updateShare(action = 'status', { silent = false } = {}) {
  clearTimeout(sharePoll);
  const request = ++shareRequest;
  shareBusy = action !== 'status';
  if (action === 'pair' && !silent) renderPairings([]);
  try {
    const status = await invoke('local_share', { command: { action } });
    if (request !== shareRequest) return;
    applyShareStatus(status, { action });
  } catch (error) {
    if (request === shareRequest) {
      shareAutoRefreshing = false;
      if (action !== 'status' && !silent) throw error;
      if (action === 'status') shareStatus.textContent = '无法读取分享状态';
      renderPairings([]);
      report(error);
    }
  } finally {
    if (request === shareRequest) {
      shareBusy = false;
      shareAutoRefreshing = false;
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

function canAutoRefreshShare() {
  return Boolean(
    selectedPairing &&
      !shareAutoRefreshing &&
      !shareBusy &&
      !sharePanel.hidden &&
      !sharePairingCollapsed &&
      !closing &&
      !document.hidden,
  );
}

function refreshLanPairing() {
  if (!canAutoRefreshShare()) return;
  shareAutoRefreshing = true;
  stopShareCountdown();
  shareExpiry.textContent = '正在刷新配对码、二维码与链接…';
  void updateShare('pair', { silent: true });
}

function syncShareCountdown() {
  if (!selectedPairing || !lanPairingExpires) {
    stopShareCountdown();
    shareExpiry.textContent = '';
    return;
  }
  if (shareAutoRefreshing) {
    stopShareCountdown();
    shareExpiry.textContent = '正在刷新配对码、二维码与链接…';
    return;
  }
  const expiry = formatExpiry(lanPairingExpires);
  if (expiry.expired) {
    if (canAutoRefreshShare()) refreshLanPairing();
    else renderPairings([]);
    return;
  }
  const subject = sharePairingCode ? '配对码、二维码与链接' : '二维码与链接';
  shareExpiry.textContent = `${subject}可用一次 · ${expiry.text}`;
  const visible = !sharePanel.hidden && !sharePairingCollapsed;
  if (visible && expiry.countdown && !shareCountdownTimer) {
    shareCountdownTimer = setInterval(syncShareCountdown, 1000);
  } else if (!visible || !expiry.countdown) {
    stopShareCountdown();
  }
}

function setShareCollapsed(collapsed) {
  sharePairingCollapsed = Boolean(collapsed);
  const hasPairing = Boolean(selectedPairing);
  shareResult.hidden = !hasPairing || sharePairingCollapsed;
  shareToggle.hidden = !hasPairing;
  shareToggle.textContent = sharePairingCollapsed ? '展开' : '收起';
  shareToggle.setAttribute('aria-expanded', String(!sharePairingCollapsed));
  if (sharePairingCollapsed) {
    shareAddressPicker.open = false;
    shareLink.hidden = true;
    shareLink.textContent = '';
    stopShareCountdown();
  } else if (hasPairing) {
    syncShareCountdown();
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
  sharePair.textContent = pairings.length ? '重新生成' : '生成配对码';
  if (!pairings.length) {
    lanPairingId = undefined;
    lanPairingExpires = undefined;
    stopShareCountdown();
  }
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
      const kind = document.createElement('span');
      kind.className = 'lan-addr-kind';
      kind.textContent = pairing.kind;
      kind.hidden = !pairing.kind;
      const check = document.createElement('span');
      check.className = 'lan-option-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';
      main.append(ip, kind, check);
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
  setShareCollapsed(false);
}

shareToggle.addEventListener('click', () => {
  if (!selectedPairing) return;
  if (sharePairingCollapsed) {
    const expiry = formatExpiry(lanPairingExpires);
    if (expiry.expired) {
      renderPairings([]);
      return;
    }
    setShareCollapsed(false);
  } else {
    setShareCollapsed(true);
  }
});

function syncShareAddressPosition() {
  if (!shareAddressPicker.open) return;
  if (
    !positionDropdown(shareAddressTrigger, shareAddressOptions, {
      maxHeight: 164,
    })
  ) {
    shareAddressPicker.open = false;
  }
}

function onShareAddressScroll(event) {
  if (
    event.target === shareAddressOptions ||
    shareAddressOptions.contains(event.target)
  ) {
    return;
  }
  syncShareAddressPosition();
}

shareAddressPicker.addEventListener('toggle', () => {
  if (shareAddressPicker.open) {
    syncShareAddressPosition();
    window.addEventListener('scroll', onShareAddressScroll, true);
    window.addEventListener('resize', syncShareAddressPosition);
  } else {
    delete shareAddressOptions.dataset.placement;
    window.removeEventListener('scroll', onShareAddressScroll, true);
    window.removeEventListener('resize', syncShareAddressPosition);
  }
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
  if (tab.id === 'connect-tab') {
    methodsIndicator?.sync({ animate: false });
  }
  if (tab.id !== 'share-tab') stopShareCountdown();
  if (tab.id !== 'tunnel-tab') stopTunnelCountdown();
  if (tab.id === 'tunnel-tab') {
    tunnelModesIndicator?.sync({ animate: false });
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
let tunnelAutoRefreshing = false;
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

function canAutoRefreshTunnel() {
  return Boolean(
    tunnelPairing &&
      !tunnelPairing.named &&
      !tunnelAutoRefreshing &&
      !tunnelBusy &&
      !tunnelPanel.hidden &&
      !closing &&
      !document.hidden &&
      tunnel?.url &&
      tunnel.mode === 'quick',
  );
}

function refreshTunnelPairing() {
  if (!canAutoRefreshTunnel()) return;
  tunnelAutoRefreshing = true;
  stopTunnelCountdown();
  tunnelPairExpiry.textContent = '正在刷新二维码与链接…';
  void updateTunnel({ action: 'tunnel_pair' }, { silent: true });
}

function syncTunnelCountdown() {
  if (!tunnelPairing) {
    stopTunnelCountdown();
    tunnelPairExpiry.textContent = '';
    return;
  }
  if (tunnelAutoRefreshing) {
    stopTunnelCountdown();
    tunnelPairExpiry.textContent = '正在刷新二维码与链接…';
    return;
  }
  if (tunnelPairing.named && !tunnelPairing.expires) {
    stopTunnelCountdown();
    tunnelPairExpiry.textContent = '二维码与链接可用一次';
    return;
  }
  const expiry = formatExpiry(tunnelPairing.expires);
  if (expiry.expired) {
    if (canAutoRefreshTunnel()) refreshTunnelPairing();
    else {
      showTunnelPairing(null);
      renderTunnel();
    }
    return;
  }
  tunnelPairExpiry.textContent = expiry.text
    ? `二维码与链接可用一次 · ${expiry.text}`
    : '二维码与链接可用一次';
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
  tunnelStop.textContent = downloading ? '暂停下载' : '关闭';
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

async function updateTunnel(
  command = { action: 'status' },
  { silent = false } = {},
) {
  clearTimeout(tunnelPoll);
  const id = ++tunnelRequest;
  if (command.action !== 'status') {
    tunnelBusy = true;
    if (!silent) showTunnelPairing(null);
    message.textContent = '';
    if (!silent) renderTunnel();
  }
  try {
    const status = await invoke('local_share', { command });
    if (id !== tunnelRequest) return;
    tunnelReadError = undefined;
    if (status.tunnel?.url !== tunnel?.url) showTunnelPairing(null);
    tunnel = status.tunnel;
    tunnelInviteExpires = status.tunnel_invite_expires_at;
    if (command.action === 'tunnel_pair' && status.pairings?.[0]) {
      tunnelAutoRefreshing = false;
      showTunnelPairing({
        ...status.pairings[0],
        id: status.tunnel_pairing_id,
        expires: status.pairing_expires_at,
        named: tunnel.mode === 'named',
      });
    } else if (tunnelPairing) {
      const nearExpiry =
        Boolean(tunnelPairing.expires) &&
        tunnelPairing.expires * 1000 - Date.now() <= 2000;
      const expiredNow =
        Boolean(tunnelPairing.expires) &&
        tunnelPairing.expires * 1000 <= Date.now();
      const idChanged =
        Boolean(tunnelPairing.id) &&
        tunnelPairing.id !== status.tunnel_pairing_id;
      const namedChanged =
        tunnelPairing.named && tunnelInviteExpires !== tunnelPairing.expires;
      if (
        !tunnelPairing.named &&
        (expiredNow || (nearExpiry && !status.tunnel_pairing_id))
      ) {
        if (canAutoRefreshTunnel()) refreshTunnelPairing();
        else showTunnelPairing(null);
      } else if (expiredNow || idChanged || namedChanged) {
        showTunnelPairing(null);
      }
    }
  } catch (error) {
    if (id !== tunnelRequest) return;
    tunnelAutoRefreshing = false;
    if (command.action === 'status') {
      tunnelReadError = normalizeError(error).message;
      showTunnelPairing(null);
    } else {
      if (silent) showTunnelPairing(null);
      if (!tunnelPanel.hidden)
        report(error, { title: '公网隧道操作失败', source: '公网隧道' });
    }
  } finally {
    if (id === tunnelRequest) {
      tunnelBusy = false;
      tunnelAutoRefreshing = false;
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
    // 浮窗打开即预水合「局域网」与「公网隧道」隐藏页签，首次切换时直接呈现最终布局。
    if (shareStatus) {
      if (shareRequest === 0) applyShareStatus(shareStatus);
      if (tunnelRequest === 0) {
        tunnelReadError = undefined;
        tunnel = shareStatus.tunnel;
        tunnelInviteExpires = shareStatus.tunnel_invite_expires_at;
        renderTunnel();
      } else if (shareStatus.tunnel?.progress) {
        tunnelTab.dataset.activity = 'running';
      }
    }
    const restoredTransport = await transportRestore;
    if (!restoredTransport && shareStatus?.tunnel?.progress) {
      tunnelTab.click();
    }
  });
