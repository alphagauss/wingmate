import {
  errorOptions,
  getWindowErrorCenter,
  normalizeError,
  parseResponseError,
} from '../../packages/errors/core.js';
import errorsCss from '../../packages/errors/errors.css';
import { createErrorComponents } from '../../packages/errors/react.js';
import { installMotionVisibility } from '../../packages/motion/core.js';
import motionCss from '../../packages/motion/motion.css';
import { registerPreinstalledItems } from './preinstalled.tsx';
import {
  createConnectionDetails,
  revealTunnelSettings,
} from './connections.jsx';
import { createUiParts } from './ui-parts.jsx';
import { createViewCache } from './view-cache.ts';
import styles from './style.css';
import { installBrowserLogin } from './oauth.js';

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
      IconChevronLeftOutlineRegular,
      IconFolderOpenOutlineRegular,
      IconGlobeOutlineRegular,
      Menu,
      MenuItemButton,
      Modal,
      StateDot,
      Switch,
      Tag,
    } = primitives;
    const ui = createUiParts(react, primitives);
    const { CopyButton, LayoutFlow, ProgressBar, SettingRow, StatusIndicator } =
      ui;
    const errorCenter = getWindowErrorCenter();
    const { ErrorHistoryButton, ErrorHost, ErrorNotice } =
      createErrorComponents(react, errorCenter);
    const errorMessage = (failure) => normalizeError(failure).message;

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
        if (!response.ok)
          throw await parseResponseError(response, '分享操作失败');
        return response.json();
      },
    };

    function subscribe(update) {
      window.addEventListener(bridgeEvent, update);
      return () => window.removeEventListener(bridgeEvent, update);
    }

    function registerDirectoryFlows(slots, component, options) {
      const disposers = [
        'conversation.hero.workspace.directoryFlow',
        'sidebar.workspaces.directoryFlow',
        'workspace.picker.directoryFlow',
      ].map((name) =>
        slots.inject(name, () =>
          slots.register({ name, ...options }, component),
        ),
      );
      return () => {
        for (const dispose of disposers) dispose();
      };
    }

    function BrowseDirectoryFlow({
      renderFactorySlot,
      open,
      busy,
      onPicked,
      onCancel,
      onError,
    }) {
      return renderFactorySlot(
        'directory.browser.web',
        { open, busy, onPicked, onCancel, onError },
        { fallback: null },
      );
    }

    function DirectoryFlowOutlet({
      renderFactorySlot,
      open,
      busy,
      onPicked,
      onCancel,
      onError,
    }) {
      return renderFactorySlot(
        'directory.browser',
        { open, busy, onPicked, onCancel, onError },
        { fallback: null },
      );
    }

    function NativeDirectoryFlow(props) {
      const { open, pick } = props;
      const armed = useRef(false);
      const outcome = useRef(props);
      outcome.current = props;
      const alive = useRef(true);

      useEffect(() => {
        alive.current = true;
        return () => {
          alive.current = false;
        };
      }, []);

      useEffect(() => {
        if (!open) {
          armed.current = false;
          return;
        }
        if (armed.current) return;
        armed.current = true;
        pick().then(
          (path) => {
            if (!alive.current) return;
            if (path === null || path === undefined) outcome.current.onCancel();
            else outcome.current.onPicked(path);
          },
          (reason) => {
            if (!alive.current) return;
            outcome.current.onError(
              reason instanceof Error ? reason.message : String(reason),
            );
          },
        );
      }, [open, pick]);

      return null;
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
      const [error, setError] = useState(null);
      const errorSeq = useRef(0);

      useEffect(() => {
        let active = true;
        configure()
          .then((value) => {
            if (active) setStatus(value);
          })
          .catch((failure) => {
            if (active) {
              errorSeq.current += 1;
              setError({
                id: `registration:${label}:read:${errorSeq.current}`,
                title: errorMessage(failure),
                options: errorOptions(failure, label),
                mode: 'inline',
              });
            }
          });
        return () => {
          active = false;
        };
      }, [configure, label]);

      async function change(enabled) {
        setPending(true);
        setError(null);
        try {
          setStatus(await configure(enabled));
        } catch (failure) {
          errorSeq.current += 1;
          setError({
            id: `registration:${label}:change:${errorSeq.current}`,
            title: errorMessage(failure),
            options: errorOptions(failure, label),
            mode: 'both',
          });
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
          divider: true,
          control: h(Switch, {
            label,
            checked: status?.enabled ?? false,
            disabled,
            onChange: change,
          }),
        },
        h('span', { className: 'wm-muted' }, description),
        status?.needsUpdate &&
          h(
            'div',
            { className: 'wm-actions' },
            h('span', { className: 'wm-detail' }, updateMessage),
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
          !status.needsUpdate &&
          h('span', { className: 'wm-muted' }, '此项当前未启用'),
        h(ErrorNotice, {
          active: Boolean(error),
          identity: error?.id,
          title: error?.title ?? '',
          options: error?.options,
          mode: error?.mode ?? 'inline',
          hasDetails: Boolean(error),
          dismissible: true,
        }),
      );
    }

    function RemoteFooter({ wide, desktop, openDetails }) {
      const host = useSyncExternalStore(subscribe, getRemoteHost);
      const [menuOpen, setMenuOpen] = useState(false);
      const [leaving, setLeaving] = useState(false);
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
        try {
          if (returnLocal) {
            await returnLocal();
          } else {
            const response = await fetch('/_wingmate/logout', {
              method: 'POST',
              signal: AbortSignal.timeout(5000),
            });
            if (!response.ok)
              throw await parseResponseError(response, '无法退出主机');
            location.replace('/?pair=1');
          }
        } catch (failure) {
          errorCenter.reportFailure(
            '无法退出主机',
            failure,
            'Wingmate 后台服务',
          );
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
          ? h('span', { className: 'wm-remote-label' }, title)
          : h(IconGlobeOutlineRegular, { size: 16 }),
      );

      return h(
        'div',
        {
          className: wide
            ? 'wm-remote-footer wm-remote-footer-wide'
            : 'wm-remote-footer',
        },
        wide
          ? h(
              react.Fragment,
              null,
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
      );
    }

    function HostUpdateRow() {
      const [status, setStatus] = useState(null);
      const [sending, setSending] = useState(false);
      const [cancelling, setCancelling] = useState(false);
      const [disconnected, setDisconnected] = useState(false);
      const [error, setError] = useState(null);
      const errorSeq = useRef(0);
      const phase = status?.phase;
      const cancellable = phase === 'downloading' || phase === 'checking';
      const active = [
        'checking',
        'downloading',
        'verifying',
        'installing',
        'restarting',
      ].includes(phase);
      const mib = (bytes) => (bytes / (1024 * 1024)).toFixed(1);

      useEffect(() => {
        if (!cancellable) setCancelling(false);
      }, [cancellable]);

      useEffect(() => {
        if (sending) return;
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
              if (
                next.phase === 'downloading' ||
                next.phase === 'verifying' ||
                next.phase === 'installing' ||
                next.phase === 'restarting'
              )
                delay = 400;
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
      }, [sending]);

      async function run(action, tag) {
        setSending(true);
        setError(null);
        if (action === 'cancel') setCancelling(true);
        try {
          const response = await fetch('/_wingmate/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(tag ? { action, tag } : { action }),
            signal: AbortSignal.timeout(8000),
          });
          if (!response.ok)
            throw await parseResponseError(
              response,
              action === 'cancel'
                ? '无法暂停更新，请重试'
                : '主机更新未启动，请重试',
            );
          if (action !== 'cancel') {
            setStatus(
              (current) =>
                current && {
                  ...current,
                  ...(action === 'check'
                    ? { phase: 'checking' }
                    : current.offer?.cached
                      ? { phase: 'verifying', tag: current.offer.tag }
                      : {
                          phase: 'downloading',
                          tag: current.offer?.tag,
                          asset: current.offer?.asset,
                          completed: current.offer?.downloaded ?? 0,
                          total: current.offer?.size ?? 0,
                          bytes_per_second: 0,
                        }),
                },
            );
          }
        } catch (failure) {
          if (action === 'cancel') setCancelling(false);
          const fallback =
            action === 'cancel'
              ? '无法暂停更新，请重试'
              : '主机更新未启动，请重试';
          errorSeq.current += 1;
          setError({
            id: `host-update:${action}:${errorSeq.current}`,
            title: errorMessage(failure) || fallback,
            options: errorOptions(failure, '主机更新'),
          });
        } finally {
          setSending(false);
        }
      }

      const latestTag = status?.latest_tag;
      const offer = phase === 'available' ? status.offer : null;
      const download = phase === 'downloading' && status.total > 0;
      const percent = download
        ? Math.floor((100 * status.completed) / status.total)
        : 0;
      const extracting =
        phase === 'restarting' &&
        typeof status.extract_percent === 'number' &&
        Number.isFinite(status.extract_percent);
      const extractPercent = extracting
        ? Math.max(0, Math.min(100, Math.round(status.extract_percent)))
        : 0;
      const message = {
        checking: '正在检查更新…',
        current: latestTag
          ? `GitHub 最新正式版 ${latestTag}`
          : '未发现可更新的正式版',
        verifying: status?.tag
          ? `正在校验 ${status.tag} 更新包…`
          : '正在校验更新包…',
        installing: status?.tag
          ? `正在替换 ${status.tag} 发行文件…`
          : '正在替换主机发行文件…',
        restarting: extracting ? null : '正在重启后台，连接恢复后可继续使用',
        updated: '主机已更新',
        failed: status?.message,
        unsupported: '此主机的版本尚不支持远程更新',
      }[phase];
      const disabled = active || sending || disconnected || !status?.enabled;

      return h(
        SettingRow,
        {
          label: 'Wingmate 版本',
          divider: true,
          wrap: true,
          control: h(
            'div',
            { className: 'wm-actions' },
            status?.enabled &&
              (cancellable
                ? h(
                    Button,
                    {
                      size: 'sm',
                      variant: 'outline',
                      disabled: sending || cancelling || disconnected,
                      onClick: () => run('cancel'),
                    },
                    phase === 'downloading'
                      ? cancelling
                        ? '正在暂停…'
                        : '暂停下载'
                      : cancelling
                        ? '正在取消…'
                        : '取消',
                  )
                : h(
                    Button,
                    {
                      size: 'sm',
                      variant: 'outline',
                      disabled,
                      onClick: () => run('check'),
                    },
                    '检查更新',
                  )),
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
                offer.downloaded > 0 && !offer.cached
                  ? '继续下载并更新'
                  : '更新并重启后台',
              ),
          ),
        },
        h(
          'span',
          { className: 'wm-detail wm-tabular' },
          status?.version ? `v${status.version}` : '—',
        ),
        offer &&
          h(
            'span',
            { className: 'wm-muted wm-tabular' },
            offer.cached
              ? `发现 ${[offer.tag, offer.asset].filter(Boolean).join(' · ')}${offer.size ? ` · ${mib(offer.size)} MiB` : ''} · 已下载 · `
              : offer.downloaded > 0 && offer.size
                ? `发现 ${[offer.tag, offer.asset].filter(Boolean).join(' · ')} · 已下载 ${mib(offer.downloaded)} / ${mib(offer.size)} MiB · `
                : `发现 ${[offer.tag, offer.asset].filter(Boolean).join(' · ')}${offer.size ? ` · ${mib(offer.size)} MiB` : ''} · `,
            h(
              'a',
              {
                className: 'wm-link',
                href: offer.notes_url,
                target: '_blank',
                rel: 'noreferrer',
              },
              '发行说明',
            ),
            offer.unavailable
              ? ` · ${offer.unavailable}`
              : ' · 安装时会中断正在运行的 DSH 任务',
          ),
        download &&
          h(
            'div',
            { className: 'wm-progress' },
            h(
              'span',
              { className: 'wm-muted wm-tabular' },
              `正在下载 ${[status.asset, status.tag].filter(Boolean).join(' · ')}`,
            ),
            h(ProgressBar, {
              label: '更新下载进度',
              max: 100,
              value: percent,
            }),
            h(
              'span',
              { className: 'wm-muted wm-tabular' },
              `${mib(status.completed)} / ${mib(status.total)} MiB · ${percent}% · ${mib(status.bytes_per_second)} MiB/s`,
            ),
          ),
        extracting &&
          h(
            'div',
            { className: 'wm-progress' },
            h(
              'span',
              { className: 'wm-muted wm-tabular' },
              status.tag
                ? `正在解压 ${status.tag} 运行文件`
                : '正在解压运行文件',
            ),
            h(ProgressBar, {
              label: '运行文件解压进度',
              max: 100,
              value: extractPercent,
            }),
            h(
              'span',
              { className: 'wm-muted wm-tabular' },
              `${extractPercent}%`,
            ),
          ),
        !status?.enabled &&
          status?.version &&
          h(
            'span',
            { className: 'wm-muted' },
            '请通过发行入口启动管理服务后检查更新',
          ),
        message &&
          h(
            StatusIndicator,
            {
              state:
                phase === 'failed'
                  ? 'error'
                  : active
                    ? 'ongoing'
                    : phase === 'updated' || phase === 'current'
                      ? 'done'
                      : undefined,
              error: phase === 'failed',
            },
            message,
          ),
        disconnected &&
          h(
            StatusIndicator,
            { state: 'warning' },
            '暂时无法连接主机，正在重连',
          ),
        h(ErrorNotice, {
          active: Boolean(error),
          identity: error?.id,
          title: error?.title ?? '',
          options: error?.options,
          mode: 'both',
          hasDetails: Boolean(error),
          dismissible: true,
        }),
      );
    }

    function BackendSettings() {
      const bridge = useSyncExternalStore(subscribe, getBridge);
      const remote = useSyncExternalStore(subscribe, getRemoteHost);
      const canManage = Boolean(bridge || remote?.phase === 'running');
      const canRestart = canManage && (!bridge || bridge.restartDsh);
      const [action, setAction] = useState(null);
      const [pending, setPending] = useState(false);
      const [error, setError] = useState(null);
      const errorSeq = useRef(0);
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
        setError(null);
        try {
          await bridge.openDshHome();
        } catch (failure) {
          errorSeq.current += 1;
          setError({
            id: `backend:open-home:${errorSeq.current}`,
            title: errorMessage(failure),
            options: errorOptions(failure, '后台服务'),
          });
        }
      }

      function choose(kind) {
        setAction({ kind, instance: remote?.instance });
      }

      async function confirm() {
        setPending(true);
        setError(null);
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
            if (!response.ok)
              throw await parseResponseError(response, '后台操作未完成');
            location.replace(recovery);
          }
        } catch (failure) {
          errorSeq.current += 1;
          setError({
            id: `backend:manage:${action?.kind || 'op'}:${errorSeq.current}`,
            title: errorMessage(failure),
            options: errorOptions(failure, '后台服务'),
          });
          setAction(null);
          setPending(false);
        }
      }

      return h(
        'section',
        { 'aria-label': '后台服务', className: 'wm-settings' },
        h(
          'div',
          { className: 'wm-card wm-card-tight' },
          h(
            SettingRow,
            {
              label: '运行状态',
              control: canManage
                ? h(Tag, { tone: 'success' }, '运行中')
                : h(StateDot, { state: 'ongoing' }),
            },
            h(
              'span',
              { role: 'status', className: 'wm-muted wm-tabular' },
              bridge
                ? 'DSH ' + bridge.dshVersion
                : remote?.phase === 'unavailable'
                  ? '连接已失效，请从主机获取新的配对链接'
                  : remote
                    ? '当前主机'
                    : '正在连接 Wingmate 桌面…',
            ),
            updates &&
              h(
                'div',
                { role: 'status', className: 'wm-actions' },
                h(Tag, { tone: 'warning' }, '待更新'),
                h('span', { className: 'wm-detail' }, updates),
              ),
          ),
          h(HostUpdateRow),
          dshOrigin &&
            h(
              SettingRow,
              { label: 'DSH 本机地址', divider: true },
              h('code', { className: 'wm-code' }, dshOrigin),
            ),
          (desktopTransport || connectionAddress) &&
            h(
              SettingRow,
              {
                label: desktopTransport
                  ? 'Wingmate 连接目标'
                  : 'Wingmate 连接地址',
                divider: true,
                wrap: true,
                control:
                  connectionAddress &&
                  h(CopyButton, { value: connectionAddress }, '复制地址'),
              },
              h(
                'code',
                { className: 'wm-code' },
                desktopTransport
                  ? `${transportName[desktopTransport.transport]} · ${desktopTransport.address}`
                  : connectionAddress,
              ),
            ),
          bridge?.openDshHome &&
            h(
              SettingRow,
              {
                label: 'DSH 数据目录',
                divider: true,
                wrap: true,
                control: h(
                  Button,
                  {
                    size: 'sm',
                    variant: 'outline',
                    icon: h(IconFolderOpenOutlineRegular, { size: 14 }),
                    disabled: pending,
                    onClick: openDshHome,
                  },
                  '打开文件夹',
                ),
              },
              h('code', { className: 'wm-code' }, bridge.dshHome),
            ),
          bridge?.loginStartup &&
            h(RegistrationRow, {
              label: '登录系统后启动后台',
              description: '登录后在后台运行，不打开工作台',
              configure: bridge.loginStartup,
              pending,
              updateMessage: '启动项指向的程序路径已变化',
            }),
          bridge?.browserProtocol &&
            h(RegistrationRow, {
              label: '允许浏览器唤起 Wingmate',
              description:
                '在远程网页中登录 DeepSeek 时，由本机 Wingmate 接收授权回调',
              configure: bridge.browserProtocol,
              updateMessage: '浏览器唤起未生效，请重新注册并检查系统默认应用',
              pending,
            }),
          bridge?.dshCommand &&
            h(RegistrationRow, {
              label: '启用终端命令',
              description:
                '在新开的终端中使用 wingmate 管理后台，或用 dsh 访问当前后台的运行时和数据目录',
              configure: bridge.dshCommand,
              pending,
              updateMessage: '命令注册需要更新',
            }),
          h(
            SettingRow,
            {
              label: '后台管理',
              divider: true,
              wrap: true,
              control: h(
                'div',
                { className: 'wm-actions' },
                h(
                  Button,
                  {
                    size: 'sm',
                    variant: 'outline',
                    className: 'wm-danger-outline',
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
                      variant: 'primary',
                      disabled: pending,
                      onClick: () => choose('update'),
                    },
                    '重启并更新',
                  ),
              ),
            },
            h(
              'span',
              { className: 'wm-muted' },
              '关闭窗口后，后台和正在运行的任务会继续',
            ),
            h(ErrorNotice, {
              active: Boolean(error),
              identity: error?.id,
              title: error?.title ?? '',
              options: error?.options,
              mode: 'both',
              hasDetails: Boolean(error),
              dismissible: true,
            }),
          ),
        ),
        h(Modal, {
          open: action !== null,
          tone: 'warning',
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
            { className: 'wm-actions' },
            h(
              Button,
              {
                variant: 'outline',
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
                className: stopping ? 'wm-danger-primary' : undefined,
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
        const viewCache = createViewCache();
        ctx.effect(() => () => viewCache.clear(), 'Wingmate view cache');

        ctx.effect(() => {
          const styleId = 'dsh-wingmate-web-style';
          let element = document.getElementById(styleId);
          if (!element) {
            element = document.createElement('style');
            element.id = styleId;
            document.head.appendChild(element);
          }
          element.textContent = `${motionCss}\n${errorsCss}\n${styles}`;
          const releaseVisibility = installMotionVisibility();
          return () => {
            releaseVisibility();
            element?.remove();
          };
        }, 'Wingmate web styles');

        const ConnectionDetails = createConnectionDetails(
          react,
          primitives,
          ui,
          viewCache,
        );

        function ShareSettings({ openSettings }) {
          const bridge = useSyncExternalStore(subscribe, getBridge);
          const host = useSyncExternalStore(subscribe, getRemoteHost);
          const [leaving, setLeaving] = useState(false);
          const [error, setError] = useState(null);
          const [layoutResetKey, setLayoutResetKey] = useState(0);
          const errorSeq = useRef(0);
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
            setError(null);
            try {
              await returnLocal();
            } catch (failure) {
              errorSeq.current += 1;
              setError({
                id: `share:return-local:${errorSeq.current}`,
                title: errorMessage(failure),
                options: errorOptions(failure, 'Wingmate 后台服务'),
              });
              setLeaving(false);
            }
          }

          return h(
            LayoutFlow,
            {
              className: 'wm-page',
              resetOnWidthChange: true,
              resetKey: layoutResetKey,
            },
            !bridge &&
              transport &&
              h(
                'section',
                { 'aria-label': '当前主机', className: 'wm-card' },
                h(
                  SettingRow,
                  {
                    label: h(
                      react.Fragment,
                      null,
                      h('span', null, host?.name || transport),
                      h(Tag, { tone: 'info' }, transport),
                    ),
                    compact: true,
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
                  h('code', { className: 'wm-code' }, address),
                ),
                h(ErrorNotice, {
                  active: Boolean(error),
                  identity: error?.id,
                  title: error?.title ?? '',
                  options: error?.options,
                  mode: 'both',
                  hasDetails: Boolean(error),
                  dismissible: true,
                }),
              ),
            sharing &&
              h(ConnectionDetails, {
                bridge: sharing,
                onViewSwitch: () => setLayoutResetKey((n) => n + 1),
              }),
            (bridge || host) &&
              openSettings &&
              h(
                'section',
                { className: 'wm-card', 'aria-label': '后台服务设置' },
                h(
                  SettingRow,
                  {
                    label: '运行与启动',
                    compact: true,
                    control: h(
                      Button,
                      { size: 'sm', variant: 'outline', onClick: openSettings },
                      '打开设置',
                    ),
                  },
                  h(
                    'span',
                    { className: 'wm-muted' },
                    bridge
                      ? '查看运行状态，管理后台启停和本机命令'
                      : '查看运行状态，管理后台启停',
                  ),
                ),
              ),
          );
        }

        const desktop =
          typeof window.__TAURI_INTERNALS__?.invoke === 'function';
        ctx.effect(
          () =>
            installBrowserLogin((message) =>
              errorCenter.reportFailure(
                '无法发起登录',
                new Error(message),
                'Wingmate',
              ),
            ),
          'Wingmate browser login',
        );
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'wingmate-error-host',
            },
            () =>
              h(ErrorHost, {
                center: errorCenter,
                topOffset: desktop ? '44px' : undefined,
              }),
          ),
        );
        if (!desktop) {
          ctx.slots.inject('sidebar.footer.action', () =>
            ctx.slots.register(
              {
                name: 'sidebar.footer.action',
                id: 'wingmate-error-history',
                order: 95,
              },
              ({ wide }) =>
                h(ErrorHistoryButton, {
                  center: errorCenter,
                  wide,
                  compact: !wide,
                }),
            ),
          );
        }
        ctx.inject(['remote', 'remote.pluginInventory'], (itemContext) => {
          registerPreinstalledItems(
            itemContext,
            react,
            { Button, StateDot, Tag },
            ShareSettings,
            viewCache,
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
        // A standalone DSH profile may already own the factory and all three slots.
        if (!window.__DSH_DIRECTORY_PICKER_BACKEND__) {
          ctx.effect(() => {
            const disposeFactory = ctx.slots.registerFactory(
              { name: 'directory.browser', scope: 'root' },
              BrowseDirectoryFlow,
            );
            const disposeSlots = registerDirectoryFlows(
              ctx.slots,
              DirectoryFlowOutlet,
            );
            return () => {
              disposeSlots();
              disposeFactory();
            };
          }, 'Wingmate browse directory picker');
        }
        if (desktop) {
          ctx.inject(['theme'], (scope) => {
            scope.effect(() => {
              const applyTheme = (next) => {
                if (next === 'light' || next === 'dark' || next === 'system') {
                  scope.theme.setTheme(next);
                }
              };
              let unbind;
              const bindTitlebar = () => {
                const titlebar = window.__WINGMATE_TITLEBAR__;
                if (!titlebar?.bindTheme || unbind) return;
                unbind = titlebar.bindTheme(applyTheme);
              };
              const onSetTheme = (event) => applyTheme(event.detail);
              window.addEventListener('wingmate:titlebar', bindTitlebar);
              window.addEventListener('wingmate:set-theme', onSetTheme);
              bindTitlebar();
              return () => {
                window.removeEventListener('wingmate:titlebar', bindTitlebar);
                window.removeEventListener('wingmate:set-theme', onSetTheme);
                unbind?.();
              };
            }, 'Wingmate theme toggle');
          });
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
          ctx.effect(() => {
            let unregister;
            const registerDirectoryPicker = () => {
              const bridge = getBridge();
              if (!bridge?.pickWorkspaceDirectory || unregister) return;
              const pick = () => {
                const translated = ctx.get('locale')?.bind('directory-browser')(
                  'browser.title',
                );
                const title =
                  translated && translated !== 'browser.title'
                    ? translated
                    : '选择工作区目录';
                return bridge.pickWorkspaceDirectory(title);
              };
              unregister = registerDirectoryFlows(
                ctx.slots,
                NativeDirectoryFlow,
                {
                  priority: -1,
                  inject: () => ({ pick }),
                },
              );
            };
            window.addEventListener(bridgeEvent, registerDirectoryPicker);
            registerDirectoryPicker();
            return () => {
              window.removeEventListener(bridgeEvent, registerDirectoryPicker);
              unregister?.();
            };
          }, 'Wingmate native directory picker');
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
