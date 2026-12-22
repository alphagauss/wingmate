/**
 * Wingmate 跨端共享错误中心与协议边界（零依赖）。
 * 统一归一化、凭据脱敏、有限诊断历史（50 条）、身份去重（500 条）与可见倒计时（8 秒）。
 */

const MAX_MESSAGE_CHARS = 500;
const MAX_DETAILS_CHARS = 16_000;
const MAX_HISTORY = 50;
const MAX_NOTICES = 500;
const MAX_VISIBLE = 3;
const DEDUPE_WINDOW_MS = 10_000;
const AUTO_DISMISS_MS = 8_000;
const WINDOW_KEY = '__WINGMATE_ERRORS__';
const EXTERNAL_ERROR_EVENT = 'wingmate:error-report';

let fallbackSeq = 0;
function nextId() {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  fallbackSeq += 1;
  return `wm-err-${Date.now().toString(36)}-${fallbackSeq.toString(36)}`;
}

/** 展示和复制共用脱敏结果，先脱敏再限制单条体积。 */
export function redactErrorText(value) {
  if (typeof value !== 'string' || !value) return '';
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

function firstLine(text, fallback = '操作失败') {
  const safe = redactErrorText(text);
  const line = safe.split(/\r?\n/, 1)[0]?.slice(0, MAX_MESSAGE_CHARS).trim();
  return line || fallback;
}

function isErrorField(item) {
  return (
    item !== null &&
    typeof item === 'object' &&
    Array.isArray(item.path) &&
    typeof item.code === 'string' &&
    typeof item.message === 'string'
  );
}

function parseErrorInfoObject(value) {
  if (value === null || typeof value !== 'object') return null;
  const candidate =
    value.error && typeof value.error === 'object' ? value.error : value;
  if (
    typeof candidate.code !== 'string' ||
    !candidate.code.trim() ||
    typeof candidate.message !== 'string'
  ) {
    return null;
  }
  const fields = Array.isArray(candidate.fields)
    ? candidate.fields
        .filter(isErrorField)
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
  constructor(problem, status = null) {
    const normalized = parseErrorInfoObject(problem) ?? {
      code: 'request_error',
      message: firstLine(String(problem ?? ''), '操作失败'),
      details: null,
      fields: [],
    };
    super(normalized.message);
    this.name = 'RequestError';
    this.code = normalized.code;
    this.problem = normalized;
    this.status = typeof status === 'number' ? status : null;
    this.cause = {
      message: [
        this.status !== null && `HTTP ${this.status}`,
        normalized.details,
        ...normalized.fields.map(
          (field) => `${field.path.join('.')}: ${field.message}`,
        ),
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }
}

/** 提取有限诊断字段，保留原因链与换行，避免循环引用和 getter 抛错。 */
export function errorDetails(value) {
  const seen = new Set();
  const extract = (input, depth) => {
    if (depth > 5 || input === null || input === undefined) return '';
    if (typeof input === 'string') return input;
    if (typeof input !== 'object') return String(input);
    if (seen.has(input)) return '';
    seen.add(input);
    if (input instanceof RequestError) {
      return [
        input.status !== null && `HTTP ${input.status}`,
        input.problem.code,
        input.problem.message,
        ...input.problem.fields.map(
          (field) => `${field.path.join('.')}: ${field.message}`,
        ),
        input.problem.details,
      ]
        .filter(Boolean)
        .join('\n');
    }
    const structured = parseErrorInfoObject(input);
    if (structured) {
      return [
        structured.code,
        structured.message,
        ...structured.fields.map(
          (field) => `${field.path.join('.')}: ${field.message}`,
        ),
        structured.details,
      ]
        .filter(Boolean)
        .join('\n');
    }
    let values;
    try {
      const { code, stack, message, cause, error } = input;
      values = [
        code,
        typeof stack === 'string' ? stack : message,
        cause,
        error,
      ];
    } catch {
      return '';
    }
    return values
      .map((field) => extract(field, depth + 1))
      .filter(Boolean)
      .join('\n');
  };
  return redactErrorText(extract(value, 0));
}

/** 将任意后端协议错误、Tauri 错误、JS 异常或字符串归一化为统一 ErrorInfo。 */
export function normalizeError(error) {
  if (error instanceof RequestError) {
    const details = redactErrorText(
      [error.status !== null && `HTTP ${error.status}`, error.problem.details]
        .filter(Boolean)
        .join('\n\n'),
    );
    return {
      ...error.problem,
      details: details || null,
    };
  }
  const structured = parseErrorInfoObject(error);
  if (structured) return structured;
  if (
    error !== null &&
    typeof error === 'object' &&
    typeof error.error === 'string' &&
    error.error.trim()
  ) {
    const full = redactErrorText(error.error);
    const message = firstLine(full, '操作失败');
    return {
      code:
        typeof error.code === 'string' && error.code.trim()
          ? error.code.trim()
          : 'request_error',
      message,
      details: full && full !== message ? full : null,
      fields: [],
    };
  }
  const details = errorDetails(error);
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : details;
  const message = firstLine(rawMessage, '操作失败');
  return {
    code: 'client_error',
    message,
    details: details && details !== message ? details : null,
    fields: [],
  };
}

/** 构造适用于 reportError 的标准化选项。 */
export function errorOptions(error, source = '', extra = {}) {
  const problem = normalizeError(error);
  const parts = [
    problem.message,
    problem.code && problem.code !== 'client_error' ? problem.code : '',
    ...problem.fields.map(
      (field) => `${field.path.join('.')}: ${field.message}`,
    ),
    problem.details && problem.details !== problem.message
      ? problem.details
      : '',
  ].filter(Boolean);
  return {
    ...extra,
    source: source || extra.source || '',
    description: [...new Set(parts)].join('\n\n'),
  };
}

/** 解析非 2xx HTTP 响应为 RequestError；非法响应归为 invalid_response，不复制原始正文。 */
export async function parseResponseError(
  response,
  fallbackMessage = '请求失败',
) {
  const status = typeof response?.status === 'number' ? response.status : null;
  const contentType = response?.headers?.get?.('content-type') ?? '';
  let text = '';
  try {
    text = await response.text();
  } catch {
    return new RequestError(
      {
        code: 'invalid_response',
        message: '后台响应读取失败',
        details: null,
        fields: [],
      },
      status,
    );
  }
  const trimmed = text.trim();
  if (contentType.includes('application/json') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const info = parseErrorInfoObject(parsed);
      if (info) return new RequestError(info, status);
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        typeof parsed.error === 'string' &&
        parsed.error.trim()
      ) {
        const safe = redactErrorText(parsed.error);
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
          message: '后台响应格式不合法',
          details: null,
          fields: [],
        },
        status,
      );
    } catch {
      return new RequestError(
        {
          code: 'invalid_response',
          message: '后台响应格式不合法',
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
  if (trimmed) {
    const safe = redactErrorText(trimmed);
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
      code: 'request_error',
      message: fallbackMessage,
      details: null,
      fields: [],
    },
    status,
  );
}

/** 校验并解析 JSON 响应，失败时抛出标准化 RequestError。 */
export async function parseJsonResponse(
  response,
  fallbackMessage = '请求失败',
) {
  if (!response.ok) {
    throw await parseResponseError(response, fallbackMessage);
  }
  try {
    return await response.json();
  } catch {
    throw new RequestError(
      {
        code: 'invalid_response',
        message: '后台响应格式不合法',
        details: null,
        fields: [],
      },
      typeof response?.status === 'number' ? response.status : null,
    );
  }
}

export function copyableError(report) {
  return [
    new Date(report.timestamp).toISOString(),
    report.source,
    report.title,
    report.details,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function copyErrorText(report) {
  const text = copyableError(report);
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error('当前环境不支持剪贴板写入');
}

/** 创建独立错误中心实例（每个窗口或独立插件拥有各自内存历史）。 */
export function createErrorCenter() {
  const remainingById = new Map();
  const listeners = new Set();
  let state = {
    reports: [],
    historyOpen: false,
    historyTarget: null,
    notices: new Map(),
  };

  function emit() {
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // 单个订阅方异常不能阻断其他监听者。
      }
    }
  }

  function setState(updater) {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    if (!patch) return;
    state = { ...state, ...patch };
    emit();
  }

  function trimNotices(entries) {
    return new Map(entries.slice(-MAX_NOTICES));
  }

  function setNotice(identity, noticeState) {
    setState(({ notices }) => {
      const next = new Map(notices);
      next.delete(identity);
      next.set(identity, noticeState);
      return { notices: trimNotices([...next]) };
    });
  }

  function reportError(title, options = {}) {
    const timestamp = Date.now();
    const safeTitle = firstLine(title, '操作失败');
    const source = firstLine(options.source ?? '', '');
    const details = [
      options.description && redactErrorText(options.description),
      options.error !== undefined && errorDetails(options.error),
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, MAX_DETAILS_CHARS);
    const { reports, historyOpen } = state;
    const identity =
      typeof options.identity === 'string' && options.identity
        ? options.identity
        : undefined;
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
    const report = {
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

  function reportFailure(title, error, source = '', extra = {}) {
    return reportError(title, errorOptions(error, source, extra));
  }

  function dismissError(id) {
    remainingById.delete(id);
    setState(({ reports }) => ({
      reports: reports.map((report) =>
        report.id === id ? { ...report, visible: false } : report,
      ),
    }));
  }

  function ignoreError(id) {
    remainingById.delete(id);
    setState((current) => {
      const identity = current.reports.find(
        (report) => report.id === id,
      )?.identity;
      const next = current.reports.filter((report) => report.id !== id);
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

  function setErrorHistoryOpen(historyOpen, targetId) {
    if (historyOpen) remainingById.clear();
    setState(({ reports }) => ({
      historyOpen: Boolean(historyOpen) && reports.length > 0,
      historyTarget:
        historyOpen && targetId !== undefined ? { id: targetId } : null,
      ...(historyOpen && {
        reports: reports.map((report) =>
          report.visible ? { ...report, visible: false } : report,
        ),
      }),
    }));
  }

  function reportErrorNotice(identity, title, options = {}) {
    if (!identity) return;
    if (state.notices.has(identity)) return;
    if (!state.reports.some((report) => report.identity === identity)) {
      reportError(title, { ...options, identity });
    }
    setNotice(identity, 'reported');
  }

  function dismissErrorNotice(identity) {
    if (!identity) return;
    const reportId = state.reports.find(
      (report) => report.identity === identity,
    )?.id;
    if (reportId) dismissError(reportId);
    if (state.notices.get(identity) !== 'dismissed') {
      setNotice(identity, 'dismissed');
    }
  }

  function resolveErrorNotice(identity) {
    if (!identity) return;
    if (
      state.notices.has(identity) ||
      state.reports.some((report) => report.identity === identity)
    ) {
      dismissErrorNotice(identity);
    }
  }

  function showErrorNoticeDetails(identity, title, options = {}) {
    const notice = identity ? state.notices.get(identity) : undefined;
    const reportId =
      (identity
        ? state.reports.find((report) => report.identity === identity)?.id
        : undefined) ??
      reportError(title, { ...options, identity, overlay: false });
    if (identity && !notice) setNotice(identity, 'reported');
    setErrorHistoryOpen(true, reportId);
    return reportId;
  }

  function elapseErrors(milliseconds, paused = new Set()) {
    if (milliseconds <= 0) return;
    const expired = new Set();
    for (const [id, remaining] of remainingById) {
      if (paused.has(id)) continue;
      if (remaining > milliseconds) {
        remainingById.set(id, remaining - milliseconds);
      } else {
        remainingById.delete(id);
        expired.add(id);
      }
    }
    if (expired.size) {
      setState(({ reports }) => ({
        reports: reports.map((report) =>
          expired.has(report.id) ? { ...report, visible: false } : report,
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
    reportFailure,
    dismissError,
    ignoreError,
    clearErrors,
    setErrorHistoryOpen,
    reportErrorNotice,
    dismissErrorNotice,
    resolveErrorNotice,
    showErrorNoticeDetails,
    elapseErrors,
    copyableError,
    copyErrorText,
  };
}

/** 监听来自子窗口（如桌面远程连接面板）转发的外部错误事件。 */
export function attachExternalErrorListener(center = getWindowErrorCenter()) {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return () => {};
  }
  const onEvent = (event) => {
    const detail = event?.detail;
    if (!detail || typeof detail !== 'object') return;
    const title = typeof detail.title === 'string' ? detail.title : '操作失败';
    const options = {
      source: typeof detail.source === 'string' ? detail.source : '',
      identity:
        typeof detail.identity === 'string' ? detail.identity : undefined,
      description: [detail.code, detail.details].filter(Boolean).join('\n\n'),
      overlay: detail.overlay !== false,
    };
    if (options.identity) {
      center.reportErrorNotice(options.identity, title, options);
    } else {
      center.reportError(title, options);
    }
  };
  window.addEventListener(EXTERNAL_ERROR_EVENT, onEvent);
  return () => {
    window.removeEventListener(EXTERNAL_ERROR_EVENT, onEvent);
  };
}

/** 获取当前 WebView 共享的唯一窗口级错误中心。 */
export function getWindowErrorCenter() {
  if (typeof globalThis === 'undefined') return createErrorCenter();
  if (!globalThis[WINDOW_KEY]) {
    const center = createErrorCenter();
    if (
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      attachExternalErrorListener(center);
    }
    globalThis[WINDOW_KEY] = center;
    if (
      typeof window !== 'undefined' &&
      typeof window.dispatchEvent === 'function' &&
      typeof Event === 'function'
    ) {
      window.dispatchEvent(new Event('wingmate:error-center-ready'));
    }
  }
  return globalThis[WINDOW_KEY];
}

export {
  AUTO_DISMISS_MS,
  DEDUPE_WINDOW_MS,
  EXTERNAL_ERROR_EVENT,
  MAX_HISTORY,
  MAX_NOTICES,
  MAX_VISIBLE,
};
