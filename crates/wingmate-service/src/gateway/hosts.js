const selectorPath = '/_wingmate/hosts';
const connectPath = '/_wingmate/host-connect';
const pendingKey = 'wingmate-host-request';
const hostsKey = 'wingmate-hosts';
const message = document.getElementById('message');
const fragment = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, '', location.pathname);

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

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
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
    message.textContent = '主机身份已变化。请核对地址后重新添加。';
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
      if (current.name)
        site.querySelector('a').textContent = '打开当前主机 · ' + current.name;
      site.hidden = false;
    }
  }
  const list = document.getElementById('hosts');
  for (const host of hosts) {
    const item = document.createElement('li');
    const details = document.createElement('details');
    const id = element('code', host.id);
    const copy = element('button', '复制主机 ID');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(host.id);
        message.textContent = '已复制主机 ID。';
      } catch {
        getSelection()?.selectAllChildren(id);
        message.textContent = '主机 ID 已选中，可手动复制。';
      }
    };
    details.append(element('summary', host.origins[0]), id, copy);
    const routes = document.createElement('div');
    routes.className = 'actions';
    for (const origin of host.origins) {
      const route = element('button', origin);
      route.onclick = () => start(address(origin), host.id);
      routes.append(route);
    }
    details.append(routes);
    const name = document.createElement('div');
    name.append(element('strong', host.name), details);
    const connect = element('button', '连接');
    connect.onclick = () => start(address(host.origins[0]), host.id);
    const forget = element('button', '忘记');
    forget.onclick = () => {
      hosts = hosts.filter((item) => item.id !== host.id);
      save(hosts);
      item.remove();
    };
    item.append(name, connect, forget);
    list.append(item);
  }
  document.getElementById('add-host').onsubmit = (event) => {
    event.preventDefault();
    const url = address(document.getElementById('address').value);
    if (!url) {
      message.textContent = '请输入 Wingmate 连接地址或配对链接。';
      return;
    }
    const saved = hosts.find((host) => host.origins.includes(url.origin));
    start(url, saved?.id);
  };
  document.getElementById('selector').hidden = false;
}

async function connectHost() {
  document.getElementById('heading').textContent = '连接主机';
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
    message.textContent = '请从「我的主机」重新发起连接。';
    return;
  }
  back.href = source.origin + selectorPath;

  message.textContent = '正在连接…';
  const identity = await fetch('/_wingmate').then((reply) => reply.json());
  if (identity.product !== 'wingmate' || !identity.host_id) {
    message.textContent = '这个入口未提供 Wingmate 主机身份。';
    return;
  }
  if (expected && identity.host_id !== expected) {
    message.textContent = '此地址已指向另一台主机。请核对后重新添加。';
    return;
  }
  document.getElementById('heading').textContent = identity.name || '连接主机';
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
    message.textContent = '配对未成功，请从主机获取新的链接。';
  } else {
    message.textContent = identity.password
      ? '请输入此主机的局域网密码。'
      : identity.transport === 'lan'
        ? '此主机未启用局域网密码，请输入主机上的 6 位配对码，或使用配对链接。'
        : '请从主机获取新的配对链接。';
  }
  if (identity.password) {
    const form = document.getElementById('login');
    form.hidden = false;
    form.onsubmit = async (event) => {
      event.preventDefault();
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const reply = await authenticate(
          '/_wingmate/login',
          document.getElementById('password').value,
        );
        if (reply.ok && finish(await verify())) return;
        message.textContent = (await reply.text()) || '无法登录主机。';
      } catch {
        message.textContent = '无法连接主机。';
      } finally {
        button.disabled = false;
      }
    };
  } else if (identity.transport === 'lan') {
    const form = document.getElementById('pair-code');
    form.hidden = false;
    form.onsubmit = async (event) => {
      event.preventDefault();
      const digits = document
        .getElementById('code')
        .value.replace(/[\s-]+/g, '');
      if (!/^\d{6}$/.test(digits)) {
        message.textContent = '请输入 6 位数字配对码。';
        return;
      }
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const reply = await authenticate('/?auth', digits);
        if (reply.ok && finish(await verify())) return;
        message.textContent =
          (await reply.text()) || '配对码无效或已失效，请在主机重新生成。';
      } catch {
        message.textContent = '无法连接主机。';
      } finally {
        button.disabled = false;
      }
    };
  }
}

try {
  if (location.pathname === selectorPath) await renderSelector();
  else await connectHost();
} catch {
  message.textContent = '无法读取主机记录或连接主机。';
}
