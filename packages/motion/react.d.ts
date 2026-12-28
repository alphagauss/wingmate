import type * as React from 'react';

export interface LayoutGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  active?: boolean;
  children?: React.ReactNode;
}

export interface LayoutFlowProps extends React.HTMLAttributes<HTMLDivElement> {
  active?: boolean;
  resetOnWidthChange?: boolean;
  resetKey?: string | number | boolean | null;
  children?: React.ReactNode;
}

export interface LayoutItemProps extends React.HTMLAttributes<HTMLDivElement> {
  children?: React.ReactNode;
}

export interface ContentRevealProps {
  open: boolean;
  active?: boolean;
  transitionKey?: string | null;
  className?: string;
  children?: React.ReactNode;
}

export interface MotionComponents {
  LayoutGroup: React.ComponentType<LayoutGroupProps>;
  LayoutFlow: React.ComponentType<LayoutFlowProps>;
  LayoutItem: React.ComponentType<LayoutItemProps>;
  ContentReveal: React.ComponentType<ContentRevealProps>;
  useLayoutRegistration: () =>
    | ((element: HTMLElement) => () => void)
    | undefined;
  useMotionVisibility: () => void;
  useDelayedPending: (pending: boolean, delayMs?: number) => boolean;
}

export declare function createMotionComponents(
  react: typeof React,
): MotionComponents;
