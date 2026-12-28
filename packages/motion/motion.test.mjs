import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LOADING_DELAY_MS,
  LayoutMotion,
  MOTION_DURATIONS,
  MOTION_EASINGS,
  Motion,
  animatePopoverEnter,
  animatePopoverExit,
  attachTabIndicator,
  installMotionVisibility,
  parseCssDurationMs,
  parseScaleValues,
  parseTranslateValues,
  readMotionDurationMs,
  readMotionEasing,
} from './core.js';

import { createMotionComponents } from './react.js';

function createFakeMediaQuery(matches = false) {
  const listeners = new Set();
  return {
    matches,
    addEventListener(type, fn) {
      if (type === 'change') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'change') listeners.delete(fn);
    },
    setMatches(next) {
      this.matches = next;
      for (const fn of [...listeners]) fn({ matches: next });
    },
  };
}

function createFakeDocument(hidden = false) {
  const listeners = new Set();
  const attrs = new Map();
  return {
    hidden,
    documentElement: {
      toggleAttribute(name, force) {
        if (force) attrs.set(name, '');
        else attrs.delete(name);
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      hasAttribute(name) {
        return attrs.has(name);
      },
    },
    addEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.delete(fn);
    },
    setHidden(next) {
      this.hidden = next;
      for (const fn of [...listeners]) fn();
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

function createFakeStyle() {
  const map = new Map();
  return {
    getPropertyValue(prop) {
      return map.get(prop)?.value ?? '';
    },
    getPropertyPriority(prop) {
      return map.get(prop)?.priority ?? '';
    },
    setProperty(prop, value, priority = '') {
      map.set(prop, { value: String(value), priority });
    },
    removeProperty(prop) {
      map.delete(prop);
    },
  };
}

test('parseCssDurationMs parses ms, s, and falls back on invalid values', () => {
  assert.equal(parseCssDurationMs('160ms', 200), 160);
  assert.equal(parseCssDurationMs('0.2s', 100), 200);
  assert.equal(parseCssDurationMs(' 0.1s ', 160), 100);
  assert.equal(parseCssDurationMs('', 160), 160);
  assert.equal(parseCssDurationMs('auto', 160), 160);
});

test('readMotionDurationMs and readMotionEasing honor tokens and reduced motion', () => {
  const doc = createFakeDocument(false);
  const mq = createFakeMediaQuery(false);
  const win = {
    matchMedia: () => mq,
    getComputedStyle: () => ({
      getPropertyValue(name) {
        if (name === '--wm-duration-control') return '180ms';
        if (name === '--wm-ease-emphasized')
          return 'cubic-bezier(0.16, 1, 0.3, 1)';
        return '';
      },
    }),
  };

  assert.equal(readMotionDurationMs('control', win, doc), 180);
  assert.equal(
    readMotionDurationMs('popover', win, doc),
    MOTION_DURATIONS.popover,
  );
  assert.equal(
    readMotionDurationMs('popover-exit', win, doc),
    MOTION_DURATIONS['popover-exit'],
  );
  assert.equal(
    readMotionDurationMs('surface', win, doc),
    MOTION_DURATIONS.surface,
  );
  assert.equal(readMotionEasing('popover', win, doc), MOTION_EASINGS.popover);
  assert.equal(
    readMotionEasing('emphasized', win, doc),
    MOTION_EASINGS.emphasized,
  );

  mq.setMatches(true);
  assert.equal(readMotionDurationMs('control', win, doc), 0);
});

test('installMotionVisibility reference-counts listeners and syncs hidden state', () => {
  const doc = createFakeDocument(false);
  const releaseA = installMotionVisibility(doc);
  const releaseB = installMotionVisibility(doc);

  assert.equal(doc.listenerCount(), 1);
  assert.equal(
    doc.documentElement.hasAttribute('data-wm-motion-hidden'),
    false,
  );

  doc.setHidden(true);
  assert.equal(doc.documentElement.hasAttribute('data-wm-motion-hidden'), true);

  releaseA();
  assert.equal(doc.listenerCount(), 1);
  assert.equal(doc.documentElement.hasAttribute('data-wm-motion-hidden'), true);

  releaseB();
  assert.equal(doc.listenerCount(), 0);
  assert.equal(
    doc.documentElement.hasAttribute('data-wm-motion-hidden'),
    false,
  );
});

test('Motion restores styles in LIFO order and finishes cleanly on document hidden', () => {
  const doc = createFakeDocument(false);
  const mq = createFakeMediaQuery(false);
  const win = {
    matchMedia: () => mq,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };

  const style = createFakeStyle();
  style.setProperty('overflow', 'hidden');

  let cancelled = 0;
  let completed = 0;
  const fakeElement = {
    style,
    animate(_frames, opts) {
      assert.equal(opts.duration, 160);
      assert.equal(opts.easing, MOTION_EASINGS.emphasized);
      return {
        onfinish: null,
        oncancel: null,
        cancel() {
          cancelled += 1;
        },
      };
    },
  };

  const session = new Motion(
    () => {
      completed += 1;
    },
    'control',
    'emphasized',
    { window: win, document: doc },
  );
  session.style(fakeElement, 'overflow', 'visible');
  session.style(fakeElement, 'height', '120px');
  assert.equal(style.getPropertyValue('overflow'), 'visible');
  assert.equal(style.getPropertyValue('height'), '120px');

  session.animate(fakeElement, [{ opacity: 0 }, { opacity: 1 }]);
  session.start();
  assert.equal(completed, 0);

  doc.setHidden(true);
  assert.equal(completed, 1);
  assert.equal(cancelled, 1);
  assert.equal(style.getPropertyValue('overflow'), 'hidden');
  assert.equal(style.getPropertyValue('height'), '');
  assert.equal(doc.listenerCount(), 0);

  // Idempotent finish
  session.finish();
  assert.equal(completed, 1);
});

test('parseTranslateValues and parseScaleValues handle CSS keywords and pairs', () => {
  assert.deepEqual(parseTranslateValues('none'), [0, 0]);
  assert.deepEqual(parseTranslateValues('12px -8px'), [12, -8]);
  assert.deepEqual(parseTranslateValues('24px'), [24, 0]);
  assert.deepEqual(parseScaleValues('none'), [1, 1]);
  assert.deepEqual(parseScaleValues('0.85'), [0.85, 0.85]);
  assert.deepEqual(parseScaleValues('0.9 1.2'), [0.9, 1.2]);
});

test('LayoutMotion computes horizontal and vertical deltas with offset coordinates', () => {
  const layout = new LayoutMotion({ resetOnWidthChange: false });
  const root = {
    contains: (node) => node === childA || node === childB,
  };
  const childA = {
    offsetLeft: 10,
    offsetTop: 20,
    offsetWidth: 80,
    offsetHeight: 32,
    offsetParent: root,
    getClientRects: () => [{}],
  };
  const childB = {
    offsetLeft: 100,
    offsetTop: 20,
    offsetWidth: 80,
    offsetHeight: 32,
    offsetParent: root,
    getClientRects: () => [{}],
  };

  layout.root = root;
  layout.elements.add(childA);
  layout.elements.add(childB);
  const measured = layout.measure();
  assert.deepEqual(measured.get(childA), {
    left: 10,
    top: 20,
    width: 80,
    height: 32,
  });
  assert.deepEqual(measured.get(childB), {
    left: 100,
    top: 20,
    width: 80,
    height: 32,
  });

  // 隐藏容器跳过测量，避免首帧对不可见区域无谓遍历
  layout.root = {
    contains: () => true,
    getClientRects: () => [],
  };
  assert.equal(layout.measure().size, 0);
});

test('LayoutMotion clips only when overflowing scroll container and ignores unrelated scroll events', () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  try {
    const doc = createFakeDocument(false);
    const mq = createFakeMediaQuery(false);
    globalThis.document = doc;
    globalThis.window = {
      innerWidth: 1024,
      innerHeight: 600,
      matchMedia: () => mq,
      getComputedStyle: () => ({
        translate: 'none',
        scale: 'none',
        overflowY: 'visible',
        overflowX: 'visible',
        getPropertyValue: () => '',
      }),
    };
    globalThis.getComputedStyle = globalThis.window.getComputedStyle;

    const rootStyle = createFakeStyle();
    let rootHeight = 280;
    let childTop = 180;
    let scrollHeight = 560;
    const animations = [];
    const child = {
      offsetLeft: 0,
      get offsetTop() {
        return childTop;
      },
      offsetWidth: 320,
      offsetHeight: 80,
      getClientRects: () => [{}],
      querySelector: () => null,
      animate(_frames, _opts) {
        const anim = {
          cancelled: false,
          onfinish: null,
          oncancel: null,
          cancel() {
            this.cancelled = true;
          },
        };
        animations.push(anim);
        return anim;
      },
    };
    const scrollViewport = {
      clientTop: 0,
      clientLeft: 0,
      clientWidth: 360,
      get clientHeight() {
        return scrollHeight;
      },
      getBoundingClientRect: () => ({
        top: 40,
        left: 0,
        bottom: 40 + scrollHeight,
        right: 360,
        width: 360,
        height: scrollHeight,
      }),
      contains: (node) => node === root || node === child,
    };
    const root = {
      style: rootStyle,
      clientWidth: 320,
      get clientHeight() {
        return rootHeight;
      },
      contains: (node) => node === child,
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({
        top: 40,
        left: 0,
        bottom: 40 + rootHeight,
        right: 320,
      }),
      closest: (selector) =>
        selector === '[data-scroll-viewport]' ? scrollViewport : null,
    };
    child.offsetParent = root;

    const layout = new LayoutMotion({ resetOnWidthChange: false });
    layout.root = root;
    layout.elements.add(child);
    layout.boxes = layout.measure();
    layout.width = root.clientWidth;

    // 1. 滚动容器内尚有充足空白（560px > 260px），收缩补位不应裁剪卡片
    rootHeight = 180;
    childTop = 80;
    layout.update();
    assert.equal(animations.length, 1);
    assert.equal(rootStyle.getPropertyValue('overflow-y'), '');

    // 无关元素滚动不应打断当前动画
    layout.onScroll({ target: { contains: () => false } });
    assert.equal(animations[0].cancelled, false);

    // 祖先滚动容器滚动时应立即收尾
    layout.onScroll({ target: scrollViewport });
    assert.equal(animations[0].cancelled, true);

    // 2. 自适应高度浮窗紧包内容（scrollHeight = 190px < 视觉底边 260px），应临时施加 overflow-y: clip
    rootHeight = 280;
    childTop = 180;
    layout.boxes = layout.measure();
    rootHeight = 180;
    childTop = 80;
    scrollHeight = 190;
    layout.update();

    assert.equal(animations.length, 2);
    assert.equal(rootStyle.getPropertyValue('overflow-y'), 'clip');
    assert.equal(rootStyle.getPropertyValue('overflow-x'), '');

    animations[1].onfinish();
    assert.equal(rootStyle.getPropertyValue('overflow-y'), '');

    // 3. 页面收缩导致滚动容器 scrollTop 被浏览器同步钳制时，应直接重置基线，不启动会被下一帧打断的闪烁动画
    scrollViewport.scrollTop = 140;
    scrollViewport.scrollLeft = 0;
    rootHeight = 280;
    childTop = 180;
    layout.reset();
    scrollViewport.scrollTop = 0;
    rootHeight = 180;
    childTop = 80;
    layout.update();
    assert.equal(animations.length, 2);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
  }
});

test('animatePopoverEnter and animatePopoverExit use popover presets and scale options', () => {
  const calls = [];
  const fakeElement = {
    animate(frames, opts) {
      calls.push({ frames, opts });
      return { finished: Promise.resolve(), cancel() {} };
    },
  };

  animatePopoverEnter(fakeElement, {
    offsetY: -4,
    scale: 0.985,
    fromOpacity: 0.9,
  });
  animatePopoverExit(fakeElement, { offsetY: -4, scale: 0.985 });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].frames, [
    { opacity: 0.9, transform: 'translateY(-4px) scale(0.985)' },
    { opacity: 1, transform: 'none' },
  ]);
  assert.equal(calls[0].opts.duration, MOTION_DURATIONS.popover);
  assert.equal(calls[0].opts.easing, MOTION_EASINGS.popover);

  assert.deepEqual(calls[1].frames, [
    { opacity: 1, transform: 'none' },
    { opacity: 0, transform: 'translateY(-4px) scale(0.985)' },
  ]);
  assert.equal(calls[1].opts.duration, MOTION_DURATIONS['popover-exit']);
  assert.equal(calls[1].opts.easing, MOTION_EASINGS.exit);
  assert.equal(calls[1].opts.fill, 'forwards');
});

test('attachTabIndicator positions silently on mount, animates on switch, and resets cleanly when hidden', () => {
  const mq = createFakeMediaQuery(false);
  const doc = createFakeDocument(false);
  const win = {
    matchMedia: () => mq,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  const animations = [];
  let removed = false;
  const indicatorStyle = createFakeStyle();
  const indicator = {
    className: '',
    style: Object.assign(indicatorStyle, {
      left: '',
      top: '',
      width: '',
      height: '',
      visibility: '',
    }),
    setAttribute() {},
    remove() {
      removed = true;
    },
    getBoundingClientRect() {
      return {
        left: Number.parseFloat(this.style.left) || 0,
        top: Number.parseFloat(this.style.top) || 0,
        width: Number.parseFloat(this.style.width) || 0,
        height: Number.parseFloat(this.style.height) || 0,
      };
    },
    animate(frames, opts) {
      const anim = {
        frames,
        opts,
        cancelled: false,
        onfinish: null,
        oncancel: null,
        cancel() {
          this.cancelled = true;
        },
      };
      animations.push(anim);
      return anim;
    },
  };
  doc.createElement = () => indicator;

  let containerVisible = true;
  let activeIndex = 0;
  const tabA = {
    offsetLeft: 4,
    offsetTop: 3,
    offsetWidth: 72,
    offsetHeight: 28,
    getClientRects: () => (containerVisible ? [{}] : []),
  };
  const tabB = {
    offsetLeft: 80,
    offsetTop: 3,
    offsetWidth: 96,
    offsetHeight: 28,
    getClientRects: () => (containerVisible ? [{}] : []),
  };
  const container = {
    ownerDocument: doc,
    dataset: {},
    clientLeft: 0,
    clientTop: 0,
    scrollLeft: 0,
    scrollTop: 0,
    prepend() {},
    contains: (node) => node === tabA || node === tabB,
    querySelector: () => (activeIndex === 0 ? tabA : tabB),
    getClientRects: () => (containerVisible ? [{}] : []),
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  };
  tabA.offsetParent = container;
  tabB.offsetParent = container;

  const controller = attachTabIndicator(container);

  // 首帧直接落位，不播入场滑行动画
  assert.equal(container.dataset.wmIndicatorReady, 'true');
  assert.equal(indicator.style.left, '4px');
  assert.equal(indicator.style.top, '3px');
  assert.equal(indicator.style.width, '72px');
  assert.equal(indicator.style.height, '28px');
  assert.equal(animations.length, 0);

  // 切换标签时提交新坐标并用合成层 transform 做 control 档位衔接
  activeIndex = 1;
  controller.sync();
  assert.equal(indicator.style.left, '80px');
  assert.equal(indicator.style.width, '96px');
  assert.equal(animations.length, 1);
  assert.equal(animations[0].opts.duration, MOTION_DURATIONS.control);
  assert.equal(animations[0].opts.easing, MOTION_EASINGS.emphasized);
  assert.deepEqual(animations[0].frames, [
    { transform: 'translate(-76px, 0px) scale(0.75, 1)' },
    { transform: 'translate(0px, 0px) scale(1, 1)' },
  ]);
  animations[0].onfinish();

  // 容器隐藏时清空状态；重新显示时直接落位不播飞入动画
  containerVisible = false;
  controller.sync();
  assert.equal(container.dataset.wmIndicatorReady, undefined);
  assert.equal(indicator.style.visibility, 'hidden');

  containerVisible = true;
  activeIndex = 0;
  controller.sync();
  assert.equal(container.dataset.wmIndicatorReady, 'true');
  assert.equal(indicator.style.left, '4px');
  assert.equal(animations.length, 1);

  // 减动效开启时直接落位不触发动画
  mq.setMatches(true);
  activeIndex = 1;
  controller.sync();
  assert.equal(indicator.style.left, '80px');
  assert.equal(animations.length, 1);

  controller.destroy();
  assert.equal(removed, true);
  assert.equal(container.dataset.wmIndicatorReady, undefined);
});

test('useDelayedPending waits LOADING_DELAY_MS and hides immediately when pending clears', async () => {
  assert.equal(LOADING_DELAY_MS, 300);
  let state;
  let effectFn = null;
  let cleanupFn = null;
  const fakeReact = {
    useState(init) {
      if (state === undefined)
        state = typeof init === 'function' ? init() : init;
      return [
        state,
        (next) => {
          state = typeof next === 'function' ? next(state) : next;
        },
      ];
    },
    useEffect(fn) {
      effectFn = fn;
    },
  };
  const { useDelayedPending } = createMotionComponents(fakeReact);

  const render = (pending, delayMs) => {
    const result = useDelayedPending(pending, delayMs);
    cleanupFn?.();
    cleanupFn = effectFn?.() ?? null;
    return result;
  };

  // 短耗时（未达阈值即结束）不展示加载态
  assert.equal(render(true, 30), false);
  assert.equal(render(false, 30), false);

  // 超过阈值后展示加载态，pending 结束时同一帧立即隐藏
  assert.equal(render(true, 20), false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(useDelayedPending(true, 20), true);
  assert.equal(render(false, 20), false);
  cleanupFn?.();
});
