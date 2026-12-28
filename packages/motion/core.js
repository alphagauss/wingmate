/** Wingmate 统一动效核心：语义 Token 读取、可取消播放会话、横纵向布局平滑补位与有界裁剪揭示。 */

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/** 异步加载态默认延迟显现阈值：快速返回直接呈现结果，避免短耗时 loading 闪烁。 */
export const LOADING_DELAY_MS = 300;

export const MOTION_DURATIONS = Object.freeze({
  feedback: 100,
  popover: 120,
  'popover-exit': 80,
  control: 160,
  surface: 200,
  exit: 120,
});

export const MOTION_EASINGS = Object.freeze({
  standard: 'cubic-bezier(0.4, 0, 0.2, 1)',
  popover: 'cubic-bezier(0.2, 0.9, 0.3, 1)',
  emphasized: 'cubic-bezier(0.16, 1, 0.3, 1)',
  exit: 'ease-in',
});

export function parseCssDurationMs(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const match = /^([0-9]*\.?[0-9]+)(ms|s)$/.exec(raw.trim());
  if (!match) return fallback;
  return Number(match[1]) * (match[2] === 's' ? 1000 : 1);
}

export function prefersReducedMotion(win = globalThis.window) {
  return Boolean(
    win &&
      typeof win.matchMedia === 'function' &&
      win.matchMedia(REDUCED_MOTION_QUERY).matches,
  );
}

export function readMotionDurationMs(
  preset = 'control',
  win = globalThis.window,
  doc = globalThis.document,
) {
  const fallback = MOTION_DURATIONS[preset] ?? MOTION_DURATIONS.control;
  if (prefersReducedMotion(win)) return 0;
  if (
    !win ||
    !doc?.documentElement ||
    typeof win.getComputedStyle !== 'function'
  )
    return fallback;
  const raw = win
    .getComputedStyle(doc.documentElement)
    .getPropertyValue(`--wm-duration-${preset}`);
  return parseCssDurationMs(raw, fallback);
}

export function readMotionEasing(
  kind = 'emphasized',
  win = globalThis.window,
  doc = globalThis.document,
) {
  const fallback = MOTION_EASINGS[kind] ?? MOTION_EASINGS.emphasized;
  if (
    !win ||
    !doc?.documentElement ||
    typeof win.getComputedStyle !== 'function'
  )
    return fallback;
  const raw = win
    .getComputedStyle(doc.documentElement)
    .getPropertyValue(`--wm-ease-${kind}`)
    .trim();
  return raw || fallback;
}

const visibilityRegistry = new WeakMap();

/** 引用计数维护 html[data-wm-motion-hidden]，切入后台时暂停持续循环动画。 */
export function installMotionVisibility(doc = globalThis.document) {
  if (!doc?.documentElement) return () => {};
  let entry = visibilityRegistry.get(doc);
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
    visibilityRegistry.set(doc, entry);
  }
  entry.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = visibilityRegistry.get(doc);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      doc.removeEventListener('visibilitychange', current.sync);
      doc.documentElement.removeAttribute('data-wm-motion-hidden');
      visibilityRegistry.delete(doc);
    }
  };
}

function isScrollableOverflow(value) {
  return value === 'auto' || value === 'scroll' || value === 'overlay';
}

/** 查找最近滚动容器：优先显式标记的 [data-scroll-viewport]，否则向上查找实际滚动祖先。 */
export function findScrollContainer(element, win = globalThis.window) {
  if (!element) return null;
  const marked = element.closest?.('[data-scroll-viewport]');
  if (marked) return marked;
  if (!win || typeof win.getComputedStyle !== 'function') return null;
  let current = element.parentElement;
  while (current && current !== element.ownerDocument?.documentElement) {
    const style = win.getComputedStyle(current);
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

function readScrollViewportBounds(element, win = globalThis.window) {
  const viewportWidth = win?.innerWidth ?? 0;
  const viewportHeight = win?.innerHeight ?? 0;
  const scroll = findScrollContainer(element, win);
  const scrollRect = scroll?.getBoundingClientRect?.();
  if (!scrollRect) {
    return {
      top: 0,
      bottom: viewportHeight,
      left: 0,
      right: viewportWidth,
    };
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

function isAncestorScrollTarget(target, element) {
  if (!target || !element) return false;
  if (target === globalThis.window || target === globalThis.document) {
    return true;
  }
  return (
    target !== element &&
    typeof target.contains === 'function' &&
    target.contains(element)
  );
}

function readScrollOffsets(element, win = globalThis.window) {
  const scroll = findScrollContainer(element, win);
  if (scroll) {
    return [
      typeof scroll.scrollLeft === 'number' ? scroll.scrollLeft : 0,
      typeof scroll.scrollTop === 'number' ? scroll.scrollTop : 0,
    ];
  }
  return [win?.scrollX ?? 0, win?.scrollY ?? 0];
}

/** 读取最近滚动容器的内视口底边（不含下边框），避免边界 0.5px 误差触发滚动条。 */
export function readScrollViewportBottom(element, win = globalThis.window) {
  return readScrollViewportBounds(element, win).bottom;
}

function buildSurfaceTransform(offsetY, scale) {
  return scale !== 1
    ? `translateY(${offsetY}px) scale(${scale})`
    : `translateY(${offsetY}px)`;
}

/** 同一会话的动画同步结束；减动效、页面隐藏、取消或卸载时自动清理临时样式与监听。 */
export class Motion {
  constructor(
    complete = () => {},
    preset = 'control',
    easing = 'emphasized',
    env = {},
  ) {
    this.complete = complete;
    this.win = env.window ?? globalThis.window;
    this.doc = env.document ?? globalThis.document;
    this.animations = [];
    this.restores = [];
    this.ended = false;
    this.query =
      this.win && typeof this.win.matchMedia === 'function'
        ? this.win.matchMedia(REDUCED_MOTION_QUERY)
        : null;
    this.options = {
      duration: readMotionDurationMs(preset, this.win, this.doc),
      easing: readMotionEasing(easing, this.win, this.doc),
      fill: 'both',
    };
  }

  animate(element, frames) {
    if (
      !this.ended &&
      this.options.duration > 0 &&
      element &&
      typeof element.animate === 'function'
    ) {
      this.animations.push(element.animate(frames, this.options));
    }
  }

  style(element, property, value) {
    if (!element?.style) return;
    const previous = element.style.getPropertyValue(property);
    const priority = element.style.getPropertyPriority(property);
    element.style.setProperty(property, value);
    this.cleanup(() => {
      if (previous) element.style.setProperty(property, previous, priority);
      else element.style.removeProperty(property);
    });
  }

  cleanup(restore) {
    this.restores.push(restore);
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
      if (this.doc?.hidden) this.finish();
    };
    this.query?.addEventListener?.('change', reduce);
    this.doc?.addEventListener?.('visibilitychange', hide);
    this.cleanup(() => {
      this.query?.removeEventListener?.('change', reduce);
      this.doc?.removeEventListener?.('visibilitychange', hide);
    });
    for (const animation of this.animations) {
      animation.oncancel = () => this.finish();
    }
    this.animations[0].onfinish = () => this.finish();
    if (this.query?.matches || this.doc?.hidden) this.finish();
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

export function parseTranslateValues(raw) {
  if (!raw || raw === 'none') return [0, 0];
  const parts = raw.trim().split(/\s+/);
  return [Number.parseFloat(parts[0]) || 0, Number.parseFloat(parts[1]) || 0];
}

export function parseScaleValues(raw) {
  if (!raw || raw === 'none') return [1, 1];
  const parts = raw.trim().split(/\s+/);
  const sx = Number.parseFloat(parts[0]) || 1;
  const sy = parts.length > 1 ? Number.parseFloat(parts[1]) || 1 : sx;
  return [sx, sy];
}

/**
 * 卡片与横纵向局部排列共享的布局补位引擎：
 * 布局在状态边界一次提交真实坐标，只以合成层 translate（及可选独立背景层 scale）衔接位置。
 */
export class LayoutMotion {
  constructor(options = {}) {
    this.resetOnWidthChange = options.resetOnWidthChange ?? true;
    this.preset = options.preset ?? 'control';
    this.easing = options.easing ?? 'emphasized';
    this.elements = new Set();
    this.boxes = new Map();
    this.root = null;
    this.observer = null;
    this.motion = null;
    this.frame = null;
    this.width = 0;
    this.scrollLeft = 0;
    this.scrollTop = 0;
  }

  register = (element) => {
    if (!element) return () => {};
    this.elements.add(element);
    this.observer?.observe(element, { box: 'border-box' });
    this.schedule();
    return () => {
      this.elements.delete(element);
      this.observer?.unobserve(element);
      this.schedule();
    };
  };

  measure() {
    const boxes = new Map();
    const root = this.root;
    if (!root || (root.getClientRects && !root.getClientRects().length)) {
      return boxes;
    }
    for (const element of this.elements) {
      if (!element.getClientRects || !element.getClientRects().length) continue;
      let left = 0;
      let top = 0;
      // offset 不包含合成层 translate/scale，也不受页面滚动影响。
      for (
        let current = element;
        current && current !== root && root.contains(current);
        current = current.offsetParent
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

  reset = () => {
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

  update = () => {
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
    const bounds = readScrollViewportBounds(root);
    const { top, bottom, right } = bounds;

    // 先读取旧动画的实时视觉坐标，再取消会话；新布局已提交，旧坐标仍在 boxes 中。
    const changes = [];
    for (const [element, box] of next) {
      const old = this.boxes.get(element);
      if (!old) continue;
      const [x, y] = parseTranslateValues(getComputedStyle(element).translate);
      const candidate = element.querySelector(':scope > [data-layout-surface]');
      const surface = candidate?.getClientRects().length ? candidate : null;
      const [sx, sy] = surface
        ? parseScaleValues(getComputedStyle(surface).scale)
        : [1, 1];
      const oldTop = origin.top + old.top + y;
      const newTop = origin.top + box.top;
      const visible =
        Math.min(oldTop, newTop) < bottom &&
        Math.max(oldTop + old.height, newTop + box.height) > top;
      if (!visible) continue;

      const edge = top - Math.max(old.height, box.height);
      const fromY = Math.max(edge, Math.min(bottom, oldTop)) - newTop;
      const toY = Math.max(edge, Math.min(bottom, newTop)) - newTop;
      changes.push({
        element,
        box,
        surface,
        fromX: old.left + x - box.left,
        fromY,
        toY,
        scaleX: box.width > 0 ? (old.width * sx) / box.width : 1,
        scaleY: box.height > 0 ? (old.height * sy) / box.height : 1,
      });
    }

    this.motion?.finish();
    this.boxes = next;
    const rootWidth = root.clientWidth;
    const rootHeight = root.clientHeight;
    this.width = rootWidth;

    const motion = new Motion(
      () => {
        this.motion = null;
      },
      this.preset,
      this.easing,
    );
    this.motion = motion;

    let clipsY = false;
    let clipsX = false;
    for (const item of changes) {
      if (
        Math.abs(item.fromX) >= 0.5 ||
        Math.abs(item.fromY - item.toY) >= 0.5
      ) {
        motion.animate(item.element, [
          { translate: `${item.fromX}px ${item.fromY}px` },
          { translate: `0px ${item.toY}px` },
        ]);
        const maxY = Math.max(item.fromY, item.toY);
        const visualBottom = origin.top + item.box.top + item.box.height + maxY;
        if (
          maxY > 0.5 &&
          Number.isFinite(rootHeight) &&
          item.box.top + item.box.height + maxY > rootHeight - 0.5 &&
          Number.isFinite(bottom) &&
          visualBottom > bottom - 0.5
        ) {
          clipsY = true;
        }
        const maxX = Math.max(item.fromX, 0);
        const visualRight = origin.left + item.box.left + item.box.width + maxX;
        if (
          maxX > 0.5 &&
          Number.isFinite(rootWidth) &&
          item.box.left + item.box.width + maxX > rootWidth - 0.5 &&
          Number.isFinite(right) &&
          visualRight > right - 0.5
        ) {
          clipsX = true;
        }
      }
      if (
        item.surface &&
        Number.isFinite(item.scaleX) &&
        Number.isFinite(item.scaleY) &&
        (Math.abs(item.scaleX - 1) >= 0.001 ||
          Math.abs(item.scaleY - 1) >= 0.001)
      ) {
        motion.animate(item.surface, [
          { scale: `${item.scaleX} ${item.scaleY}` },
          { scale: '1 1' },
        ]);
      }
    }
    // 收缩补位时 translate 临时伸出作用域边界会撑大外层 overflow: auto 容器，
    // 仅在确实有动画播放时施加临时 overflow-*: clip（不建立滚动容器），结束后自动还原。
    if (motion.animations.length > 0) {
      if (clipsY) motion.style(root, 'overflow-y', 'clip');
      if (clipsX) motion.style(root, 'overflow-x', 'clip');
    }
    motion.start();
  };

  onScroll = (event) => {
    if (isAncestorScrollTarget(event?.target, this.root)) this.reset();
  };

  connect(root) {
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

/** 自动观察容器的直接子项增删、显隐与排列变化，平滑衔接横纵向补位。 */
export function attachLayoutFlow(root, options = {}) {
  if (!root) return () => {};
  const addedScopeClass = !root.classList.contains('wm-layout-scope');
  if (addedScopeClass) root.classList.add('wm-layout-scope');
  const layout = new LayoutMotion({
    resetOnWidthChange: options.resetOnWidthChange ?? false,
    preset: options.preset,
    easing: options.easing,
  });
  const registrations = new Map();
  const sync = () => {
    const next = new Set(
      [...root.children].filter(
        (child) =>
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
  const disconnect = layout.connect(root);
  const observer =
    typeof MutationObserver === 'function' ? new MutationObserver(sync) : null;
  observer?.observe(root, { childList: true });
  return () => {
    observer?.disconnect();
    disconnect();
    for (const unregister of registrations.values()) unregister();
    registrations.clear();
    if (addedScopeClass) root.classList.remove('wm-layout-scope');
  };
}

/**
 * 纯 DOM 有界裁剪揭示控制器：
 * 外框一次提交真实高度，视口与内容做反向合成层 translate，不逐帧修改 height/grid-template-rows。
 */
export function createContentReveal(shell, viewport, content, options = {}) {
  let open = Boolean(options.initialOpen);
  let motion = null;

  const applyStaticState = (isOpen) => {
    shell.dataset.state = isOpen ? 'open' : 'closed';
    shell.setAttribute('aria-hidden', String(!isOpen));
    shell.inert = !isOpen;
    shell.style.height = isOpen ? '' : '0px';
    if (options.toggleHidden) shell.hidden = !isOpen;
  };

  applyStaticState(open);

  const setOpen = (nextOpen, { instant = false } = {}) => {
    const targetOpen = Boolean(nextOpen);
    if (targetOpen === open && !motion) return;
    const prevOpen = open;
    open = targetOpen;

    if (instant || prefersReducedMotion() || document.hidden) {
      motion?.finish(false);
      motion = null;
      applyStaticState(targetOpen);
      options.onSettled?.(targetOpen);
      return;
    }

    if (options.toggleHidden && targetOpen) shell.hidden = false;

    const hasBox = shell.getClientRects && shell.getClientRects().length > 0;
    const contentRect = content.getBoundingClientRect();
    const prevHeight = motion
      ? Math.max(0, viewport.getBoundingClientRect().bottom - contentRect.top)
      : prevOpen
        ? shell.getBoundingClientRect().height
        : 0;
    const prevContentHeight = contentRect.height;

    motion?.finish(false);
    motion = null;

    shell.dataset.state = targetOpen ? 'open' : 'closed';
    shell.setAttribute('aria-hidden', String(!targetOpen));
    shell.inert = !targetOpen;
    shell.style.height = targetOpen ? '' : '0px';

    if (!hasBox) {
      if (!targetOpen && options.toggleHidden) shell.hidden = true;
      options.onSettled?.(targetOpen);
      return;
    }

    const height = content.getBoundingClientRect().height;
    const width = shell.getBoundingClientRect().width;
    const toHeight = targetOpen ? height : 0;
    const bottom = readScrollViewportBottom(shell);
    const visibleHeight = Math.min(
      Math.max(prevContentHeight, height),
      Math.max(0, bottom - shell.getBoundingClientRect().top),
    );

    const session = new Motion(
      () => {
        motion = null;
        if (!open && options.toggleHidden) shell.hidden = true;
        options.onSettled?.(open);
      },
      options.preset ?? 'control',
      options.easing ?? 'emphasized',
    );
    motion = session;

    session.style(shell, 'height', `${toHeight}px`);
    session.style(shell, 'overflow', 'visible');
    session.style(viewport, 'position', 'absolute');
    session.style(viewport, 'width', '100%');
    session.style(viewport, 'overflow', 'hidden');

    const from = Math.min(prevHeight, visibleHeight);
    const to = Math.min(toHeight, visibleHeight);
    if (Math.abs(from - to) >= 0.5 && visibleHeight > 0) {
      session.style(viewport, 'height', `${visibleHeight}px`);
      session.animate(viewport, [
        { translate: `0 ${from - visibleHeight}px` },
        { translate: `0 ${to - visibleHeight}px` },
      ]);
      session.animate(content, [
        { translate: `0 ${visibleHeight - from}px` },
        { translate: `0 ${visibleHeight - to}px` },
      ]);
    }

    const finish = () => session.finish();
    const onScroll = (event) => {
      if (isAncestorScrollTarget(event?.target, shell)) finish();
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
    session.cleanup(() => {
      observer?.disconnect();
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', finish);
    });
    session.start();
  };

  return {
    setOpen,
    isOpen: () => open,
    destroy() {
      motion?.finish(false);
      motion = null;
    },
  };
}

/** 锚定浮层进入动效，使用快速落位的 popover 档位与减动效收敛。 */
export function animatePopoverEnter(
  element,
  {
    offsetY = -4,
    scale = 1,
    fromOpacity = 0,
    preset = 'popover',
    easing = 'popover',
  } = {},
) {
  if (
    !element ||
    globalThis.document?.hidden ||
    typeof element.animate !== 'function'
  ) {
    return null;
  }
  const duration = readMotionDurationMs(preset);
  if (duration <= 0) return null;
  return element.animate(
    [
      {
        opacity: fromOpacity,
        transform: buildSurfaceTransform(offsetY, scale),
      },
      { opacity: 1, transform: 'none' },
    ],
    {
      duration,
      easing: readMotionEasing(easing),
    },
  );
}

/** 锚定浮层退出动效，统一使用 popover-exit 档位与减动效收敛。 */
export function animatePopoverExit(
  element,
  { offsetY = -4, scale = 1, preset = 'popover-exit', easing = 'exit' } = {},
) {
  return animateSurfaceExit(element, { offsetY, scale, preset, easing });
}

/** 浮层退出动效，统一使用 exit 档位与减动效收敛。 */
export function animateSurfaceExit(
  element,
  { offsetY = -4, scale = 1, preset = 'exit', easing = 'exit' } = {},
) {
  if (!element || typeof element.animate !== 'function') return null;
  const duration = readMotionDurationMs(preset);
  if (duration <= 0) return null;
  return element.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: buildSurfaceTransform(offsetY, scale) },
    ],
    {
      duration,
      easing: readMotionEasing(easing),
      fill: 'forwards',
    },
  );
}

const DEFAULT_ACTIVE_TAB_SELECTOR =
  '[aria-selected="true"], [aria-pressed="true"], [data-active="true"]';

function measureRelativeBox(container, target, insetX = 0) {
  if (
    !container ||
    !target ||
    (container.getClientRects && !container.getClientRects().length) ||
    (target.getClientRects && !target.getClientRects().length)
  ) {
    return null;
  }
  let left = 0;
  let top = 0;
  for (
    let current = target;
    current && current !== container && container.contains(current);
    current = current.offsetParent
  ) {
    left += current.offsetLeft;
    top += current.offsetTop;
  }
  const width = Math.max(0, target.offsetWidth - insetX * 2);
  const height = target.offsetHeight;
  if (width <= 0 || height <= 0) return null;
  return {
    left: left + insetX,
    top,
    width,
    height,
  };
}

/**
 * 原生 DOM 分段滑块 / 标签指示器：
 * 在状态边界一次提交目标几何位置，仅用合成层 transform 做 160ms control 档位衔接，
 * 首帧或由隐藏恢复可见时直接落位，不播入场滑行，支持快速切换接续与减动效收敛。
 */
export function attachTabIndicator(container, options = {}) {
  if (!container) {
    return {
      sync() {},
      destroy() {},
    };
  }
  const activeSelector = options.activeSelector ?? DEFAULT_ACTIVE_TAB_SELECTOR;
  const insetX = options.insetX ?? 0;
  const matchBlock = options.matchBlock ?? true;
  const preset = options.preset ?? 'control';
  const easing = options.easing ?? 'emphasized';
  const doc = container.ownerDocument ?? globalThis.document;
  const win = doc?.defaultView ?? globalThis.window;

  const created = !options.indicator;
  const indicator = options.indicator ?? doc.createElement('span');
  if (created) {
    indicator.className = options.className
      ? `wm-tab-indicator ${options.className}`
      : 'wm-tab-indicator';
    indicator.setAttribute('aria-hidden', 'true');
    container.prepend(indicator);
  }

  let lastActive = null;
  let lastBox = null;
  let motion = null;
  let disposed = false;

  const clearReady = () => {
    motion?.finish(false);
    motion = null;
    lastActive = null;
    lastBox = null;
    delete container.dataset.wmIndicatorReady;
    indicator.style.visibility = 'hidden';
  };

  const commitGeometry = (box) => {
    indicator.style.left = `${box.left}px`;
    indicator.style.width = `${box.width}px`;
    if (matchBlock) {
      indicator.style.top = `${box.top}px`;
      indicator.style.height = `${box.height}px`;
    }
    indicator.style.visibility = '';
    container.dataset.wmIndicatorReady = 'true';
  };

  const readCurrentVisualBox = () => {
    if (!motion || typeof container.getBoundingClientRect !== 'function') {
      return lastBox;
    }
    const containerRect = container.getBoundingClientRect();
    const indicatorRect = indicator.getBoundingClientRect();
    const padLeft =
      containerRect.left +
      (container.clientLeft || 0) -
      (container.scrollLeft || 0);
    const padTop =
      containerRect.top +
      (container.clientTop || 0) -
      (container.scrollTop || 0);
    return {
      left: indicatorRect.left - padLeft,
      top: indicatorRect.top - padTop,
      width: indicatorRect.width,
      height: indicatorRect.height,
    };
  };

  const sync = ({ animate = true } = {}) => {
    if (disposed) return;
    const active = container.querySelector(activeSelector);
    const nextBox = measureRelativeBox(container, active, insetX);
    if (!active || !nextBox) {
      clearReady();
      return;
    }

    const activeChanged = lastActive !== null && lastActive !== active;
    const fromBox = activeChanged ? readCurrentVisualBox() : null;
    const shouldAnimate =
      Boolean(animate) &&
      activeChanged &&
      Boolean(fromBox) &&
      !doc?.hidden &&
      !prefersReducedMotion(win);

    motion?.finish(false);
    motion = null;
    commitGeometry(nextBox);
    lastActive = active;
    lastBox = nextBox;

    if (!shouldAnimate || !fromBox) return;

    const dx = fromBox.left - nextBox.left;
    const dy = matchBlock ? fromBox.top - nextBox.top : 0;
    const sx = nextBox.width > 0 ? fromBox.width / nextBox.width : 1;
    const sy =
      matchBlock && nextBox.height > 0 ? fromBox.height / nextBox.height : 1;
    if (
      Math.abs(dx) < 0.5 &&
      Math.abs(dy) < 0.5 &&
      Math.abs(sx - 1) < 0.005 &&
      Math.abs(sy - 1) < 0.005
    ) {
      return;
    }

    const session = new Motion(
      () => {
        if (motion === session) motion = null;
      },
      preset,
      easing,
      { window: win, document: doc },
    );
    motion = session;
    session.style(indicator, 'transform-origin', 'left top');
    session.animate(indicator, [
      { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
      { transform: 'translate(0px, 0px) scale(1, 1)' },
    ]);
    session.start();
  };

  const onResize = () => sync({ animate: false });
  const resizeObserver =
    typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  resizeObserver?.observe(container);

  const mutationObserver =
    typeof MutationObserver === 'function'
      ? new MutationObserver(() => sync({ animate: true }))
      : null;
  mutationObserver?.observe(container, {
    subtree: true,
    attributes: true,
    attributeFilter: [
      'aria-selected',
      'aria-pressed',
      'data-active',
      'data-activity',
      'hidden',
    ],
  });

  win?.addEventListener?.('resize', onResize);
  sync({ animate: false });

  return {
    sync,
    destroy() {
      if (disposed) return;
      disposed = true;
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      win?.removeEventListener?.('resize', onResize);
      clearReady();
      if (created) indicator.remove();
    },
  };
}
