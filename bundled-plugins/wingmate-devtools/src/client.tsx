import React, { useEffect, useRef, useState } from 'react';
import {
  AnimatedRows,
  Button,
  Input,
  MenuItemButton,
  Modal,
  PathLabel,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  errorOptions,
  getWindowErrorCenter,
  normalizeError,
  parseResponseError,
} from '../../../packages/errors/core.js';
import errorsCss from '../../../packages/errors/errors.css';
import { createErrorComponents } from '../../../packages/errors/react.js';
import { installMotionVisibility } from '../../../packages/motion/core.js';
import motionCss from '../../../packages/motion/motion.css';
import { createMotionComponents } from '../../../packages/motion/react.js';
import type { BuildResult, Project, UninstallResult } from './projects.ts';
import {
  describeUninstallOutcome,
  formatCompletedTime,
  formatDuration,
  postDevtoolsAction,
  registerAndBuildProject,
} from './client-actions.ts';
import { apiPath } from './operations.ts';
import styles from './style.css';

export const name = 'dsh-wingmate-devtools';
export const inject = ['slots', 'remoteAccess', 'pluginNavigation'];
type Context = {
  effect?(install: () => () => void, label?: string): void;
  pluginNavigation: { openList(): void };
  remoteAccess: {
    whenAccess(action: string, install: () => Generator<() => void>): void;
  };
  slots: {
    inject(name: string, install: () => () => void): () => void;
    register<Props>(
      options: { name: string; id: string; label: string; order: number },
      component: React.ComponentType<Props>,
    ): () => void;
    entries(name: 'main'): readonly {
      options: { key?: string };
      store?: {
        create(): {
          actions: { setView(view: { kind: 'item'; id: string }): void };
        };
      };
    }[];
  };
};
type Row = Project & { building: boolean; latestLine?: string };
type OperationReport =
  | {
      kind: 'build';
      value: BuildResult;
      completedAt: number;
      durationMs: number;
    }
  | {
      kind: 'uninstall';
      value: UninstallResult;
      completedAt: number;
      durationMs: number;
    };
type DevtoolsCache = {
  rows?: Row[];
  directory: string;
  report?: OperationReport;
};

const outcomes: Record<string, string> = {
  applied: '已应用',
  'restart-required': '需要重启 DSH，请检查操作结果',
  failed: '安装或加载失败',
  overridden: '已保存，但被其他配置覆盖',
  cancelled: '安装已取消',
};
const stages: Record<string, string> = {
  prepare: '检查项目',
  dependencies: '准备依赖',
  build: '编译',
  install: '安装',
};

function ProjectIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      <path d="m9 11-3 3 3 3m6-6 3 3-3 3" />
    </svg>
  );
}

function CloseIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}

const { ContentReveal, LayoutFlow, useDelayedPending } =
  createMotionComponents(React);
const { ErrorNotice } = createErrorComponents(React);

export function apply(ctx: Context) {
  const cache: DevtoolsCache = { directory: '' };
  ctx.effect?.(() => {
    const styleId = 'dsh-wingmate-devtools-style';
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
      cache.rows = undefined;
      cache.directory = '';
      cache.report = undefined;
    };
  }, 'Wingmate devtools styles and cache');

  function Page() {
    const [rows, setRows] = useState<Row[]>(() => cache.rows ?? []);
    const [directory, setDirectoryState] = useState(() => cache.directory);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState<{
      id: string;
      title: string;
      cause: unknown;
      mode: 'inline' | 'both';
    } | null>(null);
    const errorSeq = useRef(0);
    const [report, setReportState] = useState<OperationReport | undefined>(
      () => cache.report,
    );
    const [loading, setLoading] = useState(() => cache.rows === undefined);
    const showInitialLoading = useDelayedPending(loading && !rows.length);
    const [logOpen, setLogOpen] = useState(false);
    const [confirmRemove, setConfirmRemove] = useState<Row | null>(null);
    const current = useRef<AbortController | null>(null);
    const latestLine = rows.find((row) => row.name === busy)?.latestLine;
    const building = rows.some((row) => row.building);

    function setDirectory(next: string) {
      cache.directory = next;
      setDirectoryState(next);
    }

    function setReport(next: OperationReport | undefined) {
      if (next && cache.rows) {
        cache.rows = cache.rows.map((row) =>
          row.name === next.value.name
            ? { ...row, building: false, latestLine: undefined }
            : row,
        );
        setRows(cache.rows);
      }
      cache.report = next;
      setReportState(next);
    }

    function clearReport() {
      setLogOpen(false);
      setReport(undefined);
    }

    async function load(signal?: AbortSignal, quiet = false) {
      if (!quiet) setLoading(true);
      try {
        const response = await fetch(apiPath, { signal });
        if (!response.ok)
          throw await parseResponseError(response, '无法读取项目');
        const value = await response.json();
        if (!signal?.aborted) {
          cache.rows = value;
          setRows(value);
        }
      } finally {
        if (!quiet) setLoading(false);
      }
    }

    useEffect(() => () => current.current?.abort(), []);

    useEffect(() => {
      const controller = new AbortController();
      if (!busy && !building) {
        void load(controller.signal, cache.rows !== undefined).catch(
          (cause) => {
            if (!controller.signal.aborted) {
              errorSeq.current += 1;
              setError({
                id: `devtools:load:${errorSeq.current}`,
                title: normalizeError(cause).message,
                cause,
                mode: 'inline',
              });
            }
          },
        );
        return () => controller.abort();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const poll = async () => {
        try {
          await load(controller.signal, true);
        } catch {
          // The build request reports failures; a missed progress refresh can retry.
        } finally {
          if (!controller.signal.aborted) timer = setTimeout(poll, 400);
        }
      };
      void poll();
      return () => {
        controller.abort();
        clearTimeout(timer);
      };
    }, [busy, building]);

    async function run(
      action: 'register' | 'build' | 'uninstall',
      target?: string,
      force = false,
    ) {
      if (current.current) return;
      const controller = new AbortController();
      current.current = controller;
      setBusy(target || action);
      setError(null);
      clearReport();
      let startedAt = performance.now();
      try {
        if (action === 'register') {
          const { report } = await registerAndBuildProject({
            directory,
            signal: controller.signal,
            post: postDevtoolsAction,
            async onRegistered(project) {
              setDirectory('');
              setBusy(project.name);
              await load(controller.signal, true);
              startedAt = performance.now();
            },
          });
          const buildReport = {
            kind: 'build' as const,
            value: report,
            completedAt: Date.now(),
            durationMs: Math.max(0, performance.now() - startedAt),
          };
          setReport(buildReport);
          if (report.error) {
            getWindowErrorCenter().reportError(`${report.name} 编译更新失败`, {
              source: 'Wingmate 插件开发',
              description: report.error,
              overlay: false,
            });
          }
          return;
        }
        const value = await postDevtoolsAction(
          action === 'build'
            ? { action, name: target!, force }
            : { action, name: target! },
          controller.signal,
        );
        const completedAt = Date.now();
        const durationMs = Math.max(0, performance.now() - startedAt);
        if (action === 'build') {
          const buildValue = value as BuildResult;
          setReport({
            kind: 'build',
            value: buildValue,
            completedAt,
            durationMs,
          });
          if (buildValue.error) {
            getWindowErrorCenter().reportError(
              `${buildValue.name} 编译更新失败`,
              {
                source: 'Wingmate 插件开发',
                description: buildValue.error,
                overlay: false,
              },
            );
          }
        }
        if (action === 'uninstall')
          setReport({
            kind: 'uninstall',
            value: value as UninstallResult,
            completedAt,
            durationMs,
          });
      } catch (cause) {
        errorSeq.current += 1;
        setError({
          id: `devtools:${action}:${errorSeq.current}`,
          title: controller.signal.aborted
            ? '操作已取消，请刷新确认安装状态'
            : normalizeError(cause).message,
          cause,
          mode: controller.signal.aborted ? 'inline' : 'both',
        });
      } finally {
        current.current = null;
        setBusy('');
      }
    }

    return (
      <section className="wingmate-devtools">
        <LayoutFlow
          className="wingmate-devtools"
          active={!loading}
          resetOnWidthChange
        >
          <form
            className="wingmate-devtools-connect"
            onSubmit={(event) => {
              event.preventDefault();
              void run('register');
            }}
          >
            <div>
              <label htmlFor="wingmate-plugin-source">关联源码项目</label>
              <p>选择已有插件的源码目录，关联后立即编译并更新</p>
            </div>
            <div className="wingmate-devtools-actions">
              <Input
                className="wingmate-devtools-input"
                id="wingmate-plugin-source"
                value={directory}
                onChange={(event) => setDirectory(event.target.value)}
                placeholder="输入插件项目的绝对路径"
                disabled={!!busy}
                required
                autoComplete="off"
                spellCheck={false}
              />
              <Button
                type="submit"
                variant="primary"
                disabled={!!busy || !directory.trim()}
              >
                关联并编译
              </Button>
            </div>
          </form>
          <div className="wingmate-devtools-heading">
            <div className="wingmate-devtools-title-group">
              <h2>源码项目</h2>
              <Tag tone="neutral">{rows.length}</Tag>
            </div>
            <Button
              size="sm"
              variant="ghost"
              disabled={!!busy || loading}
              onClick={() =>
                void load()
                  .then(() => setError(null))
                  .catch((cause) => {
                    errorSeq.current += 1;
                    setError({
                      id: `devtools:refresh:${errorSeq.current}`,
                      title: normalizeError(cause).message,
                      cause,
                      mode: 'both',
                    });
                  })
              }
            >
              {loading ? '刷新中…' : '刷新项目'}
            </Button>
          </div>
          {loading && !rows.length
            ? showInitialLoading && (
                <div className="wingmate-devtools-empty" role="status">
                  <StateDot state="ongoing" />
                  <span>正在读取项目…</span>
                </div>
              )
            : !rows.length && (
                <div className="wingmate-devtools-empty">
                  <ProjectIcon size={20} />
                  <strong>从一个插件项目开始</strong>
                  <p>在创造模式中创建插件，或关联已有的源码目录</p>
                </div>
              )}
          {rows.length > 0 && (
            <AnimatedRows
              rowKeys={rows.map((row) => row.name)}
              className="wingmate-devtools-projects"
            >
              {rows.map((row) => {
                const rowBusy = row.building || busy === row.name;
                return (
                  <article
                    key={row.name}
                    data-row-key={row.name}
                    className="wingmate-devtools-project"
                  >
                    <div className="wingmate-devtools-project-info">
                      <span className="wingmate-devtools-project-icon">
                        <ProjectIcon size={18} />
                      </span>
                      <div className="wingmate-devtools-project-text">
                        <h3>{row.name}</h3>
                        <PathLabel
                          path={row.directory}
                          className="wingmate-devtools-path"
                        />
                      </div>
                    </div>
                    <div className="wingmate-devtools-actions">
                      <Tag tone={rowBusy ? 'info' : 'neutral'}>
                        {rowBusy ? '处理中' : '已关联'}
                      </Tag>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!!busy || row.building}
                        onClick={() => void run('build', row.name)}
                      >
                        编译并更新
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="wingmate-devtools-danger"
                        disabled={!!busy || row.building}
                        onClick={() => setConfirmRemove(row)}
                      >
                        解除关联
                      </Button>
                    </div>
                  </article>
                );
              })}
            </AnimatedRows>
          )}
          <p className="wingmate-devtools-hint">
            插件直接加载源码目录中的编译产物，请保留该目录和运行依赖。解除关联会卸载当前环境中的插件，但保留源码和编译产物。
          </p>
          <ContentReveal open={Boolean(busy)}>
            {busy && (
              <div className="wingmate-devtools-progress" role="status">
                <StateDot state="ongoing" />
                <span className="wingmate-devtools-progress-label">
                  正在处理，请稍候…
                </span>
                {latestLine && (
                  <span
                    className="wingmate-devtools-progress-line"
                    title={latestLine}
                  >
                    {latestLine}
                  </span>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => current.current?.abort()}
                >
                  取消
                </Button>
              </div>
            )}
          </ContentReveal>
          <ErrorNotice
            active={Boolean(error)}
            identity={error?.id}
            title={error?.title ?? ''}
            options={
              error ? errorOptions(error.cause, 'Wingmate 插件开发') : undefined
            }
            mode={error?.mode ?? 'both'}
            hasDetails={Boolean(error)}
            dismissible
          />
          {!busy && report?.kind === 'build' && (
            <>
              <section className="wingmate-devtools-report" aria-live="polite">
                <div className="wingmate-devtools-report-body">
                  <div className="wingmate-devtools-heading">
                    <div className="wingmate-devtools-report-summary">
                      <div className="wingmate-devtools-title-group">
                        <h3>更新结果</h3>
                        <span className="wingmate-devtools-report-name">
                          {report.value.name}
                        </span>
                      </div>
                      <div className="wingmate-devtools-report-meta">
                        <span>
                          更新于 {formatCompletedTime(report.completedAt)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>耗时 {formatDuration(report.durationMs)}</span>
                      </div>
                    </div>
                    <div className="wingmate-devtools-actions">
                      <Tag
                        tone={
                          report.value.error
                            ? 'danger'
                            : report.value.unchanged
                              ? 'neutral'
                              : report.value.result?.application === 'applied'
                                ? 'success'
                                : 'warning'
                        }
                      >
                        {report.value.error
                          ? (stages[report.value.stage] || report.value.stage) +
                            '失败'
                          : report.value.unchanged
                            ? '内容未变化，无需更新'
                            : outcomes[
                                report.value.result?.application || ''
                              ] || '请检查安装结果'}
                      </Tag>
                      {report.value.unchanged && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            void run('build', report.value.name, true)
                          }
                        >
                          强制重新编译
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setLogOpen(true)}
                      >
                        查看构建日志
                      </Button>
                    </div>
                  </div>
                  {report.value.error && (
                    <p className="wingmate-devtools-error" role="alert">
                      <StateDot state="error" />
                      <span>{report.value.error}</span>
                    </p>
                  )}
                  {report.value.result &&
                    report.value.result.application !== 'applied' && (
                      <pre>{JSON.stringify(report.value.result, null, 2)}</pre>
                    )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="wingmate-devtools-report-close"
                  icon={<CloseIcon size={14} />}
                  aria-label="清除更新结果"
                  title="清除结果"
                  onClick={clearReport}
                />
              </section>
              <Modal
                open={logOpen}
                onClose={() => setLogOpen(false)}
                title="构建日志"
                closeLabel="关闭构建日志"
                description={report.value.name}
                className="wingmate-devtools-log-modal"
                contentClassName="wingmate-devtools-log-content"
              >
                <pre
                  className="wingmate-devtools-log-output"
                  tabIndex={0}
                  data-modal-autofocus
                  aria-label="构建输出"
                >
                  {report.value.log || '没有构建输出'}
                </pre>
              </Modal>
            </>
          )}
          {!busy &&
            report?.kind === 'uninstall' &&
            (() => {
              const summary = describeUninstallOutcome(report.value);
              return (
                <section
                  className="wingmate-devtools-report"
                  aria-live="polite"
                >
                  <div className="wingmate-devtools-report-body">
                    <div className="wingmate-devtools-heading">
                      <div className="wingmate-devtools-report-summary">
                        <div className="wingmate-devtools-title-group">
                          <h3>解除关联结果</h3>
                          <span className="wingmate-devtools-report-name">
                            {report.value.name}
                          </span>
                        </div>
                        <div className="wingmate-devtools-report-meta">
                          <span>
                            完成于 {formatCompletedTime(report.completedAt)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>耗时 {formatDuration(report.durationMs)}</span>
                        </div>
                      </div>
                      <Tag tone={summary.tone}>{summary.label}</Tag>
                    </div>
                    {report.value.result &&
                      report.value.result.application !== 'applied' && (
                        <pre>
                          {JSON.stringify(report.value.result, null, 2)}
                        </pre>
                      )}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="wingmate-devtools-report-close"
                    icon={<CloseIcon size={14} />}
                    aria-label="清除解除关联结果"
                    title="清除结果"
                    onClick={clearReport}
                  />
                </section>
              );
            })()}
        </LayoutFlow>
        <Modal
          open={Boolean(confirmRemove)}
          tone="warning"
          onClose={() => setConfirmRemove(null)}
          title="解除关联"
          description={
            confirmRemove
              ? `确定解除与「${confirmRemove.name}」的关联吗？插件将从当前环境中卸载，源码目录、编译产物和插件数据均会保留。`
              : undefined
          }
          closeLabel="关闭解除关联确认"
          footer={
            <div className="wingmate-devtools-modal-actions">
              <Button
                variant="outline"
                data-modal-autofocus
                onClick={() => setConfirmRemove(null)}
              >
                取消
              </Button>
              <Button
                variant="primary"
                className="wingmate-devtools-danger-primary"
                onClick={() => {
                  const target = confirmRemove;
                  setConfirmRemove(null);
                  if (target) void run('uninstall', target.name);
                }}
              >
                解除关联
              </Button>
            </div>
          }
        />
      </section>
    );
  }

  function Card({ view }: { view: string }) {
    return view === 'summary' ? (
      <>关联独立插件源码，编译并更新当前环境中的插件。</>
    ) : (
      <Page />
    );
  }
  ctx.remoteAccess.whenAccess('pluginManager/installBundle', function* () {
    yield ctx.slots.inject('plugins.item', () =>
      ctx.slots.register(
        {
          name: 'plugins.item',
          id: name,
          label: 'Wingmate 插件开发',
          order: 103,
        },
        Card,
      ),
    );
    yield ctx.slots.inject('sidebar.panellist.actions', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist.actions',
          id: name,
          label: 'Wingmate 插件开发',
          order: 100,
        },
        ({ onDismiss }: { onDismiss(): void }) => (
          <MenuItemButton
            icon={<ProjectIcon size={14} />}
            onSelect={() => {
              onDismiss();
              ctx.pluginNavigation.openList();
              ctx.slots
                .entries('main')
                .find((entry) => entry.options.key === 'plugins')
                ?.store?.create()
                .actions.setView({ kind: 'item', id: name });
            }}
          >
            Wingmate 插件开发
          </MenuItemButton>
        ),
      ),
    );
  });
}
