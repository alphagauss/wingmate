import React, {
  Component,
  type ComponentPropsWithoutRef,
  createRef,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/** 异步加载态默认延迟显现阈值：快速返回直接呈现结果，避免短耗时 loading 闪烁。 */
export const LOADING_DELAY_MS = 300;

export type MotionPreset =
  | 'feedback'
  | 'popover'
  | 'popover-exit'
  | 'control'
  | 'surface'
  | 'exit';
export type MotionEasing = 'standard' | 'popover' | 'emphasized' | 'exit';

const MOTION_DURATIONS: Record<MotionPreset, number> = {
  feedback: 100,
  popover: 120,
  'popover-exit': 80,
  control: 160,
  surface: 200,
  exit: 120,
};

const MOTION_EASINGS: Record<MotionEasing, string> = {
  standard: 'cubic-bezier(0.4, 0, 0.2, 1)',
  popover: 'cubic-bezier(0.2, 0.9, 0.3, 1)',
  emphasized: 'cubic-bezier(0.16, 1, 0.3, 1)',
  exit: 'ease-in',
};

function parseCssDurationMs(raw: string, fallback: number): number {
  const match = /^([0-9]*\.?[0-9]+)(ms|s)$/.exec(raw.trim());
  if (!match) return fallback;
  return Number(match[1]) * (match[2] === 's' ? 1000 : 1);
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(REDUCED_MOTION_QUERY).matches
  );
}

export function readMotionDurationMs(preset: MotionPreset = 'control'): number {
  if (prefersReducedMotion()) return 0;
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof window.getComputedStyle !== 'function'
  ) {
    return MOTION_DURATIONS[preset];
  }
  const raw = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue(`--wm-duration-${preset}`);
  return parseCssDurationMs(raw, MOTION_DURATIONS[preset]);
}

export function readMotionEasing(kind: MotionEasing = 'emphasized'): string {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof window.getComputedStyle !== 'function'
  ) {
    return MOTION_EASINGS[kind];
  }
  return (
    window
      .getComputedStyle(document.documentElement)
      .getPropertyValue(`--wm-ease-${kind}`)
      .trim() || MOTION_EASINGS[kind]
  );
}

const visibilityCounts = new WeakMap<
  Document,
  { count: number; sync: () => void }
>();

/** 引用计数同步 html[data-wm-motion-hidden]，后台隐藏时暂停持续循环动画。 */
export function installMotionVisibility(
  doc: Document | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
): () => void {
  if (!doc?.documentElement) return () => {};
  let entry = visibilityCounts.get(doc);
  if (!entry) {
    const sync = () => {
      doc.documentElement.toggleAttribute(
        'data-wm-motion-hidden',
        Boolean(doc.hidden),
      );
    };
    entry = { count: 0, sync };
    doc.addEventListener('visibilitychange', sync);
    sync();
    visibilityCounts.set(doc, entry);
  }
  entry.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = visibilityCounts.get(doc);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      doc.removeEventListener('visibilitychange', current.sync);
      doc.documentElement.removeAttribute('data-wm-motion-hidden');
      visibilityCounts.delete(doc);
    }
  };
}

export function useMotionVisibility() {
  useEffect(() => installMotionVisibility(), []);
}

/**
 * 异步加载防闪烁延迟钩子：pending 持续超过 delayMs 后才显示加载态；
 * 一旦 pending 变为 false，同一渲染帧立即返回 false，不做人为最短展示时长拖延。
 */
export function useDelayedPending(
  pending: boolean,
  delayMs = LOADING_DELAY_MS,
): boolean {
  const [visible, setVisible] = useState(() =>
    Boolean(pending && delayMs <= 0),
  );
  useEffect(() => {
    if (!pending) {
      setVisible(false);
      return undefined;
    }
    if (delayMs <= 0) {
      setVisible(true);
      return undefined;
    }
    setVisible(false);
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [pending, delayMs]);
  return Boolean(pending && visible);
}

/** 可取消的一次性播放会话，结束/隐藏/减动效/卸载时自动清理临时样式与监听。 */
export class Motion {
  private animations: Animation[] = [];
  private restores: Array<() => void> = [];
  private ended = false;
  private query =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(REDUCED_MOTION_QUERY)
      : null;
  private options: KeyframeAnimationOptions;

  constructor(
    private complete: () => void = () => {},
    preset: MotionPreset = 'control',
    easing: MotionEasing = 'emphasized',
  ) {
    this.options = {
      duration: readMotionDurationMs(preset),
      easing: readMotionEasing(easing),
      fill: 'both',
    };
  }

  animate(element: HTMLElement, frames: Keyframe[]) {
    if (
      !this.ended &&
      Number(this.options.duration) > 0 &&
      typeof element.animate === 'function'
    ) {
      this.animations.push(element.animate(frames, this.options));
    }
  }

  style(element: HTMLElement, property: string, value: string) {
    const previous = element.style.getPropertyValue(property);
    const priority = element.style.getPropertyPriority(property);
    element.style.setProperty(property, value);
    this.cleanup(() => {
      if (previous) element.style.setProperty(property, previous, priority);
      else element.style.removeProperty(property);
    });
  }

  cleanup(restore: () => void) {
    this.restores.push(restore);
  }

  get hasAnimations(): boolean {
    return this.animations.length > 0;
  }

  start() {
    if (!this.animations.length) {
      this.finish();
      return;
    }
    const reduce = () => {
      if (this.query?.matches) this.finish();
    };
    const hide = () => {
      if (typeof document !== 'undefined' && document.hidden) this.finish();
    };
    this.query?.addEventListener('change', reduce);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', hide);
    }
    this.cleanup(() => {
      this.query?.removeEventListener('change', reduce);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', hide);
      }
    });
    for (const animation of this.animations) {
      animation.oncancel = () => this.finish();
    }
    this.animations[0].onfinish = () => this.finish();
    if (
      this.query?.matches ||
      (typeof document !== 'undefined' && document.hidden)
    ) {
      this.finish();
    }
  }

  finish(notify = true) {
    if (this.ended) return;
    this.ended = true;
    for (const animation of this.animations) {
      animation.onfinish = null;
      animation.oncancel = null;
      animation.cancel();
    }
    for (let i = this.restores.length - 1; i >= 0; i -= 1) {
      this.restores[i]();
    }
    this.animations = [];
    this.restores = [];
    if (notify) this.complete();
  }
}

type Box = { left: number; top: number; width: number; height: number };

function isScrollableOverflow(value: string): boolean {
  return value === 'auto' || value === 'scroll' || value === 'overlay';
}

function findScrollContainer(element: Element | null): HTMLElement | null {
  if (!element) return null;
  const marked = element.closest<HTMLElement>('[data-scroll-viewport]');
  if (marked) return marked;
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
    return null;
  }
  let current = element.parentElement;
  while (current && current !== element.ownerDocument?.documentElement) {
    const style = getComputedStyle(current);
    if (
      isScrollableOverflow(style.overflowY) ||
      isScrollableOverflow(style.overflowX)
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function readScrollViewportBounds(element: Element | null) {
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 0;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 0;
  const scroll = findScrollContainer(element);
  const scrollRect = scroll?.getBoundingClientRect();
  if (!scroll || !scrollRect) {
    return { top: 0, bottom: viewportHeight, left: 0, right: viewportWidth };
  }
  const clientTop = typeof scroll.clientTop === 'number' ? scroll.clientTop : 0;
  const clientLeft =
    typeof scroll.clientLeft === 'number' ? scroll.clientLeft : 0;
  const clientHeight =
    typeof scroll.clientHeight === 'number'
      ? scroll.clientHeight
      : scrollRect.height;
  const clientWidth =
    typeof scroll.clientWidth === 'number'
      ? scroll.clientWidth
      : scrollRect.width;
  return {
    top: Math.max(0, scrollRect.top + clientTop),
    bottom: Math.min(viewportHeight, scrollRect.top + clientTop + clientHeight),
    left: Math.max(0, scrollRect.left + clientLeft),
    right: Math.min(viewportWidth, scrollRect.left + clientLeft + clientWidth),
  };
}

function isAncestorScrollTarget(
  target: EventTarget | null,
  element: Element | null,
): boolean {
  if (!target || !element) return false;
  if (target === window || target === document) return true;
  return (
    target instanceof Node && target !== element && target.contains(element)
  );
}

function readScrollOffsets(element: Element | null): [number, number] {
  const scroll = findScrollContainer(element);
  if (scroll) {
    return [
      typeof scroll.scrollLeft === 'number' ? scroll.scrollLeft : 0,
      typeof scroll.scrollTop === 'number' ? scroll.scrollTop : 0,
    ];
  }
  return [
    typeof window !== 'undefined' ? window.scrollX : 0,
    typeof window !== 'undefined' ? window.scrollY : 0,
  ];
}

function parsePair(raw: string, fallback: number): [number, number] {
  if (!raw || raw === 'none') return [fallback, fallback];
  const parts = raw.trim().split(/\s+/);
  const first = Number.parseFloat(parts[0]);
  const second = parts.length > 1 ? Number.parseFloat(parts[1]) : first;
  return [
    Number.isFinite(first) ? first : fallback,
    Number.isFinite(second) ? second : fallback,
  ];
}

class LayoutMotion {
  private elements = new Set<HTMLElement>();
  private boxes = new Map<HTMLElement, Box>();
  private root: HTMLElement | null = null;
  private observer: ResizeObserver | null = null;
  private motion: Motion | null = null;
  private frame: number | null = null;
  private width = 0;
  private scrollLeft = 0;
  private scrollTop = 0;

  constructor(private resetOnWidthChange = false) {}

  register = (element: HTMLElement) => {
    this.elements.add(element);
    this.observer?.observe(element, { box: 'border-box' });
    this.schedule();
    return () => {
      this.elements.delete(element);
      this.observer?.unobserve(element);
      this.schedule();
    };
  };

  private measure(): Map<HTMLElement, Box> {
    const boxes = new Map<HTMLElement, Box>();
    const root = this.root;
    if (!root || (root.getClientRects && !root.getClientRects().length)) {
      return boxes;
    }
    for (const element of this.elements) {
      if (!element.getClientRects().length) continue;
      let left = 0;
      let top = 0;
      for (
        let current: HTMLElement | null = element;
        current && current !== root && root.contains(current);
        current = current.offsetParent as HTMLElement | null
      ) {
        left += current.offsetLeft;
        top += current.offsetTop;
      }
      boxes.set(element, {
        left,
        top,
        width: element.offsetWidth,
        height: element.offsetHeight,
      });
    }
    return boxes;
  }

  schedule() {
    if (this.root && this.frame === null) {
      this.frame = requestAnimationFrame(() => {
        this.frame = null;
        this.update();
      });
    }
  }

  private reset = () => {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.motion?.finish();
    this.motion = null;
    this.boxes = this.measure();
    this.width = this.root?.clientWidth ?? 0;
    const [scrollLeft, scrollTop] = this.root
      ? readScrollOffsets(this.root)
      : [0, 0];
    this.scrollLeft = scrollLeft;
    this.scrollTop = scrollTop;
  };

  private update = () => {
    const root = this.root;
    if (!root) return;
    const [scrollLeft, scrollTop] = readScrollOffsets(root);
    if (
      document.hidden ||
      (this.resetOnWidthChange && this.width !== root.clientWidth) ||
      Math.abs(scrollLeft - this.scrollLeft) >= 0.5 ||
      Math.abs(scrollTop - this.scrollTop) >= 0.5
    ) {
      this.reset();
      return;
    }
    const next = this.measure();
    if (
      next.size === this.boxes.size &&
      [...next].every(([element, box]) => {
        const old = this.boxes.get(element);
        return (
          old &&
          old.left === box.left &&
          old.top === box.top &&
          old.width === box.width &&
          old.height === box.height
        );
      })
    ) {
      return;
    }
    const origin = root.getBoundingClientRect();
    const { top, bottom, right } = readScrollViewportBounds(root);
    const changes: Array<{
      element: HTMLElement;
      box: Box;
      fromX: number;
      fromY: number;
      toY: number;
    }> = [];
    for (const [element, box] of next) {
      const old = this.boxes.get(element);
      if (!old) continue;
      const [x, y] = parsePair(getComputedStyle(element).translate, 0);
      const oldTop = origin.top + old.top + y;
      const newTop = origin.top + box.top;
      if (
        Math.min(oldTop, newTop) >= bottom ||
        Math.max(oldTop + old.height, newTop + box.height) <= top
      ) {
        continue;
      }
      const edge = top - Math.max(old.height, box.height);
      changes.push({
        element,
        box,
        fromX: old.left + x - box.left,
        fromY: Math.max(edge, Math.min(bottom, oldTop)) - newTop,
        toY: Math.max(edge, Math.min(bottom, newTop)) - newTop,
      });
    }
    this.motion?.finish();
    this.boxes = next;
    const rootWidth = root.clientWidth;
    const rootHeight = root.clientHeight;
    this.width = rootWidth;
    const motion = new Motion(() => {
      this.motion = null;
    });
    this.motion = motion;
    let clipsY = false;
    let clipsX = false;
    for (const { element, box, fromX, fromY, toY } of changes) {
      if (Math.abs(fromX) >= 0.5 || Math.abs(fromY - toY) >= 0.5) {
        motion.animate(element, [
          { translate: `${fromX}px ${fromY}px` },
          { translate: `0px ${toY}px` },
        ]);
        const maxY = Math.max(fromY, toY);
        const visualBottom = origin.top + box.top + box.height + maxY;
        if (
          maxY > 0.5 &&
          Number.isFinite(rootHeight) &&
          box.top + box.height + maxY > rootHeight - 0.5 &&
          Number.isFinite(bottom) &&
          visualBottom > bottom - 0.5
        ) {
          clipsY = true;
        }
        const maxX = Math.max(fromX, 0);
        const visualRight = origin.left + box.left + box.width + maxX;
        if (
          maxX > 0.5 &&
          Number.isFinite(rootWidth) &&
          box.left + box.width + maxX > rootWidth - 0.5 &&
          Number.isFinite(right) &&
          visualRight > right - 0.5
        ) {
          clipsX = true;
        }
      }
    }
    if (motion.hasAnimations) {
      if (clipsY) motion.style(root, 'overflow-y', 'clip');
      if (clipsX) motion.style(root, 'overflow-x', 'clip');
    }
    motion.start();
  };

  private onScroll = (event: Event) => {
    if (isAncestorScrollTarget(event.target, this.root)) this.reset();
  };

  connect(root: HTMLElement) {
    this.root = root;
    this.reset();
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(this.update);
      this.observer.observe(root);
      for (const element of this.elements) {
        this.observer.observe(element, { box: 'border-box' });
      }
    }
    window.addEventListener('scroll', this.onScroll, true);
    window.addEventListener('resize', this.reset);
    document.addEventListener('visibilitychange', this.reset);
    return () => {
      this.observer?.disconnect();
      this.observer = null;
      window.removeEventListener('scroll', this.onScroll, true);
      window.removeEventListener('resize', this.reset);
      document.removeEventListener('visibilitychange', this.reset);
      this.reset();
      this.root = null;
      this.boxes.clear();
    };
  }
}

/** 自动衔接直接子项的横纵向布局补位。 */
export function LayoutFlow({
  active = true,
  resetOnWidthChange = false,
  resetKey,
  className = '',
  children,
  ...props
}: ComponentPropsWithoutRef<'div'> & {
  active?: boolean;
  resetOnWidthChange?: boolean;
  resetKey?: string | number | boolean | null;
}) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!active || !root.current) return undefined;
    const element = root.current;
    const layout = new LayoutMotion(resetOnWidthChange);
    const registrations = new Map<HTMLElement, () => void>();
    const sync = () => {
      const next = new Set(
        [...element.children].filter(
          (child): child is HTMLElement =>
            child instanceof HTMLElement &&
            child.getAttribute('aria-hidden') !== 'true',
        ),
      );
      for (const [child, unregister] of registrations) {
        if (!next.has(child)) {
          unregister();
          registrations.delete(child);
        }
      }
      for (const child of next) {
        if (!registrations.has(child)) {
          registrations.set(child, layout.register(child));
        }
      }
      layout.schedule();
    };
    sync();
    const disconnect = layout.connect(element);
    const observer =
      typeof MutationObserver === 'function'
        ? new MutationObserver(sync)
        : null;
    observer?.observe(element, { childList: true });
    return () => {
      observer?.disconnect();
      disconnect();
      for (const unregister of registrations.values()) unregister();
    };
  }, [active, resetOnWidthChange, resetKey]);
  return (
    <div
      {...props}
      ref={root}
      className={className ? `wm-layout-scope ${className}` : 'wm-layout-scope'}
    >
      {children}
    </div>
  );
}

type RevealProps = {
  open: boolean;
  active?: boolean;
  className?: string;
  children: ReactNode;
};

type RevealState = { present: boolean; lastChildren: ReactNode };
type RevealSnapshot = { height: number; contentHeight: number };

/** 局部折叠内容的有界裁剪揭示，布局边界一次提交真实尺寸，仅视口与内容做反向 translate。 */
export class ContentReveal extends Component<
  RevealProps,
  RevealState,
  RevealSnapshot | null
> {
  state: RevealState = {
    present: this.props.open,
    lastChildren: this.props.open ? this.props.children : null,
  };
  private shell = createRef<HTMLDivElement>();
  private viewport = createRef<HTMLDivElement>();
  private content = createRef<HTMLDivElement>();
  private motion: Motion | null = null;

  static getDerivedStateFromProps(props: RevealProps, state: RevealState) {
    return props.open &&
      (!state.present || state.lastChildren !== props.children)
      ? { present: true, lastChildren: props.children }
      : null;
  }

  getSnapshotBeforeUpdate(previous: RevealProps): RevealSnapshot | null {
    const prevActive = previous.active !== false;
    const nextActive = this.props.active !== false;
    if (!prevActive || !nextActive || previous.open === this.props.open) {
      return null;
    }
    const shell = this.shell.current;
    const viewport = this.viewport.current;
    const content = this.content.current;
    if (!shell || !viewport || !content || !shell.getClientRects().length) {
      return null;
    }
    const rect = content.getBoundingClientRect();
    return {
      height: this.motion
        ? Math.max(0, viewport.getBoundingClientRect().bottom - rect.top)
        : previous.open
          ? shell.getBoundingClientRect().height
          : 0,
      contentHeight: rect.height,
    };
  }

  componentDidUpdate(
    _previous: RevealProps,
    _state: RevealState,
    snapshot: RevealSnapshot | null,
  ) {
    if (this.props.active === false) {
      if (this.motion) this.motion.finish();
      else if (!this.props.open && this.state.present) {
        this.setState({ present: false, lastChildren: null });
      }
      return;
    }
    if (!snapshot) {
      if (!this.props.open && !this.motion && this.state.present) {
        this.setState({ present: false, lastChildren: null });
      }
      return;
    }
    this.motion?.finish(false);
    const shell = this.shell.current;
    const viewport = this.viewport.current;
    const content = this.content.current;
    if (!shell || !viewport || !content) return;

    shell.style.height = this.props.open ? '' : '0px';
    const height = content.getBoundingClientRect().height;
    const width = shell.getBoundingClientRect().width;
    const toHeight = this.props.open ? height : 0;
    const bottom = readScrollViewportBounds(shell).bottom;
    const visibleHeight = Math.min(
      Math.max(snapshot.contentHeight, height),
      Math.max(0, bottom - shell.getBoundingClientRect().top),
    );
    const motion = new Motion(() => {
      this.motion = null;
      if (!this.props.open && this.state.present) {
        this.setState({ present: false, lastChildren: null });
      }
    });
    this.motion = motion;
    motion.style(shell, 'height', `${toHeight}px`);
    motion.style(shell, 'overflow', 'visible');
    motion.style(viewport, 'position', 'absolute');
    motion.style(viewport, 'width', '100%');
    motion.style(viewport, 'overflow', 'hidden');
    const from = Math.min(snapshot.height, visibleHeight);
    const to = Math.min(toHeight, visibleHeight);
    if (Math.abs(from - to) >= 0.5 && visibleHeight > 0) {
      motion.style(viewport, 'height', `${visibleHeight}px`);
      motion.animate(viewport, [
        { translate: `0 ${from - visibleHeight}px` },
        { translate: `0 ${to - visibleHeight}px` },
      ]);
      motion.animate(content, [
        { translate: `0 ${visibleHeight - from}px` },
        { translate: `0 ${visibleHeight - to}px` },
      ]);
    }
    const finish = () => motion.finish();
    const onScroll = (event: Event) => {
      if (isAncestorScrollTarget(event.target, shell)) finish();
    };
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (
              Math.abs(shell.getBoundingClientRect().width - width) >= 0.5 ||
              Math.abs(content.getBoundingClientRect().height - height) >= 0.5
            ) {
              finish();
            }
          })
        : null;
    observer?.observe(shell);
    observer?.observe(content);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', finish);
    motion.cleanup(() => {
      observer?.disconnect();
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', finish);
    });
    motion.start();
  }

  componentWillUnmount() {
    this.motion?.finish(false);
  }

  render() {
    const { open, children, className = '' } = this.props;
    return (
      <div
        ref={this.shell}
        data-state={open ? 'open' : 'closed'}
        aria-hidden={!open || undefined}
        inert={!open}
        className={
          className ? `wm-reveal-shell ${className}` : 'wm-reveal-shell'
        }
        style={open ? undefined : { height: 0 }}
      >
        <div ref={this.viewport} className="wm-reveal-viewport">
          <div ref={this.content} className="wm-reveal-content">
            {open
              ? children
              : this.state.present
                ? this.state.lastChildren
                : null}
          </div>
        </div>
      </div>
    );
  }
}
