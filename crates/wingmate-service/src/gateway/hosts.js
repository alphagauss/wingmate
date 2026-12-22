import {
  getWindowErrorCenter,
  parseResponseError,
} from '/_wingmate/errors/core.js';
import {
  mountErrorHistoryButton,
  mountErrorHost,
} from '/_wingmate/errors/dom.js';
import { installMotionVisibility } from '/_wingmate/motion/core.js';

installMotionVisibility();
const errorCenter = getWindowErrorCenter();
mountErrorHost({ center: errorCenter });
mountErrorHistoryButton(document.getElementById('error-history-slot'), {
  center: errorCenter,
  compact: true,
});

const selectorPath = '/_wingmate/hosts';
const connectPath = '/_wingmate/host-connect';
const pendingKey = 'wingmate-host-request';
const hostsKey = 'wingmate-hosts';
const message = document.getElementById('message');
const modeBadge = document.getElementById('mode-badge');
const fragment = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, '', location.pathname);

const transportLabel = {
  lan: '局域网',
  public: '公网隧道',
  local: '本机',
};

function setStatus(text, tone = '') {
  message.textContent = text;
  if (tone) message.dataset.tone = tone;
  else delete message.dataset.tone;
}

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatOtp(raw) {
  const digits = raw.replace(/\D+/g, '').slice(0, 6);
  return digits.length > 3
    ? `${digits.slice(0, 3)} ${digits.slice(3)}`
    : digits;
}

function extractPairingSecret(raw) {
  const trimmed = raw.trim();
  if (uuidPattern.test(trimmed)) return { kind: 'token', value: trimmed };
  try {
    const url = new URL(trimmed);
    const token = url.searchParams.get('auth')?.trim() ?? '';
    if (uuidPattern.test(token)) return { kind: 'token', value: token };
  } catch {}
  const digits = trimmed.replace(/[\s-]+/g, '');
  if (/^\d{6}$/.test(digits)) return { kind: 'short', value: digits };
  return null;
}

function looksLikeLinkOrToken(raw) {
  const trimmed = raw.trim();
  return (
    /^https?:\/\//i.test(trimmed) ||
    trimmed.includes('?auth=') ||
    uuidPattern.test(trimmed) ||
    /[a-f]/i.test(trimmed)
  );
}

function address(value) {
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.hash ||
      (url.search && !/^\?auth=[0-9a-f-]{36}$/i.test(url.search))
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function chevronSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'wm-chevron');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'm4 6 4 4 4-4');
  svg.append(path);
  return svg;
}

function nonce() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function start(url, expected = '') {
  const challenge = nonce();
  sessionStorage.setItem(
    pendingKey,
    JSON.stringify({ challenge, origin: url.origin, expected }),
  );
  const query = new URLSearchParams({
    challenge,
    expected,
    return: location.origin,
    auth: url.searchParams.get('auth') ?? '',
  });
  location.assign(url.origin + connectPath + '#' + query);
}

function remember(hosts, id, name, origin) {
  const previous = hosts.find((host) => host.id === id);
  return [
    {
      id,
      name: name?.slice(0, 72) || new URL(origin).host,
      origins: [...new Set([origin, ...(previous?.origins ?? [])])],
    },
    ...hosts.filter((host) => host.id !== id),
  ].slice(0, 20);
}

function save(hosts) {
  localStorage.setItem(hostsKey, JSON.stringify(hosts));
}

function syncHostsState(hosts) {
  const count = document.getElementById('hosts-count');
  const empty = document.getElementById('hosts-empty');
  count.textContent = hosts.length ? `${hosts.length} 台` : '';
  empty.hidden = hosts.length > 0;
}

async function renderSelector() {
  const stored = JSON.parse(localStorage.getItem(hostsKey) ?? '[]');
  const request = JSON.parse(sessionStorage.getItem(pendingKey) ?? 'null');
  sessionStorage.removeItem(pendingKey);
  let hosts = stored;
  if (request && request.challenge === fragment.get('challenge')) {
    const hostId = fragment.get('host_id');
    const origin = fragment.get('origin');
    if (
      origin === request.origin &&
      /^[0-9a-f-]{36}$/i.test(hostId ?? '') &&
      (!request.expected || request.expected === hostId)
    ) {
      save(remember(stored, hostId, fragment.get('name'), origin));
      location.replace(origin + '/_wingmate/open');
      return;
    }
    setStatus('主机身份已变化。请核对地址后重新添加。', 'error');
  }
  const currentSession = await fetch('/_wingmate/session');
  if (currentSession.status === 204) {
    const current = await fetch('/_wingmate').then((reply) => reply.json());
    if (
      current.host_id === currentSession.headers.get('X-Wingmate-Host-Id') &&
      !hosts.some(
        (host) =>
          host.id === current.host_id && host.origins.includes(location.origin),
      )
    ) {
      const site = document.getElementById('current-site');
      const siteName = document.getElementById('current-site-name');
      const siteLink = document.getElementById('current-site-link');
      if (current.name) {
        siteName.textContent = current.name;
        siteLink.textContent = '打开工作台';
      }
      site.hidden = false;
    }
  }
  const list = document.getElementById('hosts');
  for (const host of hosts) {
    const item = element('li', undefined, 'hosts-item');
    const head = element('div', undefined, 'hosts-item-head');
    const info = element('div', undefined, 'hosts-item-info');
    info.append(
      element('span', host.name, 'hosts-item-name'),
      element('code', host.origins[0], 'wm-code-inline'),
    );
    const actions = element('div', undefined, 'hosts-item-actions');
    const connect = element(
      'button',
      '连接',
      'wm-btn wm-btn-primary wm-btn-sm',
    );
    connect.type = 'button';
    connect.onclick = () => start(address(host.origins[0]), host.id);
    const forget = element(
      'button',
      '忘记',
      'wm-btn wm-btn-danger-outline wm-btn-sm',
    );
    forget.type = 'button';
    forget.onclick = () => {
      hosts = hosts.filter((item) => item.id !== host.id);
      save(hosts);
      item.remove();
      syncHostsState(hosts);
    };
    actions.append(connect, forget);
    head.append(info, actions);

    const details = element('details', undefined, 'wm-disclosure');
    const summary = element('summary');
    summary.append(
      chevronSvg(),
      element(
        'span',
        host.origins.length > 1 ? '主机详情与备用入口' : '主机详情',
      ),
    );
    const body = element('div', undefined, 'wm-disclosure-body wm-inset');
    const id = element('span', host.id.slice(0, 8), 'hosts-short-id');
    id.title = `主机 ID：${host.id}`;
    const routes = element('div', undefined, 'hosts-routes');
    for (const origin of host.origins) {
      const route = element(
        'button',
        origin,
        'wm-btn wm-btn-sm hosts-route-btn',
      );
      route.type = 'button';
      route.onclick = () => start(address(origin), host.id);
      routes.append(route);
    }
    body.append(id, routes);
    details.append(summary, body);
    item.append(head, details);
    list.append(item);
  }
  syncHostsState(hosts);
  const addressInput = document.getElementById('address');
  addressInput.addEventListener('input', () => {
    addressInput.removeAttribute('aria-invalid');
  });
  document.getElementById('add-host').onsubmit = (event) => {
    event.preventDefault();
    const url = address(addressInput.value.trim());
    if (!url) {
      setStatus('请输入 Wingmate 连接地址或配对链接。', 'error');
      addressInput.setAttribute('aria-invalid', 'true');
      return;
    }
    addressInput.removeAttribute('aria-invalid');
    setStatus('');
    const saved = hosts.find((host) => host.origins.includes(url.origin));
    start(url, saved?.id);
  };
  document.getElementById('selector').hidden = false;
}

async function connectHost() {
  document.getElementById('heading').textContent = '连接主机';
  modeBadge.textContent = '连接验证';
  document.getElementById('connect').hidden = false;
  const source = address(fragment.get('return'));
  const challenge = fragment.get('challenge');
  const expected = fragment.get('expected');
  const back = document.getElementById('back');
  if (
    !source ||
    address(document.referrer)?.origin !== source.origin ||
    !/^[0-9a-f]{32}$/.test(challenge ?? '')
  ) {
    back.href = '/_wingmate/open';
    back.textContent = '打开此主机';
    setStatus('请从「我的主机」重新发起连接。', 'error');
    return;
  }
  back.href = source.origin + selectorPath;

  setStatus('正在连接…');
  const identity = await fetch('/_wingmate').then((reply) => reply.json());
  if (identity.product !== 'wingmate' || !identity.host_id) {
    setStatus('这个入口未提供 Wingmate 主机身份。', 'error');
    return;
  }
  if (expected && identity.host_id !== expected) {
    setStatus('此地址已指向另一台主机。请核对后重新添加。', 'error');
    return;
  }
  document.getElementById('heading').textContent = identity.name || '连接主机';
  const pill = document.getElementById('connect-host-pill');
  document.getElementById('connect-host-name').textContent =
    identity.name || location.host;
  document.getElementById('connect-host-kind').textContent =
    transportLabel[identity.transport] ?? 'Web';
  pill.hidden = false;

  const verify = () => fetch('/_wingmate/session');
  function finish(reply) {
    if (
      reply.status !== 204 ||
      reply.headers.get('X-Wingmate-Host-Id') !== identity.host_id
    )
      return false;
    const result = new URLSearchParams({
      challenge,
      origin: location.origin,
      host_id: identity.host_id,
      name: identity.name ?? '',
    });
    location.replace(source.origin + selectorPath + '#' + result);
    return true;
  }
  if (finish(await verify())) return;
  const authenticate = (path, body) =>
    fetch(path, {
      method: 'POST',
      headers: { 'X-Wingmate-Host-Id': identity.host_id },
      body,
    });
  const code = fragment.get('auth');
  if (code) {
    const reply = await authenticate('/?auth', code);
    if (reply.ok && finish(await verify())) return;
    setStatus('配对未成功，请从主机获取新的链接。', 'error');
  } else {
    setStatus(
      identity.password
        ? '请输入此主机的局域网密码。'
        : identity.transport === 'local'
          ? '请粘贴主机生成的本机配对链接，或输入 6 位一次性配对码。'
          : identity.transport === 'lan'
            ? '此主机未启用局域网密码，请输入主机上的 6 位配对码，或粘贴配对链接。'
            : '请从主机获取新的配对链接。',
    );
  }
  if (identity.password) {
    modeBadge.textContent = '局域网登录';
    const form = document.getElementById('login');
    const passwordInput = document.getElementById('password');
    const eye = document.getElementById('password-eye');
    eye.addEventListener('click', () => {
      const visible = passwordInput.type === 'password';
      passwordInput.type = visible ? 'text' : 'password';
      eye.setAttribute('aria-pressed', String(visible));
      eye.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
    });
    passwordInput.addEventListener('input', () => {
      passwordInput.removeAttribute('aria-invalid');
    });
    form.hidden = false;
    passwordInput.focus();
    form.onsubmit = async (event) => {
      event.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      button.textContent = '正在连接…';
      try {
        const reply = await authenticate(
          '/_wingmate/login',
          passwordInput.value,
        );
        if (reply.ok && finish(await verify())) return;
        const problem = await parseResponseError(reply, '无法登录主机。');
        setStatus(problem.message, 'error');
        if (reply.status >= 500 || reply.status === 429) {
          errorCenter.reportFailure('主机登录失败', problem, '我的主机');
        }
        passwordInput.setAttribute('aria-invalid', 'true');
      } catch (failure) {
        setStatus('无法连接主机。', 'error');
        errorCenter.reportFailure('无法连接主机', failure, '我的主机');
      } finally {
        button.disabled = false;
        button.textContent = '连接';
      }
    };
  } else if (identity.transport === 'lan' || identity.transport === 'local') {
    const isLocal = identity.transport === 'local';
    modeBadge.textContent = isLocal ? '本机配对' : '配对码登录';
    modeBadge.dataset.tone = 'accent';
    const form = document.getElementById('pair-code');
    const codeLabel = form.querySelector('label[for="code"]');
    const codeInput = document.getElementById('code');
    const codeHint = document.getElementById('pair-code-hint');
    if (codeLabel) {
      codeLabel.textContent = isLocal
        ? '配对链接或 6 位配对码'
        : '6 位一次性配对码';
    }
    codeInput.placeholder = isLocal
      ? '粘贴本机配对链接或输入 6 位配对码'
      : '输入 6 位配对码或粘贴配对链接';
    if (codeHint) {
      codeHint.textContent = isLocal
        ? '可在桌面「远程连接 → 分享」点击「复制本机配对链接」后粘贴到此处，或运行 wingmate share-pair-local。'
        : '在主机「远程连接 → 分享 → 局域网」中可查看 6 位配对码。';
    }
    codeInput.addEventListener('input', () => {
      if (looksLikeLinkOrToken(codeInput.value)) {
        codeInput.dataset.mode = 'link';
      } else {
        delete codeInput.dataset.mode;
        const formatted = formatOtp(codeInput.value);
        if (codeInput.value !== formatted) codeInput.value = formatted;
      }
      codeInput.removeAttribute('aria-invalid');
    });
    form.hidden = false;
    codeInput.focus();
    form.onsubmit = async (event) => {
      event.preventDefault();
      const secret = extractPairingSecret(codeInput.value);
      if (!secret) {
        setStatus('请输入 6 位数字配对码，或粘贴完整配对链接。', 'error');
        codeInput.setAttribute('aria-invalid', 'true');
        return;
      }
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      button.textContent = '正在配对…';
      try {
        const reply = await authenticate('/?auth', secret.value);
        if (reply.ok && finish(await verify())) return;
        const fallback =
          secret.kind === 'short'
            ? '配对码无效或已失效，请在主机重新生成。'
            : '配对链接无效或已失效，请在主机重新生成。';
        const problem = await parseResponseError(reply, fallback);
        setStatus(problem.message, 'error');
        if (reply.status >= 500 || reply.status === 429) {
          errorCenter.reportFailure('主机配对失败', problem, '我的主机');
        }
        codeInput.setAttribute('aria-invalid', 'true');
      } catch (failure) {
        setStatus('无法连接主机。', 'error');
        errorCenter.reportFailure('无法连接主机', failure, '我的主机');
      } finally {
        button.disabled = false;
        button.textContent = '配对并连接';
      }
    };
  }
}

try {
  if (location.pathname === selectorPath) await renderSelector();
  else await connectHost();
} catch (failure) {
  setStatus('无法读取主机记录或连接主机。', 'error');
  errorCenter.reportFailure('无法读取主机记录或连接主机', failure, '我的主机');
}
