/**
 * 独立插件自包含错误中心与协议归一化（零父仓库依赖、纯 TS 便于单测）。
 * 职责：凭据脱敏、结构化响应解析、内存历史（50 条）、身份去重（500 条）与可见倒计时（8 秒）。
 */

const MAX_MESSAGE_CHARS = 500;
const MAX_DETAILS_CHARS = 16_000;
const MAX_HISTORY = 50;
const MAX_NOTICES = 500;
const MAX_VISIBLE = 3;
const DEDUPE_WINDOW_MS = 10_000;
const AUTO_DISMISS_MS = 8_000;

export interface ErrorField {
  path: string[];
  code: string;
  message: string;
}

export interface ErrorInfo {
  code: string;
  message: string;
  details: string | null;
  fields: ErrorField[];
}

export interface ErrorOptions {
  error?: unknown;
  description?: string;
  source?: string;
  identity?: string;
  overlay?: boolean;
}

export interface ErrorReport {
  id: string;
  identity?: string;
  title: string;
  source: string;
  details: string;
  timestamp: number;
  count: number;
  visible: boolean;
}

export type ErrorNoticeState = 'reported' | 'dismissed';

export interface ErrorCenterState {
  reports: ErrorReport[];
  historyOpen: boolean;
  historyTarget: { id: string } | null;
  notices: ReadonlyMap<string, ErrorNoticeState>;
}

let seq = 0;
function nextId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  seq += 1;
  return `demo-err-${Date.now().toString(36)}-${seq.toString(36)}`;
}

export function redactErrorText(value: string): string {
  if (!value) return '';
  return value
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\b(Bearer|Basic)\s+[^\s"',;)}]+/gi, '$1 [redacted]')
    .replace(
      /((?:[\w-]*(?:token|password|secret)|api[_-]?key|apikey|authorization)["']?\s*[:=]\s*)(?!(?:Bearer|Basic)\s+\[redacted\])(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^\s"'&,;)}]+)/gi,
      '$1[redacted]',
    )
    .replace(
      /\b(?:sk-(?:ant-|proj-)?|xai-|gsk_)[A-Za-z0-9_-]{8,}\b/g,
      '[redacted]',
    )
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
    .slice(0, MAX_DETAILS_CHARS)
    .trim();
}

function firstLine(text: string, fallback = '操作失败'): string {
  const safe = redactErrorText(text);
  const line = safe.split(/\r?\n/, 1)[0]?.slice(0, MAX_MESSAGE_CHARS).trim();
  return line || fallback;
}

function parseErrorInfoObject(value: unknown): ErrorInfo | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const candidate =
    record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>)
      : record;
  if (
    typeof candidate.code !== 'string' ||
    !candidate.code.trim() ||
    typeof candidate.message !== 'string'
  ) {
    return null;
  }
  const fields: ErrorField[] = Array.isArray(candidate.fields)
    ? candidate.fields
        .filter(
          (item): item is ErrorField =>
            Boolean(item) &&
            typeof item === 'object' &&
            Array.isArray((item as ErrorField).path) &&
            typeof (item as ErrorField).code === 'string' &&
            typeof (item as ErrorField).message === 'string',
        )
        .slice(0, 100)
        .map((field) => ({
          path: field.path.map((segment) => String(segment)),
          code: field.code,
          message: firstLine(field.message, field.code),
        }))
    : [];
  const details =
    typeof candidate.details === 'string'
      ? redactErrorText(candidate.details) || null
      : null;
  return {
    code: candidate.code.trim(),
    message: firstLine(candidate.message, '操作失败'),
    details,
    fields,
  };
}

export class RequestError extends Error {
  readonly code: string;
  readonly problem: ErrorInfo;
  readonly status: number | null;
  constructor(problem: ErrorInfo, status: number | null = null) {
    super(problem.message);
    this.name = 'RequestError';
    this.code = problem.code;
    this.problem = problem;
    this.status = status;
  }
}

export function normalizeError(error: unknown): ErrorInfo {
  if (error instanceof RequestError) {
    const details = redactErrorText(
      [error.status !== null && `HTTP ${error.status}`, error.problem.details]
        .filter(Boolean)
        .join('\n\n'),
    );
    return { ...error.problem, details: details || null };
  }
  const structured = parseErrorInfoObject(error);
  if (structured) return structured;
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { error?: unknown }).error === 'string'
  ) {
    const raw = redactErrorText((error as { error: string }).error);
    const message = firstLine(raw, '操作失败');
    return {
      code: 'request_error',
      message,
      details: raw && raw !== message ? raw : null,
      fields: [],
    };
  }
  const raw =
    error instanceof Error
      ? error.stack || error.message
      : typeof error === 'string'
        ? error
        : '';
  const safe = redactErrorText(raw);
  const message = firstLine(
    error instanceof Error ? error.message : safe,
    '操作失败',
  );
  return {
    code: 'client_error',
    message,
    details: safe && safe !== message ? safe : null,
    fields: [],
  };
}

export async function parseResponseError(
  response: Response,
  fallbackMessage = '请求失败',
): Promise<RequestError> {
  const status = response.status;
  const contentType = response.headers.get('content-type') ?? '';
  let text = '';
  try {
    text = await response.text();
  } catch {
    return new RequestError(
      {
        code: 'invalid_response',
        message: '响应读取失败',
        details: null,
        fields: [],
      },
      status,
    );
  }
  const trimmed = text.trim();
  if (contentType.includes('application/json') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const info = parseErrorInfoObject(parsed);
      if (info) return new RequestError(info, status);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof (parsed as { error?: unknown }).error === 'string'
      ) {
        const safe = redactErrorText((parsed as { error: string }).error);
        const message = firstLine(safe, fallbackMessage);
        return new RequestError(
          {
            code: 'request_error',
            message,
            details: safe !== message ? safe : null,
            fields: [],
          },
          status,
        );
      }
      return new RequestError(
        {
          code: 'invalid_response',
          message: '响应格式不合法',
          details: null,
          fields: [],
        },
        status,
      );
    } catch {
      return new RequestError(
        {
          code: 'invalid_response',
          message: '响应格式不合法',
          details: null,
          fields: [],
        },
        status,
      );
    }
  }
  if (contentType.includes('text/html') || /^<!doctype|^<html/i.test(trimmed)) {
    return new RequestError(
      {
        code: 'invalid_response',
        message: fallbackMessage,
        details: null,
        fields: [],
      },
      status,
    );
  }
  const safe = redactErrorText(trimmed);
  const message = firstLine(safe, fallbackMessage);
  return new RequestError(
    {
      code: 'request_error',
      message,
      details: safe && safe !== message ? safe : null,
      fields: [],
    },
    status,
  );
}

export function errorOptions(error: unknown, source = ''): ErrorOptions {
  const problem = normalizeError(error);
  const parts = [
    problem.message,
    problem.code !== 'client_error' ? problem.code : '',
    ...problem.fields.map(
      (field) => `${field.path.join('.')}: ${field.message}`,
    ),
    problem.details && problem.details !== problem.message
      ? problem.details
      : '',
  ].filter(Boolean);
  return {
    source,
    description: [...new Set(parts)].join('\n\n'),
  };
}

export function copyableError(report: ErrorReport): string {
  return [
    new Date(report.timestamp).toISOString(),
    report.source,
    report.title,
    report.details,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export interface ErrorCenter {
  getState(): ErrorCenterState;
  subscribe(listener: () => void): () => void;
  reportError(title: string, options?: ErrorOptions): string;
  dismissError(id: string): void;
  ignoreError(id: string): void;
  clearErrors(): void;
  setErrorHistoryOpen(open: boolean, targetId?: string): void;
  reportErrorNotice(
    identity: string,
    title: string,
    options?: Omit<ErrorOptions, 'identity'>,
  ): void;
  dismissErrorNotice(identity: string): void;
  resolveErrorNotice(identity: string): void;
  showErrorNoticeDetails(
    identity: string,
    title: string,
    options?: Omit<ErrorOptions, 'identity' | 'overlay'>,
  ): string;
  elapseErrors(ms: number, paused?: ReadonlySet<string>): void;
}

export function createErrorCenter(): ErrorCenter {
  const remainingById = new Map<string, number>();
  const listeners = new Set<() => void>();
  let state: ErrorCenterState = {
    reports: [],
    historyOpen: false,
    historyTarget: null,
    notices: new Map(),
  };

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const setState = (
    updater:
      | Partial<ErrorCenterState>
      | ((prev: ErrorCenterState) => Partial<ErrorCenterState>),
  ) => {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    state = { ...state, ...patch };
    emit();
  };
  const trimNotices = (entries: Array<[string, ErrorNoticeState]>) =>
    new Map(entries.slice(-MAX_NOTICES));

  const setNotice = (identity: string, value: ErrorNoticeState) => {
    setState(({ notices }) => {
      const next = new Map(notices);
      next.delete(identity);
      next.set(identity, value);
      return { notices: trimNotices([...next]) };
    });
  };

  function reportError(title: string, options: ErrorOptions = {}): string {
    const timestamp = Date.now();
    const safeTitle = firstLine(title, '操作失败');
    const source = firstLine(options.source ?? '', '');
    const details = [
      options.description && redactErrorText(options.description),
      options.error !== undefined && normalizeError(options.error).details,
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, MAX_DETAILS_CHARS);
    const identity = options.identity || undefined;
    const { reports, historyOpen } = state;
    const previous = reports.find((report) =>
      identity !== undefined
        ? report.identity === identity
        : report.identity === undefined &&
          report.title === safeTitle &&
          report.source === source &&
          report.details === details &&
          timestamp - report.timestamp < DEDUPE_WINDOW_MS,
    );
    const visibleCount = reports.filter((item) => item.visible).length;
    const report: ErrorReport = {
      id: previous?.id ?? nextId(),
      identity,
      title: safeTitle,
      source,
      details,
      timestamp,
      count: (previous?.count ?? 0) + 1,
      visible:
        previous?.visible ??
        (options.overlay !== false &&
          !historyOpen &&
          visibleCount < MAX_VISIBLE),
    };
    if (!previous && report.visible) {
      remainingById.set(report.id, AUTO_DISMISS_MS);
    }
    const next = [report, ...reports.filter((item) => item.id !== report.id)];
    let historySlots = MAX_HISTORY - next.filter((item) => item.visible).length;
    setState({
      reports: next.filter((item) => item.visible || historySlots-- > 0),
    });
    return report.id;
  }

  function dismissError(id: string) {
    remainingById.delete(id);
    setState(({ reports }) => ({
      reports: reports.map((item) =>
        item.id === id ? { ...item, visible: false } : item,
      ),
    }));
  }

  function ignoreError(id: string) {
    remainingById.delete(id);
    setState((current) => {
      const identity = current.reports.find((item) => item.id === id)?.identity;
      const next = current.reports.filter((item) => item.id !== id);
      return {
        reports: next,
        historyOpen: current.historyOpen && next.length > 0,
        historyTarget:
          current.historyTarget?.id === id ? null : current.historyTarget,
        ...(identity !== undefined &&
          !current.notices.has(identity) && {
            notices: trimNotices([...current.notices, [identity, 'reported']]),
          }),
      };
    });
  }

  function clearErrors() {
    remainingById.clear();
    setState({ reports: [], historyOpen: false, historyTarget: null });
  }

  function setErrorHistoryOpen(open: boolean, targetId?: string) {
    if (open) remainingById.clear();
    setState(({ reports }) => ({
      historyOpen: open && reports.length > 0,
      historyTarget: open && targetId !== undefined ? { id: targetId } : null,
      ...(open && {
        reports: reports.map((item) =>
          item.visible ? { ...item, visible: false } : item,
        ),
      }),
    }));
  }

  function reportErrorNotice(
    identity: string,
    title: string,
    options: Omit<ErrorOptions, 'identity'> = {},
  ) {
    if (!identity || state.notices.has(identity)) return;
    if (!state.reports.some((item) => item.identity === identity)) {
      reportError(title, { ...options, identity });
    }
    setNotice(identity, 'reported');
  }

  function dismissErrorNotice(identity: string) {
    if (!identity) return;
    const reportId = state.reports.find(
      (item) => item.identity === identity,
    )?.id;
    if (reportId) dismissError(reportId);
    if (state.notices.get(identity) !== 'dismissed') {
      setNotice(identity, 'dismissed');
    }
  }

  function resolveErrorNotice(identity: string) {
    if (!identity) return;
    if (
      state.notices.has(identity) ||
      state.reports.some((item) => item.identity === identity)
    ) {
      dismissErrorNotice(identity);
    }
  }

  function showErrorNoticeDetails(
    identity: string,
    title: string,
    options: Omit<ErrorOptions, 'identity' | 'overlay'> = {},
  ): string {
    const notice = identity ? state.notices.get(identity) : undefined;
    const reportId =
      (identity
        ? state.reports.find((item) => item.identity === identity)?.id
        : undefined) ??
      reportError(title, { ...options, identity, overlay: false });
    if (identity && !notice) setNotice(identity, 'reported');
    setErrorHistoryOpen(true, reportId);
    return reportId;
  }

  function elapseErrors(ms: number, paused: ReadonlySet<string> = new Set()) {
    if (ms <= 0) return;
    const expired = new Set<string>();
    for (const [id, remaining] of remainingById) {
      if (paused.has(id)) continue;
      if (remaining > ms) remainingById.set(id, remaining - ms);
      else {
        remainingById.delete(id);
        expired.add(id);
      }
    }
    if (expired.size) {
      setState(({ reports }) => ({
        reports: reports.map((item) =>
          expired.has(item.id) ? { ...item, visible: false } : item,
        ),
      }));
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reportError,
    dismissError,
    ignoreError,
    clearErrors,
    setErrorHistoryOpen,
    reportErrorNotice,
    dismissErrorNotice,
    resolveErrorNotice,
    showErrorNoticeDetails,
    elapseErrors,
  };
}
