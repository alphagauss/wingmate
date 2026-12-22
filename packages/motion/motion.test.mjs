import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LayoutMotion,
  MOTION_DURATIONS,
  MOTION_EASINGS,
  Motion,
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
    readMotionDurationMs('surface', win, doc),
    MOTION_DURATIONS.surface,
  );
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
});
