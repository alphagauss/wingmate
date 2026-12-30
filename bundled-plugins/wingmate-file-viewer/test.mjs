import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { apply } from './host.mjs';
import { mountFrame } from './src/frame-host.js';

test('静态路由只提供构建清单内容，支持 HEAD 和内容指纹缓存', async () => {
  let route;
  const ctx = {
    webServer: {
      register(value) {
        route = value;
        return () => {};
      },
    },
    on() {},
    effect: (fn) => fn(),
  };
  await apply(ctx);
  const manifest = JSON.parse(
    await readFile(new URL('./dist/assets.json', import.meta.url), 'utf8'),
  );
  // Full resource integrity is checked against the released EXE by test:smoke.
  for (const path of [
    'frame.html',
    'viewer.js',
    'docx.worker.js',
    'pptx.worker.js',
    'pptjs.worker.js',
  ]) {
    const asset = manifest.files[path];
    assert.ok(asset, `missing expected viewer asset: ${path}`);
    const request = new Request(`http://localhost${route.path}/${path}`);
    const response = await route.resource(request);
    assert.equal(response.status, 200);
    if (path === 'frame.html') {
      const csp = response.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("style-src 'self' 'unsafe-inline' blob:"));
      assert.ok(csp.includes("form-action 'self'"));
    }
    assert.equal(
      response.headers.get('cache-control'),
      'private, max-age=31536000, immutable',
    );
    assert.equal(
      createHash('sha256')
        .update(Buffer.from(await response.arrayBuffer()))
        .digest('hex'),
      asset.hash,
    );
    const head = await route.resource(new Request(request, { method: 'HEAD' }));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal(head.headers.get('content-length'), String(asset.size));
    assert.equal(
      (
        await route.resource(
          new Request(request, {
            headers: { 'If-None-Match': head.headers.get('etag') },
          }),
        )
      ).status,
      304,
    );
  }
  for (const path of [
    'missing.js',
    '%2e%2e/package.json',
    '__proto__',
    'constructor',
  ]) {
    assert.equal(
      (
        await route.resource(
          new Request(`http://localhost${route.path}/${path}`),
        )
      ).status,
      404,
    );
  }
});

test('解析并发有界，取消排队和运行中的预览，消息只能完成对应 iframe', async () => {
  const window = new EventTarget();
  const frames = new Set();
  const posted = [];
  class Frame extends EventTarget {
    style = {};
    attributes = new Map();
    contentWindow = {
      postMessage(message, origin, transfer) {
        posted.push(structuredClone(message, { transfer }));
      },
    };
    setAttribute(name, value) {
      this.attributes.set(name, value);
    }
    remove() {
      frames.delete(this);
    }
  }
  const container = {
    append(frame) {
      frames.add(frame);
      frame.dispatchEvent(new Event('load'));
    },
  };
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
  };
  Object.assign(globalThis, {
    window,
    location: { origin: 'http://localhost' },
    document: {
      createElement: () => new Frame(),
      documentElement: { lang: 'en', dataset: { dsThemeSource: 'dark' } },
    },
  });
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const bytes = new Uint8Array([1, 2, 3]);
  const start = (index) =>
    mountFrame(
      container,
      '/assets',
      bytes,
      'test.docx',
      controllers[index].signal,
    );
  const done = (source) =>
    window.dispatchEvent(
      Object.assign(new Event('message'), {
        source,
        origin: 'http://localhost',
        data: { type: 'wingmate-preview-loaded' },
      }),
    );
  try {
    const first = start(0),
      second = start(1),
      queued = start(2);
    const cancelled = assert.rejects(queued, { name: 'AbortError' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(frames.size, 2);
    controllers[2].abort();
    await cancelled;
    assert.equal(bytes.byteLength, 3, 'shared DSH buffer must not be detached');
    assert.deepEqual([...new Uint8Array(posted[0].buffer)], [1, 2, 3]);
    done({});
    const [one, two] = [...frames];
    const sandboxTokens = (one.attributes.get('sandbox') || '').split(/\s+/);
    for (const required of [
      'allow-scripts',
      'allow-same-origin',
      'allow-forms',
      'allow-downloads',
      'allow-modals',
    ]) {
      assert.ok(
        sandboxTokens.includes(required),
        `preview iframe sandbox missing ${required}`,
      );
    }
    assert.ok(
      !sandboxTokens.some((token) => token.startsWith('allow-top-navigation')),
      'preview iframe must never allow top navigation',
    );
    done(one.contentWindow);
    await first;
    document.documentElement.dataset.dsThemeSource = 'light';
    const next = start(3);
    const abortNext = assert.rejects(next, { name: 'AbortError' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(frames.size, 3, 'completed views do not occupy a parser slot');
    controllers[3].abort();
    await abortNext;
    done(two.contentWindow);
    await second;
    assert.deepEqual(
      posted
        .filter((message) => message.type === 'wingmate-preview-open')
        .map((message) => message.theme),
      ['dark', 'dark', 'light'],
    );
    assert.deepEqual(
      posted
        .filter((message) => message.type === 'wingmate-preview-theme')
        .map((message) => message.theme),
      ['light'],
    );
    controllers[0].abort();
    controllers[1].abort();
    assert.equal(
      frames.size,
      0,
      'closing finished views releases their frames',
    );
  } finally {
    for (const controller of controllers) controller.abort();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test('已就绪预览在隐藏与恢复期间保留 iframe，暂停主题监听并在恢复时同步', async () => {
  const window = new EventTarget();
  const frames = new Set();
  const messages = [];
  const observers = [];
  class FakeMutationObserver {
    connected = false;
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe() {
      this.connected = true;
    }
    disconnect() {
      this.connected = false;
    }
  }
  class Frame extends EventTarget {
    style = {};
    attributes = new Map();
    contentWindow = {
      postMessage(message, origin, transfer) {
        messages.push(structuredClone(message, { transfer }));
      },
    };
    setAttribute(name, value) {
      this.attributes.set(name, value);
    }
    remove() {
      frames.delete(this);
    }
  }
  const container = {
    append(frame) {
      frames.add(frame);
      frame.dispatchEvent(new Event('load'));
    },
  };
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    MutationObserver: globalThis.MutationObserver,
  };
  const documentElement = { lang: 'zh-CN', dataset: { dsThemeSource: 'dark' } };
  Object.assign(globalThis, {
    window,
    location: { origin: 'http://localhost' },
    MutationObserver: FakeMutationObserver,
    document: {
      createElement: () => new Frame(),
      documentElement,
    },
  });
  const controller = new AbortController();
  try {
    const pending = mountFrame(
      container,
      '/assets',
      new Uint8Array([9, 8, 7]),
      'report.docx',
      controller.signal,
    );
    await new Promise((resolve) => setImmediate(resolve));
    const [frame] = [...frames];
    window.dispatchEvent(
      Object.assign(new Event('message'), {
        source: frame.contentWindow,
        origin: 'http://localhost',
        data: { type: 'wingmate-preview-loaded' },
      }),
    );
    const handle = await pending;
    assert.equal(frames.size, 1);
    assert.equal(observers.length, 1);
    assert.equal(observers[0].connected, true);

    handle.setVisible(false);
    assert.equal(frames.size, 1, 'hiding a ready frame must keep it mounted');
    assert.equal(observers[0].connected, false);
    assert.deepEqual(messages.at(-1), {
      type: 'wingmate-preview-visibility',
      visible: false,
    });

    // 隐藏期间主题变化不应立即发送消息，恢复可见时再同步一次
    documentElement.dataset.dsThemeSource = 'light';
    const beforeShowCount = messages.length;
    handle.setVisible(true);
    assert.equal(frames.size, 1);
    assert.equal(observers.at(-1).connected, true);
    const resumedMessages = messages.slice(beforeShowCount);
    assert.equal(resumedMessages.length, 2);
    assert.equal(resumedMessages[0].type, 'wingmate-preview-theme');
    assert.equal(resumedMessages[0].theme, 'light');
    assert.ok(resumedMessages[0].tokens?.background);
    assert.deepEqual(resumedMessages[1], {
      type: 'wingmate-preview-visibility',
      visible: true,
    });

    // 主题未变时再次隐藏并恢复，不应重复发送 theme 更新
    handle.setVisible(false);
    const beforeSecondShow = messages.length;
    handle.setVisible(true);
    assert.deepEqual(messages.slice(beforeSecondShow), [
      { type: 'wingmate-preview-visibility', visible: true },
    ]);

    handle.dispose();
    handle.dispose();
    assert.equal(frames.size, 0);
    assert.equal(observers.at(-1).connected, false);
  } finally {
    controller.abort();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test('始终传递明确的 light/dark 与配色令牌，绝不传 system 或调用 viewer.update 重载文档', async () => {
  const viewerSource = await readFile(
    new URL('./src/viewer.js', import.meta.url),
    'utf8',
  );
  const viewerCodeWithoutComments = viewerSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.equal(
    /viewer\s*\??\.\s*(?:update|reload)\s*\(/.test(viewerCodeWithoutComments),
    false,
    'viewer.js must update theme in place and never call viewer.update/reload',
  );
  assert.ok(
    viewerSource.includes('theme: false'),
    'viewer.js must disable built-in toolbar theme toggle that reloads documents',
  );

  const window = new EventTarget();
  const frames = new Set();
  const posted = [];
  const mediaListeners = new Set();
  let systemDark = true;
  let darkAttr = true;
  window.matchMedia = () => ({
    get matches() {
      return systemDark;
    },
    addEventListener(_event, fn) {
      mediaListeners.add(fn);
    },
    removeEventListener(_event, fn) {
      mediaListeners.delete(fn);
    },
  });
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {}
    disconnect() {}
  }
  class Frame extends EventTarget {
    style = {};
    attributes = new Map();
    contentWindow = {
      postMessage(message, origin, transfer) {
        posted.push(structuredClone(message, { transfer }));
      },
    };
    setAttribute(name, value) {
      this.attributes.set(name, value);
    }
    remove() {
      frames.delete(this);
    }
  }
  const container = {
    append(frame) {
      frames.add(frame);
      frame.dispatchEvent(new Event('load'));
    },
  };
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    MutationObserver: globalThis.MutationObserver,
  };
  Object.assign(globalThis, {
    window,
    location: { origin: 'http://localhost' },
    MutationObserver: FakeMutationObserver,
    document: {
      createElement: () => new Frame(),
      documentElement: { lang: 'zh-CN', dataset: { dsThemeSource: 'system' } },
      body: {
        hasAttribute: (name) => name === 'data-ds-dark-theme' && darkAttr,
      },
    },
  });
  const controller = new AbortController();
  try {
    const pending = mountFrame(
      container,
      '/assets',
      new Uint8Array([1, 2]),
      'notes.docx',
      controller.signal,
    );
    await new Promise((resolve) => setImmediate(resolve));
    const [frame] = [...frames];
    window.dispatchEvent(
      Object.assign(new Event('message'), {
        source: frame.contentWindow,
        origin: 'http://localhost',
        data: { type: 'wingmate-preview-loaded' },
      }),
    );
    const handle = await pending;
    assert.equal(posted[0].type, 'wingmate-preview-open');
    assert.equal(
      posted[0].theme,
      'dark',
      'system theme must resolve to explicit dark/light',
    );
    assert.ok(posted[0].tokens?.toolbarBg);

    // 模拟系统主题切换（matchMedia change + body 去掉 data-ds-dark-theme）
    systemDark = false;
    darkAttr = false;
    for (const listener of [...mediaListeners]) listener();
    const themeMessage = posted.at(-1);
    assert.equal(themeMessage.type, 'wingmate-preview-theme');
    assert.equal(themeMessage.theme, 'light');
    assert.ok(themeMessage.tokens?.background);
    assert.equal(frames.size, 1, 'theme change must never recreate iframe');

    handle.dispose();
    assert.equal(mediaListeners.size, 0, 'dispose must detach matchMedia');
  } finally {
    controller.abort();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test('Preview 组件在就绪后切换可见性不重载，加载中隐藏则取消，刷新与卸载销毁旧 iframe', async () => {
  const clientCode = await readFile(
    new URL('./dist/client.js', import.meta.url),
    'utf8',
  );
  const window = new EventTarget();
  const frames = [];
  const activeFrames = new Set();
  const postedByFrame = new Map();
  class Frame extends EventTarget {
    style = {};
    attributes = new Map();
    contentWindow = {
      postMessage: (message, origin, transfer) => {
        const list = postedByFrame.get(this) || [];
        list.push(structuredClone(message, { transfer }));
        postedByFrame.set(this, list);
      },
    };
    setAttribute(name, value) {
      this.attributes.set(name, value);
    }
    remove() {
      activeFrames.delete(this);
    }
  }
  const container = {
    append(frame) {
      frames.push(frame);
      activeFrames.add(frame);
      frame.dispatchEvent(new Event('load'));
    },
  };

  // 最小同步 React hook harness，驱动编译后的 Preview 组件
  const refs = [];
  const states = [];
  const effects = [];
  let cursor = 0;
  let PreviewComponent = null;
  let currentProps = null;
  let mounted = true;
  let lastTree = null;

  const react = {
    createElement(type, props, ...children) {
      if (props?.ref && type === 'div') props.ref.current = container;
      return { type, props, children };
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = initial;
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next;
      };
      return [states[idx], setState];
    },
    useEffect(fn, deps) {
      const idx = cursor++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((value, i) => !Object.is(value, prev.deps[i]));
      effects[idx] = {
        fn,
        deps,
        cleanup: prev?.cleanup,
        pending: changed,
      };
    },
  };

  const render = (props = currentProps) => {
    currentProps = props;
    cursor = 0;
    lastTree = PreviewComponent(props);
    for (const effect of effects) {
      if (!effect?.pending) continue;
      effect.pending = false;
      effect.cleanup?.();
      effect.cleanup = effect.fn() || undefined;
    }
    return lastTree;
  };
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    for (const effect of effects) {
      effect?.cleanup?.();
      if (effect) effect.cleanup = undefined;
    }
  };

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
  };
  let moduleFactory;
  window.__WINGMATE_FILE_VIEWER__ = { base: '/assets' };
  window.__ModuleLoader__ = {
    load({ factory }) {
      moduleFactory = factory;
    },
  };
  Object.assign(globalThis, {
    window,
    location: { origin: 'http://localhost' },
    document: {
      createElement: () => new Frame(),
      documentElement: { lang: 'zh-CN', dataset: { dsThemeSource: 'light' } },
    },
  });

  try {
    new Function('window', clientCode)(window);
    const mod = moduleFactory((name) => {
      if (name === 'react') return react;
      return {};
    });
    mod.apply({
      effect: (fn) => fn(),
      documentPreviews: { register() {} },
      slots: {
        inject(_name, fn) {
          fn();
        },
        register(_meta, component) {
          PreviewComponent = component;
        },
      },
    });
    assert.ok(PreviewComponent, 'Preview slot component should be registered');

    const bytes1 = new Uint8Array([1, 2, 3]);
    let visible = false;
    const makeProps = (bytes = bytes1, address = 'file:///doc/demo.docx') => ({
      content: { kind: 'bytes', data: bytes },
      resourceAddress: address,
      useTabInfo: () => ({ tab: { visible } }),
    });

    // 1. 初始隐藏时不启动加载
    render(makeProps());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(frames.length, 0);

    // 2. 变为可见开始加载，但加载中再次隐藏则取消
    visible = true;
    render(makeProps());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(frames.length, 1);
    assert.equal(activeFrames.size, 1);
    visible = false;
    render(makeProps());
    assert.equal(
      activeFrames.size,
      0,
      'hiding while still loading must cancel and remove iframe',
    );

    // 3. 再次可见后重新加载并完成
    visible = true;
    render(makeProps());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(frames.length, 2);
    const readyFrame = frames[1];
    window.dispatchEvent(
      Object.assign(new Event('message'), {
        source: readyFrame.contentWindow,
        origin: 'http://localhost',
        data: { type: 'wingmate-preview-loaded' },
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    render(makeProps());

    // 4. 已就绪后收起侧栏/切换 Tab（visible false -> true）不销毁、不新建 iframe
    visible = false;
    render(makeProps());
    assert.equal(activeFrames.size, 1);
    assert.equal(frames.length, 2);
    assert.deepEqual(postedByFrame.get(readyFrame).at(-1), {
      type: 'wingmate-preview-visibility',
      visible: false,
    });

    visible = true;
    render(makeProps());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(activeFrames.size, 1);
    assert.equal(frames.length, 2, 'showing ready preview must not reload');
    assert.deepEqual(postedByFrame.get(readyFrame).at(-1), {
      type: 'wingmate-preview-visibility',
      visible: true,
    });

    // 5. 文件刷新（bytes 引用变更）会销毁旧 iframe 并重建
    const bytes2 = new Uint8Array([4, 5, 6]);
    render(makeProps(bytes2));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(activeFrames.has(readyFrame), false);
    assert.equal(frames.length, 3);
    assert.equal(activeFrames.size, 1);

    // 6. 卸载组件（关闭 Tab）销毁 iframe
    unmount();
    assert.equal(activeFrames.size, 0);
  } finally {
    unmount();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});
