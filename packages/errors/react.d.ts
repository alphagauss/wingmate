import type { ComponentType, ReactNode } from 'react';
import type { ErrorCenter, ErrorCenterState, ErrorOptions } from './core.js';

export interface ErrorNoticeProps {
  identity?: string;
  title: string;
  options?: Omit<ErrorOptions, 'identity' | 'overlay'>;
  active?: boolean;
  visible?: boolean;
  mode?: 'inline' | 'overlay' | 'both';
  dismissible?: boolean;
  hasDetails?: boolean;
  center?: ErrorCenter;
  className?: string;
  children?: ReactNode;
}

export interface ErrorHistoryButtonProps {
  center?: ErrorCenter;
  wide?: boolean;
  compact?: boolean;
  className?: string;
}

export interface ErrorHostProps {
  center?: ErrorCenter;
  topOffset?: string;
  label?: string;
  container?: HTMLElement | null;
}

export function createErrorComponents(
  react: typeof import('react'),
  defaultCenter?: ErrorCenter,
): {
  useErrorStore<T>(
    selector: (state: ErrorCenterState) => T,
    center?: ErrorCenter,
  ): T;
  ErrorHost: ComponentType<ErrorHostProps>;
  ErrorHistoryButton: ComponentType<ErrorHistoryButtonProps>;
  ErrorNotice: ComponentType<ErrorNoticeProps>;
};
