declare module '*.css' {
  const css: string;
  export default css;
}
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type {
    ButtonHTMLAttributes,
    ComponentType,
    HTMLAttributes,
    InputHTMLAttributes,
    ReactNode,
  } from 'react';
  export const AnimatedRows: ComponentType<
    HTMLAttributes<HTMLDivElement> & {
      rowKeys: readonly string[];
      children: ReactNode;
    }
  >;
  export const Button: ComponentType<
    ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: 'primary' | 'outline' | 'ghost';
      size?: 'md' | 'sm';
      icon?: ReactNode;
    }
  >;
  export const Input: ComponentType<
    InputHTMLAttributes<HTMLInputElement> & { icon?: ReactNode }
  >;
  export const MenuItemButton: ComponentType<{
    icon?: ReactNode;
    onSelect(): void;
    children: ReactNode;
  }>;
  export const PathLabel: ComponentType<{
    path: string;
    className?: string;
  }>;
  export const StateDot: ComponentType<{
    state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle';
  }>;
  export const Tag: ComponentType<{
    tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'outline';
    children: ReactNode;
  }>;
  export const Modal: ComponentType<{
    open: boolean;
    onClose(): void;
    title: string;
    tone?: 'warning';
    closeLabel: string;
    description?: string;
    className?: string;
    contentClassName?: string;
    footer?: ReactNode;
    children?: ReactNode;
  }>;
}
