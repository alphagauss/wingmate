import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const client = await readFile(
  new URL('./dist/client.js', import.meta.url),
  'utf8',
);

function mount({ backend, desktop, missing } = {}) {
  let plugin;
  const window = Object.assign(new EventTarget(), {
    __ModuleLoader__: {
      load: (entry) => {
        plugin = entry.factory(() => ({}));
      },
    },
    __DSH_DIRECTORY_PICKER_BACKEND__: backend && { kind: backend },
    __TAURI_INTERNALS__: desktop && { invoke() {} },
    __WINGMATE_BACKEND__: desktop && { pickWorkspaceDirectory() {} },
  });
  runInNewContext(client, { window, Event });
  const entries = new Set();
  const disposers = [];
  function register(options, render) {
    const entry = { ...options, render };
    entries.add(entry);
    return () => entries.delete(entry);
  }
  plugin.apply({
    inject() {},
    effect(install, label) {
      if (label?.endsWith('directory picker')) {
        const dispose = install();
        assert.equal(typeof dispose, 'function');
        disposers.push(dispose);
      }
    },
    slots: {
      registerFactory: register,
      register,
      inject(name, install) {
        if (name.endsWith('.directoryFlow') && name !== missing)
          return install();
        return () => {};
      },
    },
  });
  return {
    entries,
    dispose: () => disposers.forEach((dispose) => dispose()),
  };
}

test('独立安装时沿用官方目录选择器', () => {
  for (const backend of ['browse', 'native']) {
    assert.equal(mount({ backend }).entries.size, 0);
  }
});

test('普通浏览器的三个工作区入口只使用网页选择器', () => {
  const { entries, dispose } = mount();
  assert.deepEqual([...entries].map((entry) => entry.name).sort(), [
    'conversation.hero.workspace.directoryFlow',
    'directory.browser',
    'sidebar.workspaces.directoryFlow',
    'workspace.picker.directoryFlow',
  ]);
  dispose();
  assert.equal(entries.size, 0);
});

test('缺少一个目录入口时其他入口仍能浏览，桌面原生选择优先', () => {
  const { entries, dispose } = mount({
    desktop: true,
    missing: 'sidebar.workspaces.directoryFlow',
  });
  const factory = [...entries].find(
    (entry) => entry.name === 'directory.browser',
  );
  const props = { renderFactorySlot: (name) => name };
  assert.equal(factory.render(props), 'directory.browser.web');
  for (const name of [
    'conversation.hero.workspace.directoryFlow',
    'workspace.picker.directoryFlow',
  ]) {
    const flows = [...entries].filter((entry) => entry.name === name);
    assert.equal(flows.length, 2);
    assert.equal(
      flows.find((entry) => !entry.priority).render(props),
      'directory.browser',
    );
    assert.equal(
      typeof flows.find((entry) => entry.priority === -1).inject().pick,
      'function',
    );
  }
  dispose();
  assert.equal(entries.size, 0);
});
