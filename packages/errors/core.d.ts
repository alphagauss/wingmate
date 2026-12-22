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

export class RequestError extends Error {
  readonly code: string;
  readonly problem: ErrorInfo;
  readonly status: number | null;
  readonly cause: { message: string };
  constructor(problem: ErrorInfo | unknown, status?: number | null);
}

export interface ErrorCenter {
  getState(): ErrorCenterState;
  subscribe(listener: (state: ErrorCenterState) => void): () => void;
  reportError(title: string, options?: ErrorOptions): string;
  reportFailure(
    title: string,
    error: unknown,
    source?: string,
    extra?: Omit<ErrorOptions, 'error' | 'description' | 'source'>,
  ): string;
  dismissError(id: string): void;
  ignoreError(id: string): void;
  clearErrors(): void;
  setErrorHistoryOpen(historyOpen: boolean, targetId?: string): void;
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
  elapseErrors(milliseconds: number, paused?: ReadonlySet<string>): void;
  copyableError(report: ErrorReport): string;
  copyErrorText(report: ErrorReport): Promise<void>;
}

export function redactErrorText(value: string): string;
export function errorDetails(value: unknown): string;
export function normalizeError(error: unknown): ErrorInfo;
export function errorOptions(
  error: unknown,
  source?: string,
  extra?: Partial<ErrorOptions>,
): ErrorOptions;
export function parseResponseError(
  response: Response,
  fallbackMessage?: string,
): Promise<RequestError>;
export function parseJsonResponse<T = unknown>(
  response: Response,
  fallbackMessage?: string,
): Promise<T>;
export function copyableError(report: ErrorReport): string;
export function copyErrorText(report: ErrorReport): Promise<void>;
export function createErrorCenter(): ErrorCenter;
export function attachExternalErrorListener(center?: ErrorCenter): () => void;
export function getWindowErrorCenter(): ErrorCenter;

export const AUTO_DISMISS_MS: number;
export const DEDUPE_WINDOW_MS: number;
export const EXTERNAL_ERROR_EVENT: string;
export const MAX_HISTORY: number;
export const MAX_NOTICES: number;
export const MAX_VISIBLE: number;
