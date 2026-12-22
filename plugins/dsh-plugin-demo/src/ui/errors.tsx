/**
 * 独立插件自包含错误 UI 组件（零父仓库依赖）。
 * 职责：原位 ErrorNotice、顶栏 ErrorHistoryButton 与容器内右上角 ErrorHost。
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  copyableError,
  createErrorCenter,
  type ErrorCenter,
  type ErrorCenterState,
  type ErrorOptions,
  type ErrorReport,
} from './error-center.ts';
import { ContentReveal, LayoutFlow } from './motion.tsx';

export * from './error-center.ts';

const COPY_FEEDBACK_MS = 1800;

const fallbackCenter = createErrorCenter();
const ErrorCenterContext = createContext<ErrorCenter>(fallbackCenter);

export function ErrorProvider({
  center,
  children,
}: {
  center?: ErrorCenter;
  children: React.ReactNode;
}) {
  const [local] = useState(() => center ?? createErrorCenter());
  return (
    <ErrorCenterContext.Provider value={center ?? local}>
      {children}
    </ErrorCenterContext.Provider>
  );
}

export function useErrorCenter(): ErrorCenter {
  return useContext(ErrorCenterContext);
}

function useErrorState<T>(selector: (state: ErrorCenterState) => T): T {
  const center = useErrorCenter();
  return useSyncExternalStore(
    center.subscribe,
    () => selector(center.getState()),
    () => selector(center.getState()),
  );
}

function AlertGlyph() {
  return (
    <svg
      className="plugin-demo-error-icon"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v5" />
      <path d="M12 16h.01" />
    </svg>
  );
}

export function ErrorHistoryButton() {
  const center = useErrorCenter();
  const count = useErrorState((state) => state.reports.length);
  const open = useErrorState((state) => state.historyOpen);
  if (!count) return null;
  const label = `最近错误（${count}）`;
  return (
    <button
      type="button"
      className="plugin-demo-error-history-btn"
      data-demo-error-history-button=""
      title={label}
      aria-label={label}
      aria-expanded={open}
      aria-controls="plugin-demo-error-list"
      onClick={() => center.setErrorHistoryOpen(!open)}
    >
      <AlertGlyph />
      <span>{count}</span>
    </button>
  );
}

export function ErrorNotice({
  identity,
  title,
  options,
  active = true,
  mode = 'inline',
  dismissible = true,
}: {
  identity?: string;
  title: string;
  options?: Omit<ErrorOptions, 'identity' | 'overlay'>;
  active?: boolean;
  mode?: 'inline' | 'overlay' | 'both';
  dismissible?: boolean;
}) {
  const center = useErrorCenter();
  const dismissed = useErrorState((state) =>
    Boolean(identity && state.notices.get(identity) === 'dismissed'),
  );
  const previous = useRef<string | null>(null);

  useEffect(() => {
    if (previous.current && (!active || previous.current !== identity)) {
      center.resolveErrorNotice(previous.current);
    }
    previous.current = active && identity ? identity : null;
    if (active && mode !== 'inline' && identity) {
      center.reportErrorNotice(identity, title, options ?? {});
    }
  }, [center, active, mode, identity, title, options]);

  if (mode === 'overlay') return null;
  const open = Boolean(active && !(dismissible && dismissed));
  return (
    <ContentReveal open={open}>
      <div className="plugin-demo-error-notice" role="alert">
        <AlertGlyph />
        <span className="plugin-demo-error-summary">{title}</span>
        <div className="plugin-demo-error-actions">
          <button
            type="button"
            className="plugin-demo-error-btn"
            onClick={() =>
              center.showErrorNoticeDetails(
                identity || '',
                title,
                options ?? {},
              )
            }
          >
            详情
          </button>
          {dismissible && identity && (
            <button
              type="button"
              className="plugin-demo-error-btn"
              aria-label="关闭提示"
              onClick={() => center.dismissErrorNotice(identity)}
            >
              关闭
            </button>
          )}
        </div>
      </div>
    </ContentReveal>
  );
}

function ErrorCard({
  report,
  historical,
  reveal,
  onPause,
}: {
  report: ErrorReport;
  historical: boolean;
  reveal: boolean;
  onPause: (id: string, paused: boolean) => void;
}) {
  const center = useErrorCenter();
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [copyState, setCopyState] = useState<'copy' | 'copied' | 'failed'>(
    'copy',
  );
  const cardRef = useRef<HTMLElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!reveal) return;
    cardRef.current?.scrollIntoView?.({ block: 'nearest' });
    setExpanded(true);
  }, [reveal]);

  useEffect(() => {
    if (historical) return;
    onPause(report.id, expanded || hovered || focused);
    return () => onPause(report.id, false);
  }, [report.id, expanded, hovered, focused, historical, onPause]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(copyableError(report));
      setCopyState('copied');
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(
        () => setCopyState('copy'),
        COPY_FEEDBACK_MS,
      );
    } catch {
      setCopyState('failed');
    }
  };

  return (
    <section
      ref={cardRef}
      className="plugin-demo-error-card"
      aria-label={report.title}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
        }
      }}
    >
      <div className="plugin-demo-error-card-head">
        <AlertGlyph />
        <div className="plugin-demo-error-card-body">
          <button
            type="button"
            className="plugin-demo-error-card-title"
            onClick={() => {
              if (window.getSelection?.()?.toString()) return;
              if (historical) setExpanded((value) => !value);
              else center.dismissError(report.id);
            }}
          >
            {report.title}
          </button>
          <div className="plugin-demo-error-card-tools">
            <button
              type="button"
              className="plugin-demo-error-btn"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? '收起详情' : '详情'}
            </button>
            <button
              type="button"
              className="plugin-demo-error-btn"
              onClick={() => void handleCopy()}
            >
              {
                { copy: '复制', copied: '已复制', failed: '复制失败' }[
                  copyState
                ]
              }
            </button>
            {report.count > 1 && (
              <span className="plugin-demo-error-count">
                重复 {report.count} 次
              </span>
            )}
          </div>
          {report.source && (
            <span className="plugin-demo-error-source">{report.source}</span>
          )}
        </div>
        <div className="plugin-demo-error-card-dismiss">
          {!historical && (
            <button
              type="button"
              className="plugin-demo-error-btn"
              onClick={() => center.dismissError(report.id)}
            >
              关闭
            </button>
          )}
          <button
            type="button"
            className="plugin-demo-error-btn"
            onClick={() => center.ignoreError(report.id)}
          >
            忽略
          </button>
        </div>
      </div>
      <ContentReveal open={expanded}>
        <pre className="plugin-demo-error-diagnostic" tabIndex={0}>
          {copyableError(report)}
        </pre>
      </ContentReveal>
    </section>
  );
}

export function ErrorHost() {
  const center = useErrorCenter();
  const state = useErrorState((value) => value);
  const hostRef = useRef<HTMLElement>(null);
  const pausedRef = useRef(new Set<string>());
  const onPause = useCallback((id: string, paused: boolean) => {
    if (paused) pausedRef.current.add(id);
    else pausedRef.current.delete(id);
  }, []);

  const history = state.historyOpen && state.reports.length > 0;
  const shown = history
    ? state.reports
    : state.reports.filter((item) => item.visible);
  const hasVisibleToasts = !history && shown.length > 0;

  useEffect(() => {
    if (!hasVisibleToasts) return;
    let last = performance.now();
    const tick = () => {
      const now = performance.now();
      if (document.hasFocus() && document.visibilityState === 'visible') {
        center.elapseErrors(now - last, pausedRef.current);
      }
      last = now;
    };
    const timer = setInterval(tick, 250);
    window.addEventListener('focus', tick);
    window.addEventListener('blur', tick);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', tick);
      window.removeEventListener('blur', tick);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [center, hasVisibleToasts]);

  useEffect(() => {
    if (!history) return;
    const isInside = (event: Event) =>
      event
        .composedPath()
        .some(
          (node) =>
            node === hostRef.current ||
            (node instanceof Element &&
              Boolean(node.closest('[data-demo-error-history-button]'))),
        );
    const closeIfOutside = (event: Event) => {
      if (!isInside(event)) center.setErrorHistoryOpen(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (!event.isComposing && event.keyCode !== 229) {
        center.setErrorHistoryOpen(false);
      }
    };
    const onBlur = () => center.setErrorHistoryOpen(false);
    const onHide = () => {
      if (document.hidden) center.setErrorHistoryOpen(false);
    };
    document.addEventListener('pointerdown', closeIfOutside, true);
    document.addEventListener('focusin', closeIfOutside);
    window.addEventListener('keydown', onEscape, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('pointerdown', closeIfOutside, true);
      document.removeEventListener('focusin', closeIfOutside);
      window.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onHide);
    };
  }, [center, history]);

  if (!shown.length) return null;

  return (
    <aside
      ref={hostRef}
      className="plugin-demo-error-host"
      aria-label="错误提示"
    >
      {history && (
        <div className="plugin-demo-error-history-head">
          <span>最近错误（{state.reports.length}）</span>
          <div className="plugin-demo-error-actions">
            <button
              type="button"
              className="plugin-demo-error-btn"
              onClick={() => center.clearErrors()}
            >
              清空
            </button>
            <button
              type="button"
              className="plugin-demo-error-btn"
              aria-label="关闭错误历史"
              onClick={() => center.setErrorHistoryOpen(false)}
            >
              关闭
            </button>
          </div>
        </div>
      )}
      <LayoutFlow
        id="plugin-demo-error-list"
        className="plugin-demo-error-list"
        data-scroll-viewport=""
      >
        {shown.map((report) => (
          <ErrorCard
            key={report.id}
            report={report}
            historical={history}
            reveal={Boolean(history && state.historyTarget?.id === report.id)}
            onPause={onPause}
          />
        ))}
      </LayoutFlow>
    </aside>
  );
}
