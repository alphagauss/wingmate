import {
  errorOptions,
  getWindowErrorCenter,
  parseResponseError,
} from '../../packages/errors/core.js';
import errorsCss from '../../packages/errors/errors.css';
import { createErrorComponents } from '../../packages/errors/react.js';
import { installMotionVisibility } from '../../packages/motion/core.js';
import motionCss from '../../packages/motion/motion.css';
import { createMotionComponents } from '../../packages/motion/react.js';
import type {
  ButtonHTMLAttributes,
  ComponentType,
  ReactNode,
  SVGProps,
} from 'react';
import { diagnosticsPath } from './diagnostics.ts';
import type { BackendStatus } from './diagnostics.ts';
import styles from './style.css';

type Agent = { id: string; label: string };
type Button = ComponentType<
  ButtonHTMLAttributes<HTMLButtonElement> & {
    size: 'sm';
    variant: 'outline' | 'ghost';
  }
>;
type Icon = ComponentType<
  SVGProps<SVGSVGElement> & { size: number; className?: string }
>;
type StateDot = ComponentType<{
  state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle';
}>;
type Tag = ComponentType<{
  tone?: 'info' | 'success' | 'warning' | 'danger' | 'neutral';
  children: ReactNode;
}>;
type MenuEntry =
  | { id: string; label: string; disabled?: boolean }
  | { id: string; type: 'separator' };
type Menu = ComponentType<{
  open: boolean;
  anchor: ReactNode;
  items: readonly MenuEntry[];
  selectedId: string;
  onSelect(id: string): void;
  onClose(): void;
  side: 'top' | 'right';
  portal: boolean;
  autoFocus: boolean;
}>;
type Observable = {
  getSnapshot(): boolean;
  subscribe(listener: () => void): () => void;
};
type ClientModule = { inject: string[]; apply(ctx: ClientContext): void };
type ClientContext = {
  remoteAccess: {
    source(kind: string, id: string, action: string): Observable;
  };
  effect(install: () => () => void, label: string): void;
  get(name: 'pluginNavigation'): { openList(): void } | undefined;
  slots: {
    inject(name: string, register: () => () => void): void;
    register<Props>(
      options: { name: string; id?: string },
      component: ComponentType<Props>,
    ): () => void;
    entries(name: string): readonly {
      options: { key?: string; id?: string };
      store?: {
        create(): {
          actions: { setView(view: { kind: 'item'; id: string }): void };
        };
      };
    }[];
  };
};

declare global {
  interface Window {
    __WINGMATE_AGENTS__?: Agent[];
    __WINGMATE_AGENT_ERROR__?: string;
    __ModuleLoader__: {
      load(entry: {
        id: string;
        factory(require: (name: string) => unknown): ClientModule;
      }): void;
    };
  }
}

type DiagnosticsSnapshot = {
  rows?: BackendStatus[];
  checking?: string;
  readFailed?: boolean;
  readError?: unknown;
};

function createDiagnosticsSource() {
  let snapshot: DiagnosticsSnapshot = {};
  let revision = 0;
  const listeners = new Set<() => void>();
  function publish(next: DiagnosticsSnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  async function request(id?: string) {
    if (snapshot.checking) return;
    const current = ++revision;
    if (id) publish({ rows: snapshot.rows, checking: id });
    try {
      const response = await fetch(
        diagnosticsPath,
        id
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id }),
            }
          : undefined,
      );
      if (!response.ok)
        throw await parseResponseError(response, '无法读取连接状态');
      const rows: BackendStatus[] = await response.json();
      if (!Array.isArray(rows)) throw new Error('Invalid backend diagnostics');
      if (current === revision) publish({ rows });
    } catch (failure) {
      if (current === revision)
        publish({ rows: snapshot.rows, readFailed: true, readError: failure });
    }
  }
  return {
    request,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const connectionLabels = {
  unchecked: '已找到适配器，尚未检查连接',
  connected: '最近一次连接成功',
  failed: '最近一次连接失败',
  disconnected: '连接已断开',
};

function statusPresentation(
  row: BackendStatus | undefined,
  checking: boolean,
  readFailed: boolean | undefined,
  showInitialLoading: boolean,
): {
  dot?: 'done' | 'warning' | 'ongoing' | 'error' | 'idle';
  tag?: { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' };
  text: string;
} {
  if (checking) {
    return {
      dot: 'ongoing',
      tag: { label: '检查中', tone: 'neutral' },
      text: '正在检查连接…',
    };
  }
  if (!row) {
    if (readFailed) {
      return {
        dot: 'error',
        tag: { label: '读取失败', tone: 'danger' },
        text: '连接状态未知',
      };
    }
    if (!showInitialLoading) {
      return { text: '' };
    }
    return {
      dot: 'ongoing',
      tag: { label: '读取中', tone: 'neutral' },
      text: '正在读取连接状态…',
    };
  }
  if (!row.adapterAvailable) {
    return {
      dot: 'warning',
      tag: { label: '适配器不可用', tone: 'warning' },
      text: '适配器不可用',
    };
  }
  if (row.connection === 'connected') {
    return {
      dot: 'done',
      tag: { label: '已连接', tone: 'success' },
      text: connectionLabels.connected,
    };
  }
  if (row.connection === 'failed') {
    return {
      dot: 'error',
      tag: { label: '连接失败', tone: 'danger' },
      text: connectionLabels.failed,
    };
  }
  if (row.connection === 'disconnected') {
    return {
      dot: 'warning',
      tag: { label: '已断开', tone: 'warning' },
      text: connectionLabels.disconnected,
    };
  }
  return {
    dot: 'idle',
    tag: { label: '未检查', tone: 'neutral' },
    text: connectionLabels.unchecked,
  };
}

const agentStatusEvent = 'wingmate:agent-status';
function subscribeToAgentError(listener: () => void) {
  window.addEventListener(agentStatusEvent, listener);
  return () => window.removeEventListener(agentStatusEvent, listener);
}

window.__ModuleLoader__.load({
  id: 'dsh-wingmate-backends',
  factory(require) {
    const react = require('react') as typeof import('react');
    const {
      createElement: h,
      useEffect,
      useState,
      useSyncExternalStore,
    } = react;
    const { ContentReveal, LayoutFlow, useDelayedPending } =
      createMotionComponents(react);
    const errorCenter = getWindowErrorCenter();
    const { ErrorNotice } = createErrorComponents(react, errorCenter);
    const {
      Button,
      Menu,
      StateDot,
      Tag,
      IconChevronDownOutlineRegular,
      IconCodeOutlineRegular,
    } = require('@deepseek-ai/dsh-client-ui-primitives') as {
      Button: Button;
      Menu: Menu;
      StateDot?: StateDot;
      Tag: Tag;
      IconChevronDownOutlineRegular: Icon;
      IconCodeOutlineRegular: Icon;
    };
    const agents = window.__WINGMATE_AGENTS__ ?? [];
    const unavailable = { getSnapshot: () => false, subscribe: () => () => {} };

    return {
      inject: ['slots', 'remoteAccess'],
      apply(ctx) {
        if (!agents.length) return;
        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {};
          const styleId = 'dsh-wingmate-backends-style';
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
        }, 'wingmate-backends: styles');

        const backend = new URL(location.href).searchParams.get(
          'wingmate-agent',
        );
        if (backend) {
          const access = ctx.remoteAccess;
          const source = access.source;
          ctx.effect(() => {
            access.source = function (kind, id, action) {
              if (
                kind === 'session' &&
                id.startsWith(backend + ':') &&
                (action.startsWith('messageFeedback/') ||
                  action === 'session/fork' ||
                  action === 'sessionStatus/mark')
              )
                return unavailable;
              return source.call(this, kind, id, action);
            };
            return () => {
              access.source = source;
            };
          }, 'wingmate-backends: session capabilities');
        }
        const diagnostics = createDiagnosticsSource();
        function useDiagnostics() {
          useEffect(() => {
            void diagnostics.request();
          }, []);
          return useSyncExternalStore(
            diagnostics.subscribe,
            diagnostics.getSnapshot,
          );
        }

        function openDiagnostics() {
          ctx.get('pluginNavigation')?.openList();
          const id = 'dsh-wingmate-backends';
          if (
            ctx.slots
              .entries('plugins.item')
              .some((entry) => entry.options.id === id)
          ) {
            ctx.slots
              .entries('main')
              .find((entry) => entry.options.key === 'plugins')
              ?.store?.create()
              .actions.setView({ kind: 'item', id });
          }
        }

        function AgentPicker({ wide }: { wide: boolean }) {
          const [open, setOpen] = useState(false);
          const { rows } = useDiagnostics();
          const error = useSyncExternalStore(
            subscribeToAgentError,
            () => window.__WINGMATE_AGENT_ERROR__ ?? '',
          );
          const missing = rows?.find((row) => !row.adapterAvailable);
          const current = agents.find((agent) => agent.id === backend) ?? {
            id: '',
            label: 'DSH',
          };
          const external = current.id !== '';
          const currentLabel = external
            ? `${current.label}（外部后端）`
            : current.label;
          useEffect(
            () =>
              subscribeToAgentError(() => {
                void diagnostics.request();
              }),
            [],
          );
          useEffect(() => {
            if (!error) return;
            errorCenter.reportErrorNotice(
              `backends:agent-error:${error}`,
              '外部执行后端异常',
              {
                source: '执行后端',
                description: error,
              },
            );
          }, [error]);
          const items: MenuEntry[] = [{ id: '', label: 'DSH' }];
          for (const agent of agents) {
            const disabled = rows?.some(
              (row) => row.id === agent.id && !row.adapterAvailable,
            );
            items.push({
              id: agent.id,
              label: disabled ? `${agent.label}（适配器不可用）` : agent.label,
              disabled,
            });
          }
          if (missing || error)
            items.push(
              { type: 'separator', id: '$separator' },
              { id: '$diagnostics', label: '查看 Wingmate 执行后端' },
            );

          return (
            <div style={{ maxWidth: 220 }}>
              <Menu
                open={open}
                autoFocus
                portal
                side={wide ? 'top' : 'right'}
                selectedId={current.id}
                items={items}
                onClose={() => setOpen(false)}
                onSelect={(target) => {
                  setOpen(false);
                  if (target === '$diagnostics') {
                    openDiagnostics();
                    return;
                  }
                  if (target === current.id) return;
                  const url = new URL(location.href);
                  if (target) url.searchParams.set('wingmate-agent', target);
                  else url.searchParams.delete('wingmate-agent');
                  url.hash = '';
                  location.assign(url);
                }}
                anchor={
                  <Button
                    size="sm"
                    variant={external ? 'outline' : 'ghost'}
                    aria-label="执行后端"
                    aria-description={`当前：${currentLabel}`}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    title={`执行后端 · ${currentLabel}`}
                    style={
                      external && !wide
                        ? { color: 'var(--dsw-alias-state-business-primary)' }
                        : undefined
                    }
                    onClick={() => setOpen(!open)}
                    onKeyDown={(event) => {
                      if (
                        !open &&
                        (event.key === 'ArrowDown' || event.key === 'ArrowUp')
                      ) {
                        event.preventDefault();
                        setOpen(true);
                      }
                    }}
                  >
                    {wide ? (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                        }}
                      >
                        {current.label}
                        {external && <Tag tone="info">外部后端</Tag>}
                        <IconChevronDownOutlineRegular
                          size={12}
                          className={
                            open
                              ? 'wm-backends-chevron wm-backends-chevron-open'
                              : 'wm-backends-chevron'
                          }
                          aria-hidden="true"
                        />
                      </span>
                    ) : (
                      <IconCodeOutlineRegular size={16} aria-hidden="true" />
                    )}
                  </Button>
                }
              />
              {wide && (error || missing) && (
                <div
                  role={error ? 'alert' : 'status'}
                  style={{
                    overflowWrap: 'anywhere',
                    fontSize: 12,
                    lineHeight: '18px',
                    color: error
                      ? 'var(--dsw-alias-state-error-primary)'
                      : 'var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary))',
                  }}
                >
                  {error || `${missing?.label} 适配器不可用`}
                </div>
              )}
            </div>
          );
        }

        function DiagnosticsPanel() {
          const { rows, checking, readFailed, readError } = useDiagnostics();
          const hydrated = rows !== undefined || Boolean(readFailed);
          const showInitialLoading = useDelayedPending(!hydrated);
          return (
            <LayoutFlow
              className="wm-backends-root"
              active={hydrated}
              resetOnWidthChange
            >
              <ErrorNotice
                active={Boolean(readFailed)}
                identity="backends:diagnostics-read"
                title="无法读取连接状态，请重试"
                options={errorOptions(
                  readError ?? '无法读取连接状态',
                  '执行后端',
                )}
                mode="inline"
                hasDetails
              />
              <LayoutFlow
                className="wm-backends-card"
                active={hydrated}
                resetOnWidthChange
              >
                {agents.map((agent) => {
                  const row = rows?.find((item) => item.id === agent.id);
                  const isChecking = checking === agent.id;
                  const state = statusPresentation(
                    row,
                    isChecking,
                    readFailed,
                    showInitialLoading,
                  );
                  return (
                    <div key={agent.id} className="wm-backends-row">
                      <div className="wm-backends-row-head">
                        <div className="wm-backends-row-main">
                          <div className="wm-backends-title">
                            <span>{agent.label}</span>
                            {state.tag && (
                              <Tag tone={state.tag.tone}>{state.tag.label}</Tag>
                            )}
                          </div>
                          <div
                            role={state.text ? 'status' : undefined}
                            aria-hidden={state.text ? undefined : true}
                            className={
                              state.dot === 'error'
                                ? 'wm-backends-status wm-backends-status-error'
                                : 'wm-backends-status'
                            }
                          >
                            {state.dot && StateDot && (
                              <StateDot state={state.dot} />
                            )}
                            <span>{state.text || '\u00a0'}</span>
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={checking !== undefined}
                          onClick={() => {
                            void diagnostics.request(agent.id);
                          }}
                        >
                          {isChecking ? '正在检查…' : '检查连接'}
                        </Button>
                      </div>
                      <ContentReveal
                        open={Boolean(row?.detail)}
                        active={hydrated}
                      >
                        {row?.detail && (
                          <div className="wm-backends-detail">{row.detail}</div>
                        )}
                      </ContentReveal>
                      {agent.id === 'codex' && (
                        <p className="wm-backends-note">
                          首次使用请在 Wingmate 主机上安装并登录 Codex
                        </p>
                      )}
                    </div>
                  );
                })}
              </LayoutFlow>
            </LayoutFlow>
          );
        }

        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.footer.action',
              id: 'wingmate-agent-picker',
            },
            AgentPicker,
          ),
        );
        ctx.slots.inject('wingmate.preinstalled.backends', () =>
          ctx.slots.register(
            {
              name: 'wingmate.preinstalled.backends',
            },
            DiagnosticsPanel,
          ),
        );
      },
    };
  },
});
