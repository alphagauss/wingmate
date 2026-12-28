/**
 * Wingmate 后台服务详情页主体：分享此主机、连接主机、已配对设备。
 * 对齐 DSH SettingsCard 材质、原语控件与低重绘动效约束。
 */

import {
  getWindowErrorCenter,
  normalizeError,
} from '../../packages/errors/core.js';
import { createTransportConnections } from './transport-connections.jsx';

const tabLabels = {
  share: '分享此主机',
  connect: '连接主机',
  devices: '已配对设备',
};

const stages = {
  check: '正在检查 cloudflared…',
  extract: '正在解压 cloudflared…',
  verify: '正在校验 cloudflared…',
  connect: '正在连接 Cloudflare…',
};

const cacheKeys = {
  tab: 'connections.tab',
  mode: 'connections.mode',
  status: 'connections.status',
  method: 'connections.connectMethod',
  savedHosts: 'connections.savedHosts',
};

let scanId = 0;
let requestTunnelSettings = false;

export function revealTunnelSettings() {
  requestTunnelSettings = true;
  window.dispatchEvent(new Event('wingmate:show-named-tunnel'));
}

function inviteTime(expires) {
  return new Date(expires * 1000).toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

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

function formatExpiry(expires, nowMs = Date.now()) {
  if (!expires) return { expired: false, countdown: false, text: '' };
  const remaining = Math.ceil((expires * 1000 - nowMs) / 1000);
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

function currentPairing(pairing, id) {
  return pairing &&
    pairing.expires * 1000 > Date.now() &&
    (!pairing.id || pairing.id === id)
    ? pairing
    : null;
}

export function createConnectionDetails(react, primitives, ui, viewCache) {
  const { createElement: h, useEffect, useId, useRef, useState } = react;
  const {
    AnimatedRows,
    Button,
    IconCheckOutlineRegular,
    IconCopyOutlineRegular,
    IconEyeOffOutlineRegular,
    IconEyeOutlineRegular,
    Input,
    Modal,
    SegmentedControl,
    SegmentedTabs,
    StateDot,
    Switch,
    Tag,
    writeClipboard,
  } = primitives;
  const {
    CopyButton,
    DisclosureSection,
    LayoutFlow,
    ProgressBar,
    RemoveRecord,
    SelectMenu,
    SettingRow,
    StatusIndicator,
    useDelayedPending,
  } = ui;

  const {
    SshConnections,
    WslConnections,
    useTransportSnapshot,
    useInlineTransport,
    TransportSnapshotCard,
  } = createTransportConnections(react, primitives, ui, viewCache);

  function formatPairingPin(code) {
    return code && code.length === 6
      ? `${code.slice(0, 3)} ${code.slice(3)}`
      : code || '';
  }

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

  function Pairing({ pairing, onExpire, onAutoRefresh }) {
    const [address, setAddress] = useState('');
    const [nowMs, setNowMs] = useState(() => Date.now());
    const [refreshing, setRefreshing] = useState(false);
    const onExpireRef = useRef(onExpire);
    onExpireRef.current = onExpire;
    const onAutoRefreshRef = useRef(onAutoRefresh);
    onAutoRefreshRef.current = onAutoRefresh;
    const mountedRef = useRef(true);
    const refreshedKeyRef = useRef('');
    const pairingKey = `${pairing.id ?? ''}:${pairing.expires ?? ''}`;

    useEffect(
      () => () => {
        mountedRef.current = false;
      },
      [],
    );

    useEffect(() => {
      setNowMs(Date.now());
      setRefreshing(false);
      refreshedKeyRef.current = '';
    }, [pairingKey]);

    const expiry = formatExpiry(pairing.expires, nowMs);

    useEffect(() => {
      if (!pairing.expires) return;
      const triggerExpiry = () => {
        if (onAutoRefreshRef.current && !document.hidden) {
          if (refreshedKeyRef.current === pairingKey) return;
          refreshedKeyRef.current = pairingKey;
          setRefreshing(true);
          Promise.resolve(onAutoRefreshRef.current()).then((reply) => {
            if (
              !reply?.pairings?.length &&
              mountedRef.current &&
              refreshedKeyRef.current === pairingKey
            ) {
              onExpireRef.current?.();
            }
          });
        } else {
          onExpireRef.current?.();
        }
      };
      const current = formatExpiry(pairing.expires, Date.now());
      if (current.expired) {
        triggerExpiry();
        return;
      }
      if (!current.countdown) return;
      const timer = setInterval(() => {
        const tick = Date.now();
        if (formatExpiry(pairing.expires, tick).expired) {
          clearInterval(timer);
          triggerExpiry();
          return;
        }
        setNowMs(tick);
      }, 1000);
      return () => clearInterval(timer);
    }, [pairing.expires, pairingKey]);

    if (expiry.expired && !refreshing) return null;

    const entries = pairing.entries;
    const entry =
      entries.find((item) => new URL(item.url).origin === address) ??
      entries[0];
    const origin = new URL(entry.url).origin;
    const subject = pairing.code ? '配对码、二维码与链接' : '二维码与链接';
    const footLabel = refreshing
      ? `正在刷新${subject}…`
      : expiry.text
        ? `${subject}可用一次 · ${expiry.text}`
        : `${subject}可用一次`;

    const selectOptions = entries.map((item) => {
      const itemOrigin = new URL(item.url).origin;
      return {
        value: itemOrigin,
        label: item.label || itemOrigin,
        title: item.tooltip || item.label || itemOrigin,
        address: item.address || itemOrigin,
        kind: item.kind || '',
        name: item.name || '',
      };
    });

    return (
      <div className="wm-inset wm-pairing-card">
        {pairing.code && (
          <div className="wm-pairing-head">
            <div className="wm-pairing-pin-row">
              <span className="wm-muted">一次性配对码</span>
              <code className="wm-pairing-pin wm-tabular">
                {formatPairingPin(pairing.code)}
              </code>
              <CopyButton value={pairing.code}>复制配对码</CopyButton>
            </div>
          </div>
        )}

        <div
          className={
            pairing.code
              ? 'wm-pairing-target wm-pairing-target-divided'
              : 'wm-pairing-target'
          }
        >
          {entries.length > 1 ? (
            <SelectMenu
              label="配对地址"
              value={origin}
              options={selectOptions}
              renderValue={(current) => (
                <span className="wm-lan-trigger">
                  <code className="wm-lan-addr">{current.address}</code>
                  {current.kind && (
                    <span className="wm-lan-trigger-kind">{current.kind}</span>
                  )}
                  {current.name && (
                    <span className="wm-lan-trigger-name">{current.name}</span>
                  )}
                </span>
              )}
              onChange={setAddress}
            />
          ) : entry.address ? (
            <div className="wm-lan-item" title={entry.tooltip || entry.address}>
              <code className="wm-code wm-lan-addr">{entry.address}</code>
              {entry.kind && <Tag tone="neutral">{entry.kind}</Tag>}
              {entry.name && (
                <span className="wm-muted wm-lan-name">{entry.name}</span>
              )}
            </div>
          ) : (
            <code className="wm-code">{entry.label || origin}</code>
          )}
        </div>

        <div className="wm-pairing-body">
          <div className="wm-qr-frame">
            <img
              width={112}
              height={112}
              className="wm-qr-img"
              alt="配对二维码"
              src={'data:image/svg+xml,' + encodeURIComponent(entry.qr)}
            />
          </div>
          <div className="wm-pairing-info">
            <span className="wm-sub-title">扫码或复制配对链接</span>
            {entries.length > 1 && (
              <span className="wm-muted">切换上方地址会更新此二维码与链接</span>
            )}
            <CopyButton value={entry.url} />
          </div>
        </div>

        <div className="wm-pairing-foot">
          <span className="wm-muted wm-tabular">{footLabel}</span>
        </div>
      </div>
    );
  }

  function NamedTunnel({ tunnel, expanded, pending, run }) {
    const [open, setOpen] = useState(() =>
      Boolean(expanded || !tunnel.hostname),
    );
    const [notice, setNotice] = useState('');

    useEffect(() => {
      if (expanded || !tunnel.hostname) setOpen(true);
    }, [expanded, tunnel.hostname]);

    async function save(event) {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      setNotice('');
      if (
        await run({
          action: 'tunnel_configure',
          hostname: data.get('hostname'),
          token: data.get('token')?.trim() || undefined,
        })
      ) {
        form.elements.namedItem('token').value = '';
        setNotice('已保存，下次开启或重启隧道时生效');
      }
    }

    return (
      <DisclosureSection
        title="具名隧道配置"
        summary={tunnel.hostname ? '已配置' : '未配置'}
        open={open}
        onToggle={() => setOpen((prev) => !prev)}
      >
        <form method="post" className="wm-stack wm-form-narrow" onSubmit={save}>
          <label className="wm-field">
            <span className="wm-field-label">公开域名</span>
            <Input
              name="hostname"
              key={tunnel.hostname}
              defaultValue={tunnel.hostname ?? ''}
              required
              placeholder="wingmate.example.com"
              spellCheck={false}
              autoComplete="off"
              disabled={pending}
              className="wm-input-full"
            />
          </label>
          <label className="wm-field">
            <span className="wm-field-label">Tunnel Token</span>
            <Input
              name="token"
              type="password"
              autoComplete="off"
              disabled={pending}
              required={!tunnel.hostname}
              className="wm-input-full"
              placeholder={
                tunnel.hostname
                  ? '留空保留已保存的 Token'
                  : '粘贴 Cloudflare Tunnel Token'
              }
            />
          </label>
          <div className="wm-field">
            <span className="wm-field-label">
              Cloudflare 发布路由的 Service URL
            </span>
            <code className="wm-code">
              {tunnel.named_service ?? '本机 Web 入口不可用'}
            </code>
            {tunnel.named_service && (
              <CopyButton value={tunnel.named_service}>复制地址</CopyButton>
            )}
          </div>
          <div className="wm-actions">
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={pending}
            >
              保存配置
            </Button>
            {notice && (
              <span role="status" className="wm-detail">
                {notice}
              </span>
            )}
          </div>
        </form>
      </DisclosureSection>
    );
  }

  function LanPassword({ enabled, local, pending, run, confirm }) {
    const [editing, setEditing] = useState(false);
    const [showPassword, setShowPassword] = useState(false);
    const [notice, setNotice] = useState('');

    async function save(event) {
      event.preventDefault();
      const form = event.currentTarget;
      const password = new FormData(form).get('password');
      if (typeof password !== 'string' || !password) return;
      setNotice('');
      const command = local
        ? { action: 'lan_password_set', password, recoverable: true }
        : { action: 'lan_password_set', password };
      if (await run(command)) {
        form.reset();
        setEditing(false);
        setShowPassword(false);
        setNotice('已保存');
      }
    }

    return (
      <div className="wm-stack">
        <SettingRow
          label={
            <>
              <span>局域网密码</span>
              <Tag tone={enabled ? 'success' : 'neutral'}>
                {enabled ? '已设置' : '未设置'}
              </Tag>
            </>
          }
          compact
          wrap
          control={
            !editing && (
              <div className="wm-actions">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    setNotice('');
                    setShowPassword(false);
                    setEditing(true);
                  }}
                >
                  {enabled ? '修改' : '设置'}
                </Button>
                {enabled && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="wm-danger-outline"
                    disabled={pending}
                    onClick={() => {
                      setNotice('');
                      confirm(
                        '停用局域网密码',
                        '已配对的设备不受影响，后续局域网连接需使用配对链接。',
                        { action: 'lan_password_disable' },
                      );
                    }}
                  >
                    停用
                  </Button>
                )}
              </div>
            )
          }
        >
          {notice && (
            <span className="wm-detail" role="status">
              {notice}
            </span>
          )}
        </SettingRow>
        {editing && (
          <form method="post" className="wm-inset" onSubmit={save}>
            <div className="wm-inline-form">
              <div className="wm-input-grow">
                <Input
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  aria-label="局域网密码"
                  placeholder="至少 8 个字符"
                  autoComplete="new-password"
                  autoFocus
                  required
                  minLength={8}
                  maxLength={256}
                  disabled={pending}
                  className="wm-input-full"
                />
              </div>
              <Button
                size="sm"
                variant="outline"
                className="wm-icon-btn"
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                title={showPassword ? '隐藏' : '显示'}
                aria-pressed={showPassword}
                disabled={pending}
                icon={
                  showPassword ? (
                    <IconEyeOffOutlineRegular size={16} />
                  ) : (
                    <IconEyeOutlineRegular size={16} />
                  )
                }
                onClick={() => setShowPassword(!showPassword)}
              />
            </div>
            <span className="wm-muted">
              {local
                ? '局域网内其他设备可用此密码登录，同时可在标题栏连接面板查看'
                : '局域网内其他设备可用此密码登录；主机仅保存校验值，不提供明文查看'}
            </span>
            <div className="wm-actions">
              <Button
                size="sm"
                type="submit"
                variant="primary"
                disabled={pending}
              >
                保存
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setEditing(false);
                  setShowPassword(false);
                }}
              >
                取消
              </Button>
            </div>
          </form>
        )}
      </div>
    );
  }

  function ShareHost({
    status,
    lanPair,
    publicPair,
    onLanPairExpire,
    onPublicPairExpire,
    lanCardVisibleRef,
    publicCardVisibleRef,
    mode,
    setMode,
    expanded,
    bridge,
    pending,
    run,
    confirm,
  }) {
    const modeId = useId();
    const durationId = useId();
    const [localCopied, setLocalCopied] = useState(false);
    const [localNotice, setLocalNotice] = useState('');
    const [localLink, setLocalLink] = useState('');
    const [duration, setDuration] = useState('5m');
    const [lanCollapsed, setLanCollapsed] = useState(false);
    const [publicCollapsed, setPublicCollapsed] = useState(false);
    const localTimer = useRef(null);

    useEffect(() => {
      setLanCollapsed(false);
    }, [lanPair?.id, lanPair?.expires]);

    useEffect(() => {
      setPublicCollapsed(false);
    }, [publicPair?.id, publicPair?.expires]);

    const tunnel = status.tunnel;
    const selectedMode = mode ?? tunnel?.mode ?? 'quick';
    const running = Boolean(tunnel?.url);
    const switching = running && tunnel.mode !== selectedMode;
    const lanCardVisible = Boolean(lanPair && !lanCollapsed);
    const publicCardVisible = Boolean(
      !switching && publicPair && !publicCollapsed,
    );

    useEffect(() => {
      if (lanCardVisibleRef) lanCardVisibleRef.current = lanCardVisible;
      return () => {
        if (lanCardVisibleRef) lanCardVisibleRef.current = false;
      };
    }, [lanCardVisible, lanCardVisibleRef]);

    useEffect(() => {
      if (publicCardVisibleRef)
        publicCardVisibleRef.current = publicCardVisible;
      return () => {
        if (publicCardVisibleRef) publicCardVisibleRef.current = false;
      };
    }, [publicCardVisible, publicCardVisibleRef]);

    useEffect(
      () => () => {
        if (localTimer.current !== null) clearTimeout(localTimer.current);
      },
      [],
    );

    const local = Boolean(bridge.connectRemote);
    const access = local ? 'local' : status.access;
    const named = selectedMode === 'named';
    const replacingQuick = running && !switching && !named;
    const progress = tunnel?.progress;
    const percent = progress?.total
      ? Math.min(100, Math.floor((progress.received * 100) / progress.total))
      : undefined;

    const tunnelStatus =
      tunnel?.error ??
      (progress?.stage === 'download'
        ? percent === undefined
          ? '正在下载 cloudflared…'
          : `正在下载 cloudflared · ${percent}%`
        : (stages[progress?.stage] ??
          (running
            ? `运行中 · ${tunnel.mode === 'named' ? '具名隧道' : '临时隧道'}`
            : '通过 Cloudflare 隧道提供公网访问')));

    const tunnelDot = tunnel?.error
      ? 'error'
      : progress
        ? 'ongoing'
        : running
          ? 'done'
          : undefined;

    const tunnelTag = tunnel?.error
      ? { label: '异常', tone: 'danger' }
      : progress
        ? { label: '准备中', tone: 'warning' }
        : running
          ? { label: '运行中', tone: 'success' }
          : { label: '已关闭', tone: 'neutral' };

    const startLabel = switching
      ? '切换并重启'
      : replacingQuick
        ? '更换公网地址'
        : running
          ? '重启隧道'
          : '开启隧道';
    const start = { action: 'tunnel_start', mode: selectedMode };
    const startNotice =
      access === 'public'
        ? named
          ? '你当前正通过公网隧道连接，操作后会立即断开，隧道恢复后可从具名域名重新连接。'
          : '你当前正通过公网隧道连接，操作后会立即断开。临时隧道重启后会分配新地址，需从本机、SSH 或局域网重新获取配对链接。'
        : replacingQuick
          ? '旧地址和邀请会失效，当前公网连接会断开，需使用新链接重新配对。'
          : '当前公网连接会断开。';
    const stopNotice =
      access === 'public'
        ? '你当前正通过公网隧道连接，关闭后会立即断开。之后需通过本机、SSH 或局域网重新开启。'
        : '当前公网连接会断开。';
    const addresses = status.lan_addresses?.length
      ? status.lan_addresses
      : [status.address];
    const lanEnabled = status.lan_enabled ?? Boolean(status.address);

    async function localPair() {
      setLocalNotice('');
      setLocalLink('');
      const reply = await run({ action: 'pair_local' });
      if (!reply?.pairing_url) return;
      const ok = writeClipboard
        ? await writeClipboard(reply.pairing_url)
        : await navigator.clipboard
            ?.writeText(reply.pairing_url)
            .then(() => true)
            .catch(() => false);
      if (ok) {
        setLocalCopied(true);
        setLocalNotice('已复制 · 5 分钟内可用一次');
        if (localTimer.current !== null) clearTimeout(localTimer.current);
        localTimer.current = setTimeout(() => {
          localTimer.current = null;
          setLocalCopied(false);
        }, 1200);
      } else {
        setLocalLink(reply.pairing_url);
        setLocalNotice('请手动复制 · 5 分钟内可用一次');
      }
    }

    return (
      <LayoutFlow className="wm-stack-lg" resetOnWidthChange>
        <section aria-label="局域网分享" className="wm-card">
          {local && (
            <SettingRow
              label="本机浏览器"
              compact
              wrap
              control={
                <Button
                  size="sm"
                  variant="outline"
                  aria-label="复制本机配对链接"
                  disabled={pending || !status.local_address}
                  icon={
                    localCopied ? (
                      <IconCheckOutlineRegular size={14} />
                    ) : (
                      <IconCopyOutlineRegular size={14} />
                    )
                  }
                  onClick={localPair}
                >
                  {localCopied ? '已复制' : '复制配对链接'}
                </Button>
              }
            >
              <code className="wm-code">
                {status.local_address
                  ? `http://${status.local_address}`
                  : '本机 Web 入口不可用'}
              </code>
              {localNotice && (
                <span className="wm-muted" role="status">
                  {localNotice}
                </span>
              )}
              {localLink && <code className="wm-code">{localLink}</code>}
            </SettingRow>
          )}
          <div className={local ? 'wm-sub-block' : 'wm-stack'}>
            <SettingRow
              label={
                <>
                  <span>局域网分享</span>
                  <Tag tone={lanEnabled ? 'success' : 'neutral'}>
                    {lanEnabled ? '已开启' : '已关闭'}
                  </Tag>
                </>
              }
              compact
              control={
                <Switch
                  label="允许局域网访问"
                  checked={lanEnabled}
                  disabled={pending}
                  onChange={(enabled) =>
                    enabled
                      ? run({ action: 'enable', address: null })
                      : confirm(
                          '关闭局域网分享',
                          access === 'lan'
                            ? '你当前正通过局域网连接，关闭后会立即断开。'
                            : '当前局域网连接会断开。',
                          { action: 'disable' },
                        )
                  }
                />
              }
            >
              <span className="wm-muted">通过 HTTP 连接，适用于可信网络</span>
            </SettingRow>
            <div className="wm-sub-block">
              <LanPassword
                enabled={Boolean(status.lan_password_enabled)}
                local={local}
                pending={pending}
                run={run}
                confirm={confirm}
              />
              {status.address && (
                <SettingRow
                  label="局域网配对"
                  compact
                  wrap
                  control={
                    <div className="wm-actions">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending}
                        onClick={() => run({ action: 'pair' })}
                      >
                        {lanPair ? '重新生成' : '生成配对链接'}
                      </Button>
                      {lanPair && (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-expanded={!lanCollapsed}
                          onClick={() => {
                            if (
                              lanCollapsed &&
                              formatExpiry(lanPair.expires).expired
                            ) {
                              onLanPairExpire?.();
                              return;
                            }
                            setLanCollapsed((prev) => !prev);
                          }}
                        >
                          {lanCollapsed ? '展开' : '收起'}
                        </Button>
                      )}
                    </div>
                  }
                >
                  <div className="wm-lan-list">
                    {addresses.map((address) => {
                      const info = describeLanEndpoint(
                        address,
                        status.lan_endpoints,
                      );
                      const tooltip = [`http://${address}`, info.full]
                        .filter(Boolean)
                        .join(' · ');
                      return (
                        <div
                          key={address}
                          className="wm-lan-item"
                          title={tooltip}
                        >
                          <code className="wm-code wm-lan-addr">
                            http://{address}
                          </code>
                          {info.kind && <Tag tone="neutral">{info.kind}</Tag>}
                          {info.name && (
                            <span className="wm-muted wm-lan-name">
                              {info.name}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </SettingRow>
              )}
              {lanPair && !lanCollapsed && (
                <Pairing
                  pairing={lanPair}
                  onExpire={onLanPairExpire}
                  onAutoRefresh={() =>
                    run({ action: 'pair' }, { silent: true })
                  }
                />
              )}
            </div>
          </div>
        </section>

        <section aria-label="公网隧道" className="wm-card">
          <SettingRow
            label={
              <>
                <span>公网隧道</span>
                {tunnel && <Tag tone={tunnelTag.tone}>{tunnelTag.label}</Tag>}
              </>
            }
            compact
            wrap
            control={
              tunnel && (
                <div className="wm-actions">
                  {!progress && !(named && !tunnel.hostname) && (
                    <Button
                      size="sm"
                      variant={running ? 'outline' : 'primary'}
                      disabled={pending}
                      onClick={() =>
                        running
                          ? confirm(startLabel, startNotice, start)
                          : run(start)
                      }
                    >
                      {startLabel}
                    </Button>
                  )}
                  {tunnel.mode && (
                    <Button
                      size="sm"
                      variant="outline"
                      className={running ? 'wm-danger-outline' : undefined}
                      disabled={pending}
                      onClick={() => {
                        setMode(selectedMode);
                        if (!running && progress) {
                          run({ action: 'tunnel_stop' });
                        } else {
                          confirm('关闭隧道', stopNotice, {
                            action: 'tunnel_stop',
                          });
                        }
                      }}
                    >
                      {!running && progress?.stage === 'download'
                        ? '暂停下载'
                        : !running && progress
                          ? '取消'
                          : '关闭隧道'}
                    </Button>
                  )}
                </div>
              )
            }
          >
            <StatusIndicator
              state={tunnel ? tunnelDot : 'warning'}
              error={Boolean(tunnel?.error)}
            >
              <span className="wm-tabular">
                {tunnel ? tunnelStatus : '请更新 Wingmate 管理服务'}
              </span>
            </StatusIndicator>
            {tunnel?.url && <code className="wm-code">{tunnel.url}</code>}
          </SettingRow>

          {tunnel && (
            <div className="wm-subtabs-bar">
              <SegmentedControl
                id={modeId}
                label="隧道模式"
                value={selectedMode}
                disabled={pending || Boolean(progress)}
                options={[
                  { value: 'quick', label: '临时隧道' },
                  { value: 'named', label: '具名隧道' },
                ]}
                onChange={setMode}
              />
            </div>
          )}

          {progress?.stage === 'download' && (
            <ProgressBar
              label="连接器下载进度"
              max={percent === undefined ? undefined : 100}
              value={percent}
            />
          )}

          {tunnel && (
            <>
              {named ? (
                <NamedTunnel
                  tunnel={tunnel}
                  pending={pending}
                  run={run}
                  expanded={expanded}
                />
              ) : (
                running &&
                !switching && (
                  <span className="wm-muted">
                    临时隧道重启后会分配新地址，需要重新配对
                  </span>
                )
              )}
              {((running && !switching) ||
                (named && status.tunnel_invite_expires_at)) && (
                <div className="wm-sub-block">
                  <SettingRow
                    label="公网配对"
                    compact
                    wrap
                    control={
                      <div className="wm-actions">
                        {running && !switching && (
                          <>
                            {named && (
                              <div className="wm-segmented-inline">
                                <SegmentedControl
                                  id={durationId}
                                  label="邀请有效期"
                                  value={duration}
                                  disabled={pending}
                                  options={[
                                    { value: '5m', label: '5 分钟' },
                                    { value: '24h', label: '24 小时' },
                                  ]}
                                  onChange={setDuration}
                                />
                              </div>
                            )}
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={pending}
                              onClick={() =>
                                run({
                                  action: 'tunnel_pair',
                                  long_lived: named && duration === '24h',
                                })
                              }
                            >
                              {publicPair ||
                              (named && status.tunnel_invite_expires_at)
                                ? '重新生成'
                                : '生成配对链接'}
                            </Button>
                            {publicPair && (
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-expanded={!publicCollapsed}
                                onClick={() => {
                                  if (
                                    publicCollapsed &&
                                    formatExpiry(publicPair.expires).expired
                                  ) {
                                    onPublicPairExpire?.();
                                    return;
                                  }
                                  setPublicCollapsed((prev) => !prev);
                                }}
                              >
                                {publicCollapsed ? '展开' : '收起'}
                              </Button>
                            )}
                          </>
                        )}
                        {named && status.tunnel_invite_expires_at && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="wm-danger-outline"
                            disabled={pending}
                            onClick={() => run({ action: 'tunnel_revoke' })}
                          >
                            撤销邀请
                          </Button>
                        )}
                      </div>
                    }
                  >
                    <span className="wm-muted wm-tabular">
                      {named && status.tunnel_invite_expires_at
                        ? `未使用的邀请 · ${inviteTime(status.tunnel_invite_expires_at)} 到期`
                        : `可用一次 · ${named && duration === '24h' ? '24 小时' : '5 分钟'}有效`}
                    </span>
                  </SettingRow>
                </div>
              )}
              {!switching && publicPair && !publicCollapsed && (
                <Pairing
                  pairing={publicPair}
                  onExpire={onPublicPairExpire}
                  onAutoRefresh={
                    !publicPair.named
                      ? () =>
                          run(
                            { action: 'tunnel_pair', long_lived: false },
                            { silent: true },
                          )
                      : undefined
                  }
                />
              )}
            </>
          )}
        </section>

        {status.web_error && (
          <StatusIndicator state="error" error>
            {status.web_error}
          </StatusIndicator>
        )}
      </LayoutFlow>
    );
  }

  function WebAuthPrompt({
    auth,
    showPassword,
    onTogglePassword,
    busy,
    onSubmitPairing,
    onInvalidPairing,
    onSubmitPassword,
    onCancel,
  }) {
    if (!auth) return null;
    const lanPair = Boolean(auth.lan);
    return (
      <>
        {(auth.needs_pairing || auth.mode === 'pair') && (
          <div className="wm-inset wm-stack">
            {auth.needs_pairing && lanPair && (
              <span className="wm-muted">
                此主机未启用局域网密码，请在主机生成配对码后输入 6
                位数字或粘贴配对链接。
              </span>
            )}
            <form
              className="wm-inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                const target = resolvePairingInput(
                  event.currentTarget.elements.invitation.value,
                  auth.origin,
                  lanPair,
                );
                if (!target) {
                  onInvalidPairing(
                    lanPair
                      ? '请输入 6 位配对码或完整配对链接'
                      : '请粘贴此入口的完整配对链接',
                  );
                  return;
                }
                onSubmitPairing(target);
              }}
            >
              <div className="wm-input-grow">
                <Input
                  name="invitation"
                  type="text"
                  required
                  autoComplete="off"
                  aria-label={
                    lanPair ? '6 位配对码或配对链接' : '此入口的配对链接'
                  }
                  placeholder={
                    lanPair
                      ? '输入主机 6 位配对码或粘贴配对链接'
                      : '粘贴此入口的配对链接'
                  }
                  className="wm-input-full"
                />
              </div>
              <Button size="sm" type="submit" variant="primary" disabled={busy}>
                配对
              </Button>
              {onCancel && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={onCancel}
                >
                  取消
                </Button>
              )}
            </form>
          </div>
        )}
        {auth.needs_password && (
          <form
            method="post"
            className="wm-inset wm-inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              const password =
                event.currentTarget.elements.namedItem('password');
              onSubmitPassword(password.value);
              password.value = '';
            }}
          >
            <div className="wm-input-grow">
              <Input
                name="password"
                type={showPassword ? 'text' : 'password'}
                aria-label="局域网密码"
                placeholder="局域网密码"
                autoComplete="off"
                autoFocus
                required
                maxLength={256}
                disabled={busy}
                className="wm-input-full"
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              className="wm-icon-btn"
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              title={showPassword ? '隐藏密码' : '显示密码'}
              aria-pressed={showPassword}
              onClick={onTogglePassword}
              icon={
                showPassword ? (
                  <IconEyeOffOutlineRegular size={16} />
                ) : (
                  <IconEyeOutlineRegular size={16} />
                )
              }
            />
            <Button size="sm" type="submit" variant="primary" disabled={busy}>
              连接
            </Button>
            {onCancel && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={onCancel}
              >
                取消
              </Button>
            )}
          </form>
        )}
      </>
    );
  }

  function ConnectHost({ bridge, busy: externalBusy = false, onBusy }) {
    const [address, setAddress] = useState('');
    const [hosts, setHosts] = useState([]);
    const [searching, setSearching] = useState(false);
    const [scanStatus, setScanStatus] = useState('');
    const [ownBusy, setOwnBusy] = useState(false);
    const [auth, setAuth] = useState(null);
    const [showPassword, setShowPassword] = useState(false);
    const [error, setError] = useState(null);
    const active = useRef(null);
    const busy = ownBusy || externalBusy;

    useEffect(() => {
      const reportHost = (id, host) => {
        if (active.current?.id !== id) return;
        active.current.count += 1;
        setHosts((items) => [...items, host]);
      };
      window.wingmateLanHost = reportHost;
      return () => {
        delete window.wingmateLanHost;
        if (active.current) {
          bridge.cancelLanScan(active.current.id).catch(() => {});
          active.current = null;
        }
      };
    }, [bridge]);

    function stopSearch() {
      if (!active.current) return;
      const { id } = active.current;
      active.current = null;
      setSearching(false);
      setScanStatus('已取消搜索');
      bridge.cancelLanScan(id).catch((reason) => setScanStatus(String(reason)));
    }

    async function search() {
      if (active.current) return stopSearch();
      const scan = { id: ++scanId, count: 0 };
      active.current = scan;
      setHosts([]);
      setAuth(null);
      setError(null);
      setSearching(true);
      setScanStatus('正在搜索…');
      try {
        const timedOut = await bridge.scanLan(scan.id);
        if (active.current !== scan) return;
        if (timedOut === null) {
          setScanStatus('已取消搜索');
          return;
        }
        const result = scan.count
          ? `找到 ${scan.count} 台主机`
          : '未发现主机，请确认在同一局域网且已开启分享';
        setScanStatus(timedOut ? `搜索超时 · ${result}` : result);
      } catch (reason) {
        if (active.current === scan) setScanStatus(String(reason));
      } finally {
        if (active.current === scan) {
          active.current = null;
          setSearching(false);
        }
      }
    }

    async function connect(
      link,
      row,
      password,
      requested = link,
      expectedHostId,
      mode,
    ) {
      if (busy) return;
      setOwnBusy(true);
      onBusy?.(true);
      setError(null);
      if (password === undefined) {
        setAuth(null);
        setShowPassword(false);
      }
      try {
        const result = await bridge.connectRemote(
          link,
          password,
          requested,
          expectedHostId,
          mode,
        );
        if (result.needs_password || result.needs_pairing) {
          setAuth({ ...result, row, requested, mode });
        } else {
          setAddress('');
          setAuth(null);
          stopSearch();
          if (mode === 'pair') {
            setScanStatus('备用入口已配对');
            window.dispatchEvent(new Event('wingmate:connection-records'));
          }
        }
      } catch (reason) {
        const problem = normalizeError(reason);
        setError({ row, message: problem.message });
        getWindowErrorCenter().reportFailure(
          '连接远程主机失败',
          reason,
          '连接主机',
        );
      } finally {
        setOwnBusy(false);
        onBusy?.(false);
      }
    }

    function authFor(row) {
      return (
        <>
          {auth?.row === row && (
            <WebAuthPrompt
              auth={auth}
              showPassword={showPassword}
              onTogglePassword={() => setShowPassword(!showPassword)}
              busy={busy}
              onInvalidPairing={(message) => setError({ row, message })}
              onSubmitPairing={(target) =>
                connect(
                  target,
                  row,
                  undefined,
                  auth.origin,
                  auth.host_id,
                  auth.mode === 'pair' ? 'pair' : 'exact',
                )
              }
              onSubmitPassword={(value) =>
                connect(
                  auth.origin,
                  row,
                  value,
                  auth.origin,
                  auth.host_id,
                  auth.mode === 'pair' ? 'pair' : 'exact',
                )
              }
            />
          )}
          {error?.row === row && (
            <StatusIndicator state="error" error>
              {error.message}
            </StatusIndicator>
          )}
        </>
      );
    }

    function hostRow({ origin, name, host_id, password, paired }, row) {
      return (
        <div
          key={origin}
          data-row-key={origin}
          className="wm-animated-item wm-animated-item-padded wm-stack"
        >
          <SettingRow
            label={
              <>
                <span>{name || origin}</span>
                <Tag tone={paired ? 'success' : 'neutral'}>
                  {paired ? '已配对' : password ? '密码登录' : '需配对'}
                </Tag>
              </>
            }
            compact
            wrap
            control={
              <div className="wm-actions">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-expanded={auth?.row === row}
                  onClick={() => {
                    if (auth?.row === row) {
                      setAuth(null);
                      setError(null);
                    } else {
                      connect(origin, row, undefined, origin, host_id);
                    }
                  }}
                >
                  连接
                </Button>
              </div>
            }
          >
            {name && <code className="wm-code">{origin}</code>}
          </SettingRow>
          {authFor(row)}
        </div>
      );
    }

    return (
      <div className="wm-stack-lg">
        <form
          method="post"
          className="wm-stack"
          onSubmit={(event) => {
            event.preventDefault();
            connect(address, '', undefined, address, undefined, 'manual');
          }}
        >
          <h3 className="wm-sub-title">连接地址或配对链接</h3>
          <div className="wm-inline-form">
            <div className="wm-input-grow">
              <Input
                aria-label="连接地址或配对链接"
                type="text"
                inputMode="url"
                required
                autoComplete="off"
                placeholder="IPv4、IPv4:端口或完整链接"
                className="wm-input-full"
                value={address}
                disabled={busy}
                onChange={(event) => {
                  setAddress(event.target.value);
                  setAuth(null);
                  setError(null);
                }}
              />
            </div>
            <Button type="submit" size="sm" variant="primary" disabled={busy}>
              连接
            </Button>
          </div>
          {ownBusy && (
            <StatusIndicator state="ongoing">正在连接…</StatusIndicator>
          )}
        </form>
        {authFor('')}
        <section aria-label="局域网主机" className="wm-sub-block">
          <SettingRow
            label="局域网主机"
            compact
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={busy && !searching}
                onClick={search}
              >
                {searching ? '取消搜索' : '搜索局域网'}
              </Button>
            }
          >
            <StatusIndicator state={searching ? 'ongoing' : undefined}>
              {scanStatus || '搜索同一网络中的 Wingmate 主机'}
            </StatusIndicator>
          </SettingRow>
          {hosts.length > 0 && (
            <AnimatedRows
              rowKeys={hosts.map((host) => host.origin)}
              className="wm-animated-list"
            >
              {hosts.map((host) => hostRow(host, `scan:${host.origin}`))}
            </AnimatedRows>
          )}
        </section>
      </div>
    );
  }

  function snapshotMatchesHost(snapshot, host) {
    if (!snapshot) return false;
    if (snapshot.kind === 'ssh' && snapshot.profileId) {
      return host.routes.some(
        (route) =>
          route.kind === 'ssh' && route.profile_id === snapshot.profileId,
      );
    }
    if (snapshot.kind === 'wsl') {
      return host.routes.some(
        (route) => route.kind === 'wsl' && route.distro === snapshot.target,
      );
    }
    return false;
  }

  function SavedHostCard({
    bridge,
    host,
    busy,
    onBusy,
    removing,
    isCurrentHost,
    routeName,
    remove,
    hostSnapshot,
    transport,
  }) {
    const probedCacheKey = `connections.probedRoutes.${host.host_id}`;
    const [unreachableOpen, setUnreachableOpen] = useState(false);
    const [probed, setProbed] = useState(
      () => viewCache.get(probedCacheKey) ?? null,
    );
    const [probing, setProbing] = useState(false);
    const [webBusy, setWebBusy] = useState(false);
    const [webAuth, setWebAuth] = useState(null);
    const [webShowPassword, setWebShowPassword] = useState(false);
    const [webError, setWebError] = useState('');
    const [webNotice, setWebNotice] = useState('');
    const probeRequest = useRef(0);
    const inlineTransport = useInlineTransport(bridge, onBusy);
    const [primary] = host.routes;
    const nonWebRoutes = host.routes.filter((route) => route.kind !== 'web');
    const hasWebRoutes =
      host.routes.some((route) => route.kind === 'web') ||
      Boolean(host.advertised?.length);
    const advertisedKey = JSON.stringify(host.advertised || []);

    useEffect(() => {
      if (!hasWebRoutes || !bridge?.probeHostRoutes) return;
      const id = ++probeRequest.current;
      if (!viewCache.get(probedCacheKey)) setProbing(true);
      bridge
        .probeHostRoutes(host.host_id)
        .then((items) => {
          if (id === probeRequest.current) {
            viewCache.set(probedCacheKey, items);
            setProbed(items);
            setProbing(false);
          }
        })
        .catch(() => {
          if (id === probeRequest.current) {
            setProbing(false);
          }
        });
      return () => {
        probeRequest.current++;
      };
    }, [hasWebRoutes, bridge, host.host_id, advertisedKey, probedCacheKey]);

    const fallbackWebRoutes = host.routes
      .filter((route) => route.kind === 'web')
      .map((route) => {
        const adv = host.advertised?.find(
          (item) => item.origin === route.origin,
        );
        return {
          ...route,
          mode: adv?.kind,
          interface_kind: adv?.interface_kind,
          can_exchange: true,
          reachable: true,
        };
      });
    const probedWeb = probed
      ? probed.map((item) => ({
          kind: 'web',
          mode: item.kind,
          origin: item.origin,
          interface_kind: item.interface_kind,
          reachable: item.reachable,
          can_exchange: item.can_exchange,
        }))
      : fallbackWebRoutes;
    const reachableRoutes = [
      ...nonWebRoutes,
      ...probedWeb.filter((route) => route.reachable),
    ];
    const unreachableRoutes = probed
      ? probedWeb.filter((route) => !route.reachable)
      : [];
    const name =
      host.name || primary?.origin || primary?.address || primary?.distro || '';
    const controlsDisabled = busy || webBusy || removing;

    async function connectWebRoute(
      link,
      password,
      requested = link,
      mode = 'exact',
    ) {
      if (controlsDisabled) return;
      inlineTransport.clear();
      setWebBusy(true);
      onBusy(true);
      setWebError('');
      setWebNotice('');
      if (password === undefined) {
        setWebAuth(null);
        setWebShowPassword(false);
      }
      try {
        const result = await bridge.connectRemote(
          link,
          password,
          requested,
          host.host_id,
          mode,
        );
        if (result.needs_password || result.needs_pairing) {
          setWebAuth({ ...result, requested, mode });
        } else {
          setWebAuth(null);
          if (mode === 'pair') {
            setWebNotice('备用入口已配对');
            window.dispatchEvent(new Event('wingmate:connection-records'));
          }
        }
      } catch (reason) {
        setWebError(String(reason));
      } finally {
        setWebBusy(false);
        onBusy(false);
      }
    }

    function clearWebFeedback() {
      setWebAuth(null);
      setWebError('');
      setWebNotice('');
      setWebShowPassword(false);
    }

    function renderRouteItem(route) {
      const endpoint = route.origin || route.address || route.distro;
      const isTransport = route.kind === 'ssh' || route.kind === 'wsl';
      const needsPair = route.kind === 'web' && route.can_exchange === false;
      const canCheckUpdate =
        (route.kind === 'ssh' && Boolean(bridge.checkSshUpdate)) ||
        (route.kind === 'wsl' && Boolean(bridge.checkWslUpdate));
      const nicLabel =
        route.mode === 'lan' ||
        (route.kind === 'web' && !route.origin?.startsWith('https:'))
          ? lanKindLabels[route.interface_kind] || ''
          : '';
      return (
        <div
          key={route.origin || route.profile_id || route.distro}
          className="wm-host-route-row"
        >
          <div className="wm-route-meta">
            <Tag tone="neutral">
              {nicLabel
                ? `${routeName(route)} · ${nicLabel}`
                : routeName(route)}
            </Tag>
            {needsPair && <Tag tone="warning">需配对</Tag>}
            <code className="wm-code wm-route-endpoint">{endpoint}</code>
          </div>
          <div className="wm-actions">
            {canCheckUpdate && (
              <Button
                size="sm"
                variant="outline"
                disabled={controlsDisabled}
                onClick={() => {
                  clearWebFeedback();
                  inlineTransport.checkRouteUpdate(route);
                }}
              >
                检查更新
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={controlsDisabled}
              onClick={() => {
                if (isTransport) {
                  clearWebFeedback();
                  inlineTransport.connectRoute(route);
                } else {
                  void connectWebRoute(
                    route.origin,
                    undefined,
                    route.origin,
                    needsPair ? 'pair' : 'exact',
                  );
                }
              }}
            >
              {needsPair ? '配对' : '连接'}
            </Button>
          </div>
        </div>
      );
    }

    const showSnapshotCard = Boolean(hostSnapshot && !inlineTransport.busy);

    return (
      <div data-row-key={host.host_id} className="wm-host-card">
        <div className="wm-host-head">
          <div className="wm-host-title-group">
            <span className="wm-sub-title">{name}</span>
            {isCurrentHost && <Tag tone="success">当前</Tag>}
            <span className="wm-host-id" title={`主机 ID：${host.host_id}`}>
              {host.host_id.slice(0, 8)}
            </span>
          </div>
          <RemoveRecord
            name={name}
            disabled={controlsDisabled}
            onClick={() => remove(host.host_id)}
          />
        </div>

        {reachableRoutes.length > 0 ? (
          <div className="wm-host-routes">
            {reachableRoutes.map(renderRouteItem)}
          </div>
        ) : (
          !probing && <span className="wm-muted">当前没有可达入口</span>
        )}
        {probing && <span className="wm-muted">正在检测可用入口…</span>}

        {unreachableRoutes.length > 0 && (
          <DisclosureSection
            variant="inline"
            title={`暂不可达（${unreachableRoutes.length}）`}
            open={unreachableOpen}
            onToggle={() => setUnreachableOpen((prev) => !prev)}
          >
            <div className="wm-host-routes wm-host-routes-dimmed">
              {unreachableRoutes.map(renderRouteItem)}
            </div>
          </DisclosureSection>
        )}

        {webBusy && (
          <div className="wm-host-feedback">
            <StatusIndicator state="ongoing">正在连接…</StatusIndicator>
          </div>
        )}

        {webAuth && (
          <div className="wm-host-feedback wm-stack">
            <WebAuthPrompt
              auth={webAuth}
              showPassword={webShowPassword}
              onTogglePassword={() => setWebShowPassword(!webShowPassword)}
              busy={controlsDisabled}
              onInvalidPairing={setWebError}
              onSubmitPairing={(target) =>
                void connectWebRoute(
                  target,
                  undefined,
                  webAuth.origin,
                  webAuth.mode === 'pair' ? 'pair' : 'exact',
                )
              }
              onSubmitPassword={(value) =>
                void connectWebRoute(
                  webAuth.origin,
                  value,
                  webAuth.origin,
                  webAuth.mode === 'pair' ? 'pair' : 'exact',
                )
              }
              onCancel={clearWebFeedback}
            />
          </div>
        )}

        {webError && (
          <div className="wm-host-feedback">
            <StatusIndicator state="error" error>
              {webError}
            </StatusIndicator>
          </div>
        )}

        {webNotice && (
          <div className="wm-host-feedback">
            <StatusIndicator>{webNotice}</StatusIndicator>
          </div>
        )}

        {inlineTransport.renderInline({
          busy: controlsDisabled,
          isCurrentHost,
        })}

        {showSnapshotCard && (
          <div className="wm-host-feedback">
            <TransportSnapshotCard
              snapshot={hostSnapshot}
              entering={transport.entering}
              actionError={transport.actionError}
              onEnter={transport.enterReady}
              onDismiss={transport.dismissSnapshot}
            />
          </div>
        )}
      </div>
    );
  }

  function SavedHosts({
    bridge,
    busy,
    onBusy,
    currentHostId,
    transport,
    hosts,
    error,
    removing,
    remove,
  }) {
    function routeName(route) {
      const label = { lan: '局域网', quick: '临时隧道', named: '具名隧道' }[
        route.mode
      ];
      return (
        label ||
        (route.kind === 'web'
          ? route.origin.startsWith('https:')
            ? '公网'
            : '局域网'
          : route.kind.toUpperCase())
      );
    }

    if (!hosts.length && !error) return null;

    return (
      <section aria-label="我的主机" className="wm-card">
        <div className="wm-card-head">
          <div className="wm-card-title-group">
            <h2 className="wm-section-title">我的主机</h2>
            <Tag tone="neutral">{hosts.length}</Tag>
          </div>
        </div>
        {error && (
          <StatusIndicator state="error" error>
            {error}
          </StatusIndicator>
        )}
        <AnimatedRows
          rowKeys={hosts.map((host) => host.host_id)}
          className="wm-host-list"
        >
          {hosts.map((host) => (
            <SavedHostCard
              key={host.host_id}
              bridge={bridge}
              host={host}
              busy={busy}
              onBusy={onBusy}
              removing={removing}
              isCurrentHost={Boolean(
                currentHostId && host.host_id === currentHostId,
              )}
              routeName={routeName}
              remove={remove}
              hostSnapshot={
                snapshotMatchesHost(transport.snapshot, host)
                  ? transport.snapshot
                  : null
              }
              transport={transport}
            />
          ))}
        </AnimatedRows>
      </section>
    );
  }

  function ConnectMethods({ bridge, currentHostId, onViewSwitch }) {
    const id = useId();
    const [method, setMethod] = useState(
      () => viewCache.get(cacheKeys.method) ?? 'web',
    );
    const [hosts, setHosts] = useState(
      () => viewCache.get(cacheKeys.savedHosts) ?? [],
    );
    const [hostsError, setHostsError] = useState('');
    const [removing, setRemoving] = useState(false);
    const [localBusy, setLocalBusy] = useState(false);
    const request = useRef(0);
    const hostsHydrated = useRef(
      viewCache.get(cacheKeys.savedHosts) !== undefined,
    );
    const transport = useTransportSnapshot(bridge);
    const snapshotRunning = Boolean(
      transport.snapshot &&
        transport.snapshot.stage !== 'ready' &&
        !transport.snapshot.error,
    );
    const busy = localBusy || snapshotRunning;

    useEffect(() => {
      function refresh() {
        const seq = ++request.current;
        bridge
          .connectionHistory()
          .then((items) => {
            if (seq === request.current) {
              viewCache.set(cacheKeys.savedHosts, items);
              setHosts(items);
              if (!hostsHydrated.current) {
                hostsHydrated.current = true;
                onViewSwitch?.();
              }
            }
          })
          .catch((reason) => {
            if (seq === request.current) {
              setHostsError(String(reason));
              if (!hostsHydrated.current) {
                hostsHydrated.current = true;
                onViewSwitch?.();
              }
            }
          });
      }
      refresh();
      window.addEventListener('focus', refresh);
      window.addEventListener('wingmate:connection-records', refresh);
      return () => {
        request.current++;
        window.removeEventListener('focus', refresh);
        window.removeEventListener('wingmate:connection-records', refresh);
      };
    }, [bridge]);

    async function removeHost(key) {
      setRemoving(true);
      const seq = ++request.current;
      try {
        const items = await bridge.forgetHost(key);
        viewCache.delete(`connections.probedRoutes.${key}`);
        if (seq === request.current) {
          viewCache.set(cacheKeys.savedHosts, items);
          setHosts(items);
        }
        setHostsError('');
      } catch (reason) {
        setHostsError(String(reason));
      } finally {
        setRemoving(false);
      }
    }

    function changeMethod(next) {
      viewCache.set(cacheKeys.method, next);
      setMethod(next);
      onViewSwitch?.();
    }

    const tabs = [
      { value: 'web', label: '网页' },
      { value: 'ssh', label: 'SSH' },
      ...(bridge.listWsl ? [{ value: 'wsl', label: 'WSL' }] : []),
    ].map((item) => ({
      ...item,
      id: id + '-' + item.value,
      panelId: id + '-' + item.value + '-panel',
      disabled: busy && item.value !== method,
    }));

    const snapshotClaimedByHost = Boolean(
      transport.snapshot &&
        hosts.some((host) => snapshotMatchesHost(transport.snapshot, host)),
    );
    const showGlobalSnapshot = Boolean(
      transport.snapshot && !snapshotClaimedByHost && !localBusy,
    );

    return (
      <div className="wm-stack-lg">
        {showGlobalSnapshot && (
          <section aria-label="远端任务状态" className="wm-card">
            <TransportSnapshotCard
              snapshot={transport.snapshot}
              entering={transport.entering}
              actionError={transport.actionError}
              onEnter={transport.enterReady}
              onDismiss={transport.dismissSnapshot}
            />
          </section>
        )}
        <SavedHosts
          bridge={bridge}
          busy={busy}
          onBusy={setLocalBusy}
          currentHostId={currentHostId}
          transport={transport}
          hosts={hosts}
          error={hostsError}
          removing={removing}
          remove={removeHost}
        />
        <section aria-label="连接方式" className="wm-card">
          <div className="wm-subtabs-bar">
            <SegmentedTabs
              items={tabs}
              value={method}
              onChange={(value) => {
                if (!busy) changeMethod(value);
              }}
              label="连接方式"
              size="sm"
            />
          </div>
          {tabs.map(({ value, id: tabId, panelId }) => (
            <div
              key={value}
              id={panelId}
              role="tabpanel"
              aria-labelledby={tabId}
              hidden={method !== value}
            >
              {method === value &&
                (value === 'web' ? (
                  <ConnectHost
                    bridge={bridge}
                    busy={busy}
                    onBusy={setLocalBusy}
                  />
                ) : value === 'ssh' ? (
                  <SshConnections
                    bridge={bridge}
                    onBusy={setLocalBusy}
                    busy={busy}
                  />
                ) : (
                  <WslConnections
                    bridge={bridge}
                    onBusy={setLocalBusy}
                    busy={busy}
                  />
                ))}
            </div>
          ))}
        </section>
      </div>
    );
  }

  function LinkBrowserCard({ deviceLink, linkingDevice, linkBrowser }) {
    const [open, setOpen] = useState(false);
    return (
      <section aria-label="关联到已有设备" className="wm-card">
        <DisclosureSection
          title="关联到已有设备"
          summary="将不同地址上的浏览器会话合并为同一设备"
          open={open}
          onToggle={() => setOpen((prev) => !prev)}
        >
          <p className="wm-muted">
            在已配对的另一个入口生成关联码，再在这里输入。关联码五分钟内有效
          </p>
          <div className="wm-actions">
            <Button
              size="sm"
              variant="outline"
              disabled={linkingDevice}
              onClick={() => linkBrowser()}
            >
              生成关联码
            </Button>
            {deviceLink && (
              <CopyButton value={deviceLink}>复制关联码</CopyButton>
            )}
          </div>
          <form
            className="wm-inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              const input = event.currentTarget.elements.namedItem('code');
              linkBrowser(input.value.trim());
            }}
          >
            <div className="wm-input-grow">
              <Input
                name="code"
                aria-label="关联码"
                placeholder="输入关联码"
                autoComplete="off"
                required
                className="wm-input-full"
              />
            </div>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={linkingDevice}
            >
              关联
            </Button>
          </form>
        </DisclosureSection>
      </section>
    );
  }

  function LoadingSkeleton() {
    return (
      <div className="wm-stack-lg" role="status" aria-label="正在读取分享状态">
        <div className="wm-skeleton-card">
          <div className="wm-skeleton-bar wm-skeleton-title" />
          <div className="wm-skeleton-bar wm-skeleton-line" />
          <div className="wm-skeleton-bar wm-skeleton-short" />
        </div>
        <div className="wm-skeleton-card">
          <div className="wm-skeleton-bar wm-skeleton-title" />
          <div className="wm-skeleton-bar wm-skeleton-line" />
        </div>
      </div>
    );
  }

  return function ConnectionDetails({ bridge, onViewSwitch }) {
    const baseId = useId();
    const [tab, setTab] = useState(
      () => viewCache.get(cacheKeys.tab) ?? 'share',
    );
    const [status, setStatus] = useState(
      () => viewCache.get(cacheKeys.status) ?? null,
    );
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [statusError, setStatusError] = useState('');
    const [lanPair, setLanPair] = useState(null);
    const [publicPair, setPublicPair] = useState(null);
    const [mode, setModeState] = useState(() => viewCache.get(cacheKeys.mode));
    const [expanded, setExpanded] = useState(0);
    const [confirmation, setConfirmation] = useState(null);
    const [deviceLink, setDeviceLink] = useState('');
    const [linkingDevice, setLinkingDevice] = useState(false);
    const updating = useRef(false);
    const sequence = useRef(0);
    const statusHydrated = useRef(Boolean(status));
    const lanCardVisible = useRef(false);
    const publicCardVisible = useRef(false);
    const report = (reason) => {
      const problem = normalizeError(reason);
      setError(problem.message);
      getWindowErrorCenter().reportFailure(
        '后台分享操作失败',
        reason,
        'Wingmate 后台服务',
      );
    };
    const confirm = (label, description, command) =>
      setConfirmation({ label, description, command });

    function selectTab(next) {
      viewCache.set(cacheKeys.tab, next);
      setError('');
      setTab(next);
      onViewSwitch?.();
    }

    function setMode(next) {
      viewCache.set(cacheKeys.mode, next);
      setModeState(next);
    }

    async function linkBrowser(code) {
      setError('');
      setLinkingDevice(true);
      try {
        const reply = await bridge.share({ action: 'link_device', code });
        setDeviceLink(reply.code ?? '');
        await run();
      } catch (reason) {
        report(reason);
      } finally {
        setLinkingDevice(false);
      }
    }

    async function run(
      command = { action: 'status' },
      { silent = false } = {},
    ) {
      if (updating.current) return;
      const id = ++sequence.current;
      const mutation = command.action !== 'status';
      if (mutation) {
        updating.current = true;
        if (!silent) {
          setPending(true);
          setError('');
          if (command.action === 'pair') setLanPair(null);
          if (command.action === 'tunnel_pair') setPublicPair(null);
        }
      }
      try {
        const reply = await bridge.share(command);
        if (id !== sequence.current) return;
        viewCache.set(cacheKeys.status, reply);
        setStatus(reply);
        setStatusError('');
        if (!statusHydrated.current) {
          statusHydrated.current = true;
          onViewSwitch?.();
        }
        const pair = (pairId, entries, code) => ({
          id: pairId,
          entries,
          code: code || '',
          expires: reply.pairing_expires_at,
        });
        setLanPair((current) => {
          if (command.action === 'pair' && reply.pairings?.length) {
            return pair(
              reply.lan_pairing_id,
              reply.pairings.map((entry) => {
                const url = new URL(entry.url);
                const info = describeLanEndpoint(url.host, reply.lan_endpoints);
                return {
                  ...entry,
                  address: url.host,
                  kind: info.kind,
                  name: info.name,
                  label: [url.host, info.kind, info.name]
                    .filter(Boolean)
                    .join(' · '),
                  tooltip: [url.host, info.full].filter(Boolean).join(' · '),
                };
              }),
              reply.pairing_code,
            );
          }
          if (!reply.address) return null;
          if (
            current &&
            lanCardVisible.current &&
            !document.hidden &&
            current.expires * 1000 - Date.now() <= 2000 &&
            !reply.lan_pairing_id
          ) {
            return current;
          }
          return currentPairing(current, reply.lan_pairing_id);
        });
        setPublicPair((current) => {
          if (command.action === 'tunnel_pair' && reply.pairings?.length) {
            return {
              ...pair(reply.tunnel_pairing_id, reply.pairings),
              address: reply.tunnel.url,
              named: reply.tunnel.mode === 'named',
            };
          }
          if (
            current?.address !== reply.tunnel?.url ||
            (current?.named &&
              current.expires !== reply.tunnel_invite_expires_at)
          ) {
            return null;
          }
          if (
            current &&
            !current.named &&
            publicCardVisible.current &&
            !document.hidden &&
            current.expires * 1000 - Date.now() <= 2000 &&
            !reply.tunnel_pairing_id
          ) {
            return current;
          }
          return currentPairing(current, reply.tunnel_pairing_id);
        });
        return reply;
      } catch (reason) {
        if (id === sequence.current) {
          if (mutation) {
            if (silent && command.action === 'pair') setLanPair(null);
            if (silent && command.action === 'tunnel_pair') setPublicPair(null);
            report(reason);
          } else {
            setStatusError(String(reason));
            setLanPair(null);
            setPublicPair(null);
            if (!statusHydrated.current) {
              statusHydrated.current = true;
              onViewSwitch?.();
            }
          }
        }
      } finally {
        if (mutation) {
          updating.current = false;
          if (!silent) setPending(false);
        }
      }
    }

    useEffect(() => {
      let disposed = false;
      if (
        bridge.connectionHistory &&
        viewCache.get(cacheKeys.savedHosts) === undefined
      ) {
        bridge
          .connectionHistory()
          .then((items) => {
            if (!disposed) viewCache.set(cacheKeys.savedHosts, items);
          })
          .catch(() => {});
      }
      return () => {
        disposed = true;
      };
    }, [bridge]);

    useEffect(() => {
      let disposed = false;
      let timer;
      async function poll() {
        const reply = await run();
        if (!disposed)
          timer = setTimeout(poll, reply?.tunnel?.progress ? 350 : 1500);
      }
      if (tab !== 'connect') poll();
      return () => {
        disposed = true;
        clearTimeout(timer);
      };
    }, [bridge, tab]);

    useEffect(() => {
      function openTunnel() {
        if (!requestTunnelSettings) return;
        requestTunnelSettings = false;
        selectTab('share');
        setMode('named');
        setExpanded((value) => value + 1);
      }
      openTunnel();
      window.addEventListener('wingmate:show-named-tunnel', openTunnel);
      return () =>
        window.removeEventListener('wingmate:show-named-tunnel', openTunnel);
    }, []);

    const tabs = Object.entries(tabLabels)
      .filter(
        ([value]) =>
          value !== 'connect' ||
          bridge.connectRemote ||
          status?.devices.some(
            (device) =>
              device.device_id === status.current_device_id &&
              device.kind === 'browser',
          ),
      )
      .map(([value, label]) => ({
        value,
        label,
        id: `${baseId}-${value}`,
        panelId: `${baseId}-${value}-panel`,
      }));
    const activeTab = tabs.some((item) => item.value === tab)
      ? tab
      : tabs[0].value;
    const showLoadingSkeleton = useDelayedPending(
      activeTab !== 'connect' && !status && !statusError,
    );

    const isBrowserDevice = Boolean(
      status?.devices.some(
        (device) =>
          device.device_id === status.current_device_id &&
          device.kind === 'browser',
      ),
    );

    return (
      <div className="wm-stack-lg">
        {status?.host_id && (
          <section aria-label="当前主机标识" className="wm-card wm-host-banner">
            <div className="wm-host-title-group">
              <span className="wm-section-title">
                {status.host_name || '当前主机'}
              </span>
              <span className="wm-host-id" title={`主机 ID：${status.host_id}`}>
                {status.host_id.slice(0, 8)}
              </span>
            </div>
          </section>
        )}

        <div className="wm-tabs-bar">
          <SegmentedTabs
            items={tabs}
            value={activeTab}
            onChange={selectTab}
            label="后台服务功能"
            size="sm"
          />
        </div>

        {tabs.map(({ value, id, panelId }) => (
          <div
            key={value}
            id={panelId}
            role="tabpanel"
            aria-labelledby={id}
            hidden={activeTab !== value}
          >
            {activeTab === value && value === 'share' && status && (
              <ShareHost
                {...{
                  status,
                  lanPair,
                  publicPair,
                  onLanPairExpire: () => setLanPair(null),
                  onPublicPairExpire: () => setPublicPair(null),
                  lanCardVisibleRef: lanCardVisible,
                  publicCardVisibleRef: publicCardVisible,
                  mode,
                  setMode,
                  expanded,
                  bridge,
                  pending,
                  run,
                  confirm,
                }}
              />
            )}
            {activeTab === value &&
              value === 'connect' &&
              (bridge.connectRemote ? (
                <ConnectMethods
                  bridge={bridge}
                  currentHostId={status?.host_id}
                  onViewSwitch={onViewSwitch}
                />
              ) : (
                <section aria-label="我的主机" className="wm-card">
                  <SettingRow
                    label="我的主机"
                    compact
                    control={
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          window.location.assign('/_wingmate/hosts')
                        }
                      >
                        打开我的主机
                      </Button>
                    }
                  >
                    <span className="wm-muted">
                      在独立页面查看并切换已配对的主机入口
                    </span>
                  </SettingRow>
                </section>
              ))}
            {activeTab === value && value === 'devices' && status && (
              <div className="wm-stack-lg">
                <section aria-label="已配对设备" className="wm-card">
                  <SettingRow
                    label={
                      <>
                        <span>已配对设备</span>
                        <Tag tone="neutral">{status.devices.length}</Tag>
                      </>
                    }
                    compact
                    control={
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending}
                        onClick={() => run()}
                      >
                        刷新
                      </Button>
                    }
                  />
                  {status.devices.length === 0 ? (
                    <span className="wm-muted">暂无已配对设备</span>
                  ) : (
                    <AnimatedRows
                      rowKeys={status.devices.map((device) => device.device_id)}
                      className="wm-animated-list"
                    >
                      {status.devices.map((device) => {
                        const canRevokeLocal =
                          Boolean(bridge.connectRemote) ||
                          status.access === 'local';
                        const isCurrent =
                          device.device_id === status.current_device_id;
                        const hasLocal = device.access.includes('local');
                        const hasRemote = device.access.some(
                          (entry) => entry !== 'local',
                        );
                        const localOnlyBlocked =
                          !canRevokeLocal && hasLocal && !hasRemote;
                        const partialRevoke =
                          !canRevokeLocal && hasLocal && hasRemote;
                        const kindLabel =
                          {
                            desktop: 'Wingmate 桌面',
                            android: 'Wingmate Android',
                            browser: '浏览器',
                          }[device.kind] ?? device.kind;

                        return (
                          <div
                            key={device.device_id}
                            data-row-key={device.device_id}
                            className="wm-animated-item wm-animated-item-padded"
                          >
                            <SettingRow
                              compact
                              wrap
                              label={
                                <>
                                  <span>{kindLabel}</span>
                                  {isCurrent && <Tag tone="info">当前设备</Tag>}
                                </>
                              }
                              control={
                                <div className="wm-actions">
                                  <CopyButton value={device.device_id}>
                                    复制设备 ID
                                  </CopyButton>
                                  {!isCurrent && (
                                    <>
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        className="wm-danger-outline"
                                        disabled={pending || localOnlyBlocked}
                                        title={
                                          localOnlyBlocked
                                            ? '本机设备请在主机上撤销'
                                            : undefined
                                        }
                                        onClick={() =>
                                          confirm(
                                            '撤销设备',
                                            partialRevoke
                                              ? '该设备的远程连接会断开，再次远程访问时需重新配对；本机授权将保留。'
                                              : '该设备的连接会断开，再次访问时需重新配对。',
                                            {
                                              action: 'revoke',
                                              device_id: device.device_id,
                                            },
                                          )
                                        }
                                      >
                                        撤销
                                      </Button>
                                      {localOnlyBlocked && (
                                        <span className="wm-muted">
                                          仅限本机撤销
                                        </span>
                                      )}
                                    </>
                                  )}
                                </div>
                              }
                            >
                              <span
                                className="wm-muted wm-tabular"
                                title={device.device_id}
                              >
                                {device.device_id.slice(0, 8)}
                                {' · '}
                                {device.access
                                  .map(
                                    (entry) =>
                                      ({
                                        local: '本机',
                                        lan: '局域网',
                                        public: '公网',
                                      })[entry],
                                  )
                                  .join('、')}{' '}
                                ·{' '}
                                {new Date(
                                  device.paired_at * 1000,
                                ).toLocaleString()}
                              </span>
                            </SettingRow>
                          </div>
                        );
                      })}
                    </AnimatedRows>
                  )}
                </section>
                {isBrowserDevice && (
                  <LinkBrowserCard
                    deviceLink={deviceLink}
                    linkingDevice={linkingDevice}
                    linkBrowser={linkBrowser}
                  />
                )}
              </div>
            )}
          </div>
        ))}

        {showLoadingSkeleton && <LoadingSkeleton />}
        {activeTab !== 'connect' && statusError && (
          <StatusIndicator state="error" error>
            {statusError}
          </StatusIndicator>
        )}
        {error && (
          <StatusIndicator state="error" error>
            {error}
          </StatusIndicator>
        )}

        <Modal
          open={Boolean(confirmation)}
          tone="warning"
          onClose={() => setConfirmation(null)}
          title={confirmation ? `${confirmation.label}？` : ''}
          description={confirmation?.description}
          closeLabel="关闭确认"
          footer={
            <div className="wm-actions">
              <Button
                variant="outline"
                data-modal-autofocus
                onClick={() => setConfirmation(null)}
              >
                取消
              </Button>
              <Button
                variant="primary"
                className="wm-danger-primary"
                onClick={() => {
                  if (confirmation) run(confirmation.command);
                  setConfirmation(null);
                }}
              >
                {confirmation?.label}
              </Button>
            </div>
          }
        />
      </div>
    );
  };
}
