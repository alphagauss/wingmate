export declare const REDUCED_MOTION_QUERY: '(prefers-reduced-motion: reduce)';
export declare const LOADING_DELAY_MS: 300;

export type MotionPreset =
  | 'feedback'
  | 'popover'
  | 'popover-exit'
  | 'control'
  | 'surface'
  | 'exit';
export type MotionEasing = 'standard' | 'popover' | 'emphasized' | 'exit';

export declare const MOTION_DURATIONS: Readonly<Record<MotionPreset, number>>;
export declare const MOTION_EASINGS: Readonly<Record<MotionEasing, string>>;

export declare function parseCssDurationMs(
  raw: string | null | undefined,
  fallback: number,
): number;

export declare function prefersReducedMotion(win?: Window): boolean;

export declare function readMotionDurationMs(
  preset?: MotionPreset,
  win?: Window,
  doc?: Document,
): number;

export declare function readMotionEasing(
  kind?: MotionEasing,
  win?: Window,
  doc?: Document,
): string;

export declare function installMotionVisibility(doc?: Document): () => void;

export declare function findScrollContainer(
  element: Element | null | undefined,
  win?: Window,
): HTMLElement | null;

export declare function readScrollViewportBottom(
  element: Element | null | undefined,
  win?: Window,
): number;

export declare class Motion {
  constructor(
    complete?: () => void,
    preset?: MotionPreset,
    easing?: MotionEasing,
    env?: { window?: Window; document?: Document },
  );
  animate(element: HTMLElement, frames: Keyframe[]): void;
  style(element: HTMLElement, property: string, value: string): void;
  cleanup(restore: () => void): void;
  start(): void;
  finish(notify?: boolean): void;
}

export declare function parseTranslateValues(
  raw: string | null | undefined,
): [number, number];

export declare function parseScaleValues(
  raw: string | null | undefined,
): [number, number];

export interface LayoutMotionOptions {
  resetOnWidthChange?: boolean;
  preset?: MotionPreset;
  easing?: MotionEasing;
}

export declare class LayoutMotion {
  constructor(options?: LayoutMotionOptions);
  register: (element: HTMLElement) => () => void;
  measure(): Map<
    HTMLElement,
    { left: number; top: number; width: number; height: number }
  >;
  schedule(): void;
  reset: () => void;
  update: () => void;
  connect(root: HTMLElement): () => void;
}

export declare function attachLayoutFlow(
  root: HTMLElement,
  options?: LayoutMotionOptions,
): () => void;

export interface ContentRevealOptions {
  initialOpen?: boolean;
  toggleHidden?: boolean;
  preset?: MotionPreset;
  easing?: MotionEasing;
  onSettled?: (open: boolean) => void;
}

export interface ContentRevealController {
  setOpen(nextOpen: boolean, options?: { instant?: boolean }): void;
  isOpen(): boolean;
  destroy(): void;
}

export declare function createContentReveal(
  shell: HTMLElement,
  viewport: HTMLElement,
  content: HTMLElement,
  options?: ContentRevealOptions,
): ContentRevealController;

export declare function animatePopoverEnter(
  element: HTMLElement,
  options?: {
    offsetY?: number;
    scale?: number;
    fromOpacity?: number;
    preset?: MotionPreset;
    easing?: MotionEasing;
  },
): Animation | null;

export declare function animatePopoverExit(
  element: HTMLElement,
  options?: {
    offsetY?: number;
    scale?: number;
    preset?: MotionPreset;
    easing?: MotionEasing;
  },
): Animation | null;

export declare function animateSurfaceExit(
  element: HTMLElement,
  options?: {
    offsetY?: number;
    scale?: number;
    preset?: MotionPreset;
    easing?: MotionEasing;
  },
): Animation | null;

export interface TabIndicatorOptions {
  indicator?: HTMLElement;
  className?: string;
  activeSelector?: string;
  insetX?: number;
  matchBlock?: boolean;
  preset?: MotionPreset;
  easing?: MotionEasing;
}

export interface TabIndicatorController {
  sync(options?: { animate?: boolean }): void;
  destroy(): void;
}

export declare function attachTabIndicator(
  container: HTMLElement,
  options?: TabIndicatorOptions,
): TabIndicatorController;
