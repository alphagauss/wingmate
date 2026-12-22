import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LayoutMotion,
  MOTION_DURATIONS,
  MOTION_EASINGS,
  Motion,
  animatePopoverEnter,
  animatePopoverExit,
  installMotionVisibility,
  parseCssDurationMs,
  parseScaleValues,
  parseTranslateValues,
  readMotionDurationMs,
  readMotionEasing,
} from './core.js';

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

test('LayoutMotion temporarily clips overflow during shrink translation and restores on finish', () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  try {
    const doc = createFakeDocument(false);
    const mq = createFakeMediaQuery(false);
    globalThis.document = doc;
    globalThis.window = {
      innerHeight: 600,
      matchMedia: () => mq,
      getComputedStyle: () => ({
        translate: 'none',
        scale: 'none',
        getPropertyValue: () => '',
      }),
    };
    globalThis.getComputedStyle = globalThis.window.getComputedStyle;

    const rootStyle = createFakeStyle();
    let rootHeight = 280;
    let childTop = 180;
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
        const anim = { onfinish: null, oncancel: null, cancel() {} };
        animations.push(anim);
        return anim;
      },
    };
    const root = {
      style: rootStyle,
      clientWidth: 320,
      get clientHeight() {
        return rootHeight;
      },
      contains: (node) => node === child,
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({ top: 40, bottom: 40 + rootHeight }),
      closest: () => null,
    };
    child.offsetParent = root;

    const layout = new LayoutMotion({ resetOnWidthChange: false });
    layout.root = root;
    layout.elements.add(child);
    layout.boxes = layout.measure();
    layout.width = root.clientWidth;

    // 模拟下拉列表收起：容器缩矮 100px，下方块上移 100px，补位时临时向下 translate +100px
    rootHeight = 180;
    childTop = 80;
    layout.update();

    assert.equal(animations.length, 1);
    assert.equal(rootStyle.getPropertyValue('overflow-y'), 'clip');
    assert.equal(rootStyle.getPropertyValue('overflow-x'), '');

    animations[0].onfinish();
    assert.equal(rootStyle.getPropertyValue('overflow-y'), '');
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
