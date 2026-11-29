import { detailSection, registerPreinstalledItems } from './preinstalled.tsx';
import {
  createConnectionDetails,
  revealTunnelSettings,
} from './connections.jsx';

// DSH loads browser plugins as lazy factories and supplies the shared React runtime.
window.__ModuleLoader__.load({
  id: 'dsh-wingmate-web',
  factory(require) {
    const react = require('react');
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
    const {
      createElement: h,
      useEffect,
      useLayoutEffect,
      useRef,
      useState,
      useSyncExternalStore,
    } = react;
    const {
      Button,
      IconCopyOutlineRegular,
      IconFolderOpenOutlineRegular,
      IconGlobeOutlineRegular,
      IconChevronLeftOutlineRegular,
      Menu,
      MenuItemButton,
      Modal,
      Switch,
      Tag,
    } = primitives;
    const bridgeEvent = 'wingmate:backend-bridge';
    const getBridge = () => window.__WINGMATE_BACKEND__;
    const desktopTransport = window.__WINGMATE_TRANSPORT__;
    const transportName = {
      local: '本机浏览器',
      lan: '局域网',
      public: '公网',
      ssh: 'SSH',
      wsl: 'WSL',
    };
    let remoteHost = null;
    const getRemoteHost = () => remoteHost;
    const recovery = '/_wingmate/recovery';
    const webSharing = {
      async share(command) {
        const response = await fetch('/_wingmate/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(command),
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error(await response.text());
        return response.json();
      },
    };
    const detailStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 12,
      lineHeight: '18px',
    };
    const alertStyle = {
      ...detailStyle,
      color: 'var(--dsw-alias-state-error-primary)',
    };
    const valueStyle = {
      display: 'block',
      ...detailStyle,
      overflowWrap: 'anywhere',
    };
    const actionsStyle = {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
    };
    const rowStyle = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 24,
      padding: '16px 0',
    };

    function subscribe(update) {
      window.addEventListener(bridgeEvent, update);
      return () => window.removeEventListener(bridgeEvent, update);
    }

    function SettingRow({ label, children, control, last, compact, wrap }) {
      return h(
        'div',
        {
          style: {
            ...rowStyle,
            ...(wrap && { flexWrap: 'wrap', gap: '8px 16px' }),
            padding: compact ? 0 : rowStyle.padding,
            borderBottom: last
              ? undefined
              : '0.5px solid var(--dsw-alias-border-l2)',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'grid',
              gap: 4,
              minWidth: 0,
              flex: wrap ? '1 1 140px' : 1,
            },
          },
          h('div', { style: { fontSize: 14, lineHeight: '20px' } }, label),
          children,
        ),
        h('div', { style: { flexShrink: 0, maxWidth: '100%' } }, control),
      );
    }

    function RegistrationRow({
      label,
      description,
      configure,
      pending: backendPending,
      updateMessage,
    }) {
      const [status, setStatus] = useState(null);
      const [pending, setPending] = useState(false);
      const [error, setError] = useState('');

      useEffect(() => {
        let active = true;
        configure()
          .then((value) => {
            if (active) setStatus(value);
          })
          .catch((failure) => {
            if (active) setError(String(failure));
          });
        return () => {
          active = false;
        };
      }, [configure]);

      async function change(enabled) {
        setPending(true);
        setError('');
        try {
          setStatus(await configure(enabled));
        } catch (failure) {
          setError(String(failure));
          try {
            setStatus(await configure());
          } catch {
            setStatus(null);
          }
        } finally {
          setPending(false);
        }
      }

      const disabled = backendPending || pending || !status;
      return h(
        SettingRow,
        {
          label,
          control: h(Switch, {
            label,
            checked: status?.enabled ?? false,
            disabled,
            onChange: change,
          }),
        },
        h('div', { style: detailStyle }, description),
        status?.needsUpdate &&
          h(
            'div',
            { style: { ...actionsStyle, ...detailStyle } },
            updateMessage,
            h(
              Button,
              {
                size: 'sm',
                variant: 'outline',
                disabled,
                onClick: () => change(true),
              },
              '重新注册',
            ),
          ),
        status?.registered &&
          !status.enabled &&
          h('div', { style: detailStyle }, '此启动项当前未启用。'),
        error && h('div', { role: 'alert', style: alertStyle }, error),
      );
    }

    const ConnectionDetails = createConnectionDetails(
      react,
      primitives,
      SettingRow,
      {
        actionsStyle,
        alertStyle,
        detailStyle,
        valueStyle,
      },
    );

    function ShareSettings({ openSettings }) {
      const bridge = useSyncExternalStore(subscribe, getBridge);
      const host = useSyncExternalStore(subscribe, getRemoteHost);
      const [leaving, setLeaving] = useState(false);
      const [error, setError] = useState('');
      const sharing = bridge?.share
        ? bridge
        : host?.share_management
          ? webSharing
          : null;
      const transport =
        transportName[desktopTransport?.transport ?? host?.transport];
      const address = desktopTransport?.address ?? location.origin;
      const returnLocal = window.__WINGMATE_RETURN_LOCAL__;
      async function leave() {
        setLeaving(true);
        setError('');
        try {
          await returnLocal();
        } catch (failure) {
          setError(String(failure));
          setLeaving(false);
        }
      }
      return h(
        'div',
        { style: { ...detailSection, gap: 20, maxWidth: 680 } },
        !bridge &&
          transport &&
          h(
            'section',
            { 'aria-label': '当前主机', style: detailSection },
            h(
              SettingRow,
              {
                label: host?.name || transport,
                compact: true,
                last: true,
                wrap: true,
                control:
                  returnLocal &&
                  h(
                    Button,
                    {
                      size: 'sm',
                      variant: 'outline',
                      onClick: leave,
                      disabled: leaving,
                    },
                    '返回本机',
                  ),
              },
              h('span', { style: valueStyle }, `${transport} · ${address}`),
            ),
            error && h('span', { role: 'alert', style: alertStyle }, error),
          ),
        sharing && h(ConnectionDetails, { bridge: sharing }),
        (bridge || host) &&
          openSettings &&
          h(
            'section',
            { style: detailSection, 'aria-label': '后台服务设置' },
            h(
              SettingRow,
              {
                label: '运行与启动',
                compact: true,
                last: true,
                control: h(
                  Button,
                  { size: 'sm', variant: 'outline', onClick: openSettings },
                  '打开设置',
                ),
              },
              h(
                'div',
                { style: detailStyle },
                bridge
                  ? '查看运行状态，管理后台启停和本机命令。'
                  : '查看运行状态，管理后台启停。',
              ),
            ),
          ),
      );
    }

    function RemoteFooter({ wide, desktop, openDetails }) {
      const host = useSyncExternalStore(subscribe, getRemoteHost);
      const [menuOpen, setMenuOpen] = useState(false);
      const [leaving, setLeaving] = useState(false);
      const [error, setError] = useState('');
      if (!desktopTransport && !['lan', 'public'].includes(host?.transport))
        return null;

      const returnLocal = window.__WINGMATE_RETURN_LOCAL__;
      const canLeave = returnLocal || (!desktop && host?.share_management);
      const action = returnLocal ? '返回本机' : '退出此主机';
      const title = desktopTransport
        ? `${transportName[desktopTransport.transport]} · ${desktopTransport.address}`
        : `远程 · ${host.name || location.host}`;
      async function leave() {
        setLeaving(true);
        setError('');
        try {
          if (returnLocal) {
            await returnLocal();
          } else {
            const response = await fetch('/_wingmate/logout', {
              method: 'POST',
              signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) throw new Error(await response.text());
            location.replace('/?pair=1');
          }
        } catch (failure) {
          setError(String(failure));
          setLeaving(false);
        }
      }

      const hostButton = h(
        Button,
        {
          size: 'sm',
          title,
          'aria-label': title,
          'aria-haspopup': wide ? undefined : 'menu',
          'aria-expanded': wide ? undefined : menuOpen,
          onClick: wide ? openDetails : () => setMenuOpen(!menuOpen),
          style: { minWidth: 0, maxWidth: '100%' },
        },
        wide
          ? h(
              'span',
              {
                style: {
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              title,
            )
          : h(IconGlobeOutlineRegular, { size: 16 }),
      );

      return h(
        'div',
        {
          style: { marginInlineStart: wide ? 'auto' : undefined, minWidth: 0 },
        },
        wide
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  color: detailStyle.color,
                },
              },
              hostButton,
              canLeave &&
                h(
                  Button,
                  {
                    size: 'sm',
                    title: action,
                    'aria-label': action,
                    disabled: leaving,
                    onClick: leave,
                    style: { flexShrink: 0 },
                  },
                  h(IconChevronLeftOutlineRegular, { size: 16 }),
                ),
            )
          : h(Menu, {
              open: menuOpen,
              autoFocus: true,
              portal: true,
              side: 'right',
              anchor: hostButton,
              items: [
                { id: 'details', label: 'Wingmate 后台服务' },
                ...(canLeave
                  ? [{ id: 'leave', label: action, disabled: leaving }]
                  : []),
              ],
              onClose: () => setMenuOpen(false),
              onSelect: (target) => {
                setMenuOpen(false);
                if (target === 'leave') void leave();
                else openDetails();
              },
            }),
        h(Modal, {
          open: Boolean(error),
          title: '无法退出主机',
          description: error,
          closeLabel: '关闭',
          onClose: () => setError(''),
        }),
      );
    }

    function HostUpdateRow() {
      const [status, setStatus] = useState(null);
      const [sending, setSending] = useState(false);
      const [disconnected, setDisconnected] = useState(false);
      const [error, setError] = useState('');
      const active = [
        'checking',
        'downloading',
        'verifying',
        'installing',
        'restarting',
      ].includes(status?.phase);
      const mib = (bytes) => (bytes / (1024 * 1024)).toFixed(1);

      useEffect(() => {
        let disposed = false;
        let timer;
        async function refresh() {
          let delay = 2400;
          try {
            const response = await fetch('/_wingmate/update', {
              cache: 'no-store',
              signal: AbortSignal.timeout(4000),
            });
            if (disposed) return;
            if (response.status === 404) {
              setStatus({ phase: 'unsupported' });
            } else if (response.ok) {
              const next = await response.json();
              if (disposed) return;
              setStatus(next);
              setDisconnected(false);
              if (next.phase === 'downloading') delay = 400;
              else if (next.phase === 'checking') delay = 750;
            } else {
              setDisconnected(true);
            }
          } catch {
            if (!disposed) setDisconnected(true);
          }
          if (!disposed) timer = setTimeout(refresh, delay);
        }
        refresh();
        return () => {
          disposed = true;
          clearTimeout(timer);
        };
      }, []);

      async function run(action, tag) {
        setSending(true);
        setError('');
        try {
          const response = await fetch('/_wingmate/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, tag }),
            signal: AbortSignal.timeout(8000),
          });
          if (!response.ok) throw new Error(await response.text());
          setStatus(
            (current) =>
              current && {
                ...current,
                ...(action === 'check'
                  ? { phase: 'checking' }
                  : {
                      phase: 'downloading',
                      completed: 0,
                      total: current.offer?.size ?? 0,
                      bytes_per_second: 0,
                    }),
              },
          );
        } catch (failure) {
          setError(failure.message || '主机更新未启动，请重试。');
        } finally {
          setSending(false);
        }
      }

      const phase = status?.phase;
      const offer = phase === 'available' ? status.offer : null;
      const download = phase === 'downloading' && status.total > 0;
      const percent = download
        ? Math.floor((100 * status.completed) / status.total)
        : 0;
      const message = {
        checking: '正在检查更新…',
        current: '当前已是最新正式版。',
        verifying: '正在校验更新包…',
        installing: '正在替换主机发行文件…',
        restarting: '正在重启后台，连接恢复后可继续使用。',
        updated: '主机已更新。',
        failed: status?.message,
        unsupported: '此主机的版本尚不支持远程更新。',
      }[phase];
      const disabled = active || sending || disconnected || !status?.enabled;

      return h(
        SettingRow,
        {
          label: 'Wingmate 版本',
          wrap: true,
          control: h(
            'div',
            { style: actionsStyle },
            status?.enabled &&
              h(
                Button,
                {
                  size: 'sm',
                  variant: 'outline',
                  disabled,
                  onClick: () => run('check'),
                },
                '检查更新',
              ),
            offer &&
              !offer.unavailable &&
              h(
                Button,
                {
                  size: 'sm',
                  variant: 'primary',
                  disabled,
                  onClick: () => run('install', offer.tag),
                },
                '更新并重启后台',
              ),
          ),
        },
        h(
          'span',
          { style: detailStyle },
          status?.version ? `v${status.version}` : '—',
        ),
        offer &&
          h(
            'span',
            { style: detailStyle },
            `发现 ${offer.tag}${offer.size ? ` · ${mib(offer.size)} MiB` : ''} · `,
            h(
              'a',
              { href: offer.notes_url, target: '_blank', rel: 'noreferrer' },
              '发行说明',
            ),
            offer.unavailable
              ? `。 ${offer.unavailable}。`
              : '。安装时会中断正在运行的 DSH 任务。',
          ),
        download &&
          h(
            'div',
            { style: detailStyle },
            h('progress', {
              max: 100,
              value: percent,
              'aria-label': '更新下载进度',
              style: { width: '100%' },
            }),
            `${mib(status.completed)} / ${mib(status.total)} MiB · ${percent}% · ${mib(status.bytes_per_second)} MiB/s`,
          ),
        !status?.enabled &&
          status?.version &&
          h(
            'span',
            { style: detailStyle },
            '请通过发行入口启动管理服务后检查更新。',
          ),
        message && h('span', { role: 'status', style: detailStyle }, message),
        disconnected &&
          h(
            'span',
            { role: 'status', style: detailStyle },
            '暂时无法连接主机，正在重连。',
          ),
        error && h('span', { role: 'alert', style: alertStyle }, error),
      );
    }

    function BackendSettings() {
      const bridge = useSyncExternalStore(subscribe, getBridge);
      const remote = useSyncExternalStore(subscribe, getRemoteHost);
      const canManage = Boolean(bridge || remote?.phase === 'running');
      const canRestart = canManage && (!bridge || bridge.restartDsh);
      const [action, setAction] = useState(null);
      const [pending, setPending] = useState(false);
      const [error, setError] = useState('');
      const [copyStatus, setCopyStatus] = useState('');
      const connectionText = useRef(null);
      const dshOrigin =
        bridge?.dshOrigin ?? (!desktopTransport && remote?.dsh_origin);
      const connectionAddress =
        !desktopTransport && (bridge || remote) && window.location.origin;
      const updating = action?.kind === 'update';
      const stopping = action?.kind === 'stop';
      const canConfirm = updating
        ? bridge?.update
        : stopping
          ? canManage
          : canRestart;
      const updates = [
        bridge?.serviceUpdate && 'Wingmate 管理服务',
        bridge?.runtimeUpdate && 'DSH 运行包',
      ]
        .filter(Boolean)
        .join('和');

      async function openDshHome() {
        setError('');
        try {
          await bridge.openDshHome();
        } catch (failure) {
          setError(String(failure));
        }
      }

      async function copyConnectionAddress() {
        if (navigator.clipboard) {
          try {
            await navigator.clipboard.writeText(connectionAddress);
            setCopyStatus('已复制');
            return;
          } catch {
            /* Fall back to selecting the address. */
          }
        }
        const selection = window.getSelection();
        if (!selection || !connectionText.current) return;
        const range = document.createRange();
        range.selectNodeContents(connectionText.current);
        selection.removeAllRanges();
        selection.addRange(range);
        try {
          if (document.execCommand('copy')) {
            selection.removeAllRanges();
            setCopyStatus('已复制');
            return;
          }
        } catch {
          /* Keep the selected address available for manual copying. */
        }
        setCopyStatus('请手动复制已选中的地址');
      }

      function choose(kind) {
        setAction({ kind, instance: remote?.instance });
      }

      async function confirm() {
        setPending(true);
        setError('');
        try {
          if (bridge) {
            if (updating) await bridge.update();
            else if (stopping) await bridge.manage('stop');
            else await bridge.restartDsh();
          } else {
            const response = await fetch('/_wingmate/manage', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: action.kind,
                expected_instance: action.instance,
              }),
            });
            if (!response.ok) throw new Error(await response.text());
            location.replace(recovery);
          }
        } catch (failure) {
          setError(String(failure));
          setAction(null);
          setPending(false);
        }
      }

      return h(
        'section',
        { 'aria-label': '后台服务' },
        h(
          SettingRow,
          {
            label: '运行状态',
            control: canManage && h(Tag, { tone: 'success' }, '运行中'),
          },
          h(
            'div',
            { role: 'status', style: detailStyle },
            bridge
              ? 'DSH ' + (bridge.dshVersion ?? bridge.version)
              : remote?.phase === 'unavailable'
                ? '连接已失效，请从主机获取新的配对链接。'
                : remote
                  ? '当前主机'
                  : '正在连接 Wingmate 桌面…',
          ),
          updates &&
            h(
              'div',
              { role: 'status', style: { ...actionsStyle, ...detailStyle } },
              h(Tag, { tone: 'warning' }, '待更新'),
              h('span', null, updates),
            ),
        ),
        h(HostUpdateRow),
        dshOrigin &&
          h(
            SettingRow,
            { label: 'DSH 本机地址' },
            h('code', { style: valueStyle }, dshOrigin),
          ),
        (desktopTransport || connectionAddress) &&
          h(
            SettingRow,
            {
              label: desktopTransport
                ? 'Wingmate 连接目标'
                : 'Wingmate 连接地址',
              control:
                connectionAddress &&
                h(
                  Button,
                  {
                    size: 'sm',
                    variant: 'outline',
                    icon: h(IconCopyOutlineRegular),
                    onClick: copyConnectionAddress,
                  },
                  '复制地址',
                ),
            },
            h(
              'code',
              { ref: connectionText, style: valueStyle },
              desktopTransport
                ? `${transportName[desktopTransport.transport]} · ${desktopTransport.address}`
                : connectionAddress,
            ),
            copyStatus &&
              h('span', { role: 'status', style: detailStyle }, copyStatus),
          ),
        bridge &&
          h(
            'div',
            null,
            bridge.openDshHome &&
              h(
                SettingRow,
                {
                  label: 'DSH 数据目录',
                  control: h(
                    Button,
                    {
                      size: 'sm',
                      variant: 'outline',
                      icon: h(IconFolderOpenOutlineRegular),
                      disabled: pending,
                      onClick: openDshHome,
                    },
                    '打开文件夹',
                  ),
                },
                h('code', { style: valueStyle }, bridge.dshHome),
              ),
            bridge.loginStartup &&
              h(RegistrationRow, {
                label: '登录系统后启动后台',
                description: '登录后在后台运行，不打开工作台。',
                configure: bridge.loginStartup,
                pending,
                updateMessage: '启动项指向的程序路径已变化。',
              }),
            bridge.dshCommand &&
              h(RegistrationRow, {
                label: '启用终端命令',
                description:
                  '在新开的终端中使用 wingmate 管理后台，或用 dsh 访问当前后台的运行时和数据目录。',
                configure: bridge.dshCommand,
                pending,
                updateMessage: '命令注册需要更新。',
              }),
          ),
        h(
          SettingRow,
          {
            label: '后台管理',
            last: true,
            control: h(
              'div',
              { style: actionsStyle },
              h(
                Button,
                {
                  size: 'sm',
                  variant: 'ghost',
                  disabled: !canManage || pending,
                  onClick: () => choose('stop'),
                },
                '停止 DSH',
              ),
              h(
                Button,
                {
                  size: 'sm',
                  variant: 'outline',
                  disabled: !canRestart || pending,
                  onClick: () => choose('restart'),
                },
                '重启 DSH',
              ),
              bridge?.update &&
                h(
                  Button,
                  {
                    size: 'sm',
                    variant: 'outline',
                    disabled: pending,
                    onClick: () => choose('update'),
                  },
                  '重启并更新',
                ),
            ),
          },
          h(
            'div',
            { style: detailStyle },
            '关闭窗口后，后台和正在运行的任务会继续。',
          ),
          error && h('div', { role: 'alert', style: alertStyle }, error),
        ),
        h(Modal, {
          open: action !== null,
          onClose: () => {
            if (!pending) setAction(null);
          },
          title: updating
            ? '重启并更新？'
            : stopping
              ? '停止 DSH？'
              : '重启 DSH？',
          description: updating
            ? `将更新${updates}。这会中断正在运行的任务。${bridge.serviceUpdate ? '已连接的客户端会短暂断开。' : ''}`
            : '这会中断正在运行的任务。',
          closeLabel: '关闭确认',
          footer: h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            h(
              Button,
              {
                'data-modal-autofocus': true,
                disabled: pending,
                onClick: () => setAction(null),
              },
              '取消',
            ),
            h(
              Button,
              {
                variant: 'primary',
                disabled: pending || !canConfirm,
                onClick: confirm,
              },
              '确认',
            ),
          ),
        }),
      );
    }

    function watchGateway(register) {
      let disposed = false;
      let timer;
      let unregister;
      let runningInstance;
      async function refresh() {
        try {
          if (getBridge()) return;
          const response = await fetch('/_wingmate/status', {
            signal: AbortSignal.timeout(5000),
          });
          if (disposed || (!remoteHost && [401, 404].includes(response.status)))
            return;
          if (response.status === 401 && remoteHost?.phase !== 'unavailable') {
            remoteHost = { ...remoteHost, phase: 'unavailable' };
            window.dispatchEvent(new Event(bridgeEvent));
          }
          if (response.ok) {
            if (
              !response.headers
                .get('Content-Type')
                ?.startsWith('application/json')
            )
              return;
            const status = await response.json();
            if (disposed || status.product !== 'wingmate') return;
            const replaced =
              status.phase === 'running' &&
              runningInstance &&
              runningInstance !== status.instance;
            if (status.phase === 'stopped' || replaced) {
              location.replace(recovery);
              return;
            }
            if (status.phase === 'running') runningInstance = status.instance;
            if (
              remoteHost?.phase !== status.phase ||
              remoteHost?.instance !== status.instance ||
              remoteHost?.transport !== status.transport ||
              remoteHost?.name !== status.name ||
              remoteHost?.share_management !== status.share_management
            ) {
              remoteHost = status;
              window.dispatchEvent(new Event(bridgeEvent));
            }
            if (register && !unregister) unregister = register();
          }
        } catch {
          /* Preserve the workbench during temporary connection loss. */
        }
        if (!disposed) timer = setTimeout(refresh, 2000);
      }
      refresh();
      return () => {
        disposed = true;
        clearTimeout(timer);
        unregister?.();
      };
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const desktop =
          typeof window.__TAURI_INTERNALS__?.invoke === 'function';
        ctx.inject(['remote', 'remote.pluginInventory'], (itemContext) => {
          registerPreinstalledItems(
            itemContext,
            react,
            { Button, Tag },
            ShareSettings,
          );
        });
        const registerSettings = () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'wingmate-backend',
                order: 90,
                label: '后台服务',
              },
              BackendSettings,
            ),
          );
        ctx.inject(['pluginNavigation'], (scope) => {
          const openDetails = () => {
            scope.pluginNavigation.openList();
            const entry = scope.slots
              .entries('main')
              .find((item) => item.options.key === 'plugins');
            entry?.store
              ?.create()
              .actions.setView({ kind: 'item', id: 'dsh-wingmate-web' });
          };
          scope.slots.inject('sidebar.footer.action', () =>
            scope.slots.register(
              {
                name: 'sidebar.footer.action',
                id: 'wingmate-remote-host',
                order: 90,
              },
              ({ wide }) => h(RemoteFooter, { wide, desktop, openDetails }),
            ),
          );
          scope.slots.inject('sidebar.panellist.actions', () =>
            scope.slots.register(
              {
                name: 'sidebar.panellist.actions',
                id: 'wingmate-backend-shortcut',
                order: 110,
              },
              ({ onDismiss }) =>
                h(
                  MenuItemButton,
                  {
                    icon: h(IconGlobeOutlineRegular, { size: 16 }),
                    onSelect: () => {
                      onDismiss();
                      openDetails();
                    },
                  },
                  'Wingmate 后台服务',
                ),
            ),
          );
          if (desktop) {
            scope.effect(() => {
              const open = () => {
                if (!getBridge()) return;
                revealTunnelSettings();
                openDetails();
              };
              window.addEventListener('wingmate:tunnel-settings', open);
              return () =>
                window.removeEventListener('wingmate:tunnel-settings', open);
            }, 'Wingmate tunnel settings navigation');
          }
        });
        if (desktop) {
          ctx.effect(() => {
            let unregister;
            const registerTitlebar = () => {
              const titlebar = window.__WINGMATE_TITLEBAR__;
              if (!titlebar || unregister) return;
              titlebar.prepare();
              unregister = ctx.slots.inject('shell.overlay', () =>
                ctx.slots.register(
                  {
                    name: 'shell.overlay',
                    id: 'wingmate-window-titlebar',
                  },
                  function WindowTitlebar() {
                    useLayoutEffect(titlebar.mount, []);
                    return null;
                  },
                ),
              );
            };
            window.addEventListener('wingmate:titlebar', registerTitlebar);
            registerTitlebar();
            return () => {
              window.removeEventListener('wingmate:titlebar', registerTitlebar);
              unregister?.();
            };
          }, 'Wingmate window titlebar');
          registerSettings();
        }
        ctx.effect(
          () => watchGateway(desktop ? undefined : registerSettings),
          'Wingmate gateway status',
        );
      },
    };
  },
});
