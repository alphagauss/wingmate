import type { ErrorCenter } from './core.js';

export interface MountErrorHostOptions {
  center?: ErrorCenter;
  container?: HTMLElement | null;
  topOffset?: string;
  label?: string;
}

export interface MountErrorHistoryButtonOptions {
  center?: ErrorCenter;
  className?: string;
  compact?: boolean;
  wide?: boolean;
  prepend?: boolean;
}

export interface InlineErrorNoticeOptions {
  center?: ErrorCenter | null;
  source?: string;
  className?: string;
  dismissible?: boolean;
}

export interface InlineErrorNoticeController {
  element: HTMLElement;
  show(
    error: unknown,
    meta?: { title?: string; source?: string; identity?: string },
  ): void;
  clear(): void;
  destroy(): void;
}

export function mountErrorHost(options?: MountErrorHostOptions): () => void;
export function mountErrorHistoryButton(
  container: HTMLElement | null,
  options?: MountErrorHistoryButtonOptions,
): () => void;
export function createInlineErrorNotice(
  container: HTMLElement,
  options?: InlineErrorNoticeOptions,
): InlineErrorNoticeController;
