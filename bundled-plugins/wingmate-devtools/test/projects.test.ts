import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeOperation } from '../src/operations.ts';
import { createProjects } from '../src/projects.ts';
import type { Application, BuildResult, Manager } from '../src/projects.ts';
import type { Runner } from '../src/process.ts';

async function fixture(reuseBuild = false) {
  const root = await mkdtemp(join(tmpdir(), 'wingmate-devtools-'));
  const directory = join(root, 'source with spaces');
  await mkdir(directory);
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({
      name: 'test-demo',
      version: '1.0.0',
      wingmate: { reuseBuild },
      scripts: { build: 'node build.mjs' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
  );
  await writeFile(join(directory, 'pnpm-lock.yaml'), 'lock');
  const installs: { path: string; enabled: boolean }[] = [];
  let failBuild = false;
  let source: string | undefined;
  const removals: string[] = [];
  const reloads: boolean[] = [];
  const manager: Manager = {
    async listBundles() {
      return [
        {
          name: 'test-demo',
          enabled: false,
          removable: true,
          installed: true,
          availability: 'profile',
          source,
        },
      ];
    },
    async installBundle(path, options) {
      installs.push({ path, enabled: options.enabled });
      const nextSource = path.replaceAll('\\', '/');
      if (source === nextSource)
        return { application: 'failed', error: { code: 'already-installed' } };
      source = nextSource;
      return { application: 'applied' };
    },
    async cancelInstall() {},
    async removeBundle(name) {
      removals.push(name);
      source = undefined;
      return { application: 'applied' };
    },
    async setBundleEnabled(name, enabled) {
      assert.equal(name, 'test-demo');
      reloads.push(enabled);
      return { application: 'applied' };
    },
  };
  const commands: string[][] = [];
  const runner: Runner = async (_invocation, args, cwd, signal, log) => {
    assert.equal(cwd, directory);
    signal.throwIfAborted();
    commands.push(args);
    log('command output\n');
    if (args[0] === 'run' && failBuild) throw new Error('故意制造的构建错误');

    return '';
  };
  const storage = join(root, 'state');
  return {
    root,
    directory,
    storage,
    manager,
    runner,
    installs,
    commands,
    reloads,
    removals,
    fail() {
      failBuild = true;
    },
    close: () => rm(root, { recursive: true, force: true }),
  };
}

test('首次构建链接项目根目录，不卸载任何插件', async () => {
  const f = await fixture();
  try {
    f.manager.listBundles = async () => [];
    const service = createProjects(f);
    await service.register(f.directory);
    const report = await service.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(report.result?.application, 'applied');
    assert.deepEqual(f.removals, []);
    assert.deepEqual(f.installs, [
      { path: 'link:' + f.directory, enabled: true },
    ]);
  } finally {
    await f.close();
  }
});

test('关联可恢复，链接项目根目录并保留停用状态', async () => {
  const f = await fixture();
  try {
    const service = createProjects(f);
    await service.register(f.directory);
    const recovered = createProjects(f);
    assert.equal((await recovered.list())[0].directory, f.directory);
    const result = await recovered.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(result.result?.application, 'applied');
    assert.equal(f.installs[0].enabled, false);
    assert.equal(f.installs[0].path, 'link:' + f.directory);
    assert.deepEqual(f.commands[0], ['install', '--frozen-lockfile']);
    assert.ok(
      f.commands.some((args) => args[0] === 'run' && args[1] === 'build'),
    );
    assert.equal((await recovered.list())[0].building, false);
    await recovered.forget('test-demo');
    assert.deepEqual(await recovered.list(), []);
  } finally {
    await f.close();
  }
});

test('旧归档切换为根目录链接，后续只构建和重载并保留启停状态', async () => {
  for (const enabled of [true, false]) {
    const f = await fixture();
    try {
      const list = f.manager.listBundles;
      f.manager.listBundles = async () =>
        (await list()).map((b) => ({
          ...b,
          source: b.source ?? 'file:old.tgz',
          enabled,
        }));
      const service = createProjects(f);
      await service.register(f.directory);
      for (let i = 0; i < 2; i++) {
        const r = await service.build(
          'test-demo',
          new AbortController().signal,
        );
        assert.equal(r.result?.application, 'applied');
      }
      assert.deepEqual(f.installs, [{ path: 'link:' + f.directory, enabled }]);
      assert.deepEqual(f.reloads, [enabled]);
      assert.deepEqual(f.removals, ['test-demo']);
      assert.deepEqual(
        f.commands.map((c) => c[0]),
        ['install', 'run', 'install', 'run'],
      );
    } finally {
      await f.close();
    }
  }
});

test('同一路径已链接但清单校验失败时保留链接并报告错误', async () => {
  const f = await fixture();
  try {
    const error = { code: 'incompatible-version' };
    const list = f.manager.listBundles;
    f.manager.listBundles = async () =>
      (await list()).map((bundle) => ({
        ...bundle,
        source: 'link:' + f.directory,
        error,
      }));
    const service = createProjects(f);
    await service.register(f.directory);
    const report = await service.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(report.result?.application, 'failed');
    assert.deepEqual(report.result?.error, error);
    assert.deepEqual(f.removals, []);
    assert.deepEqual(f.installs, []);
    assert.deepEqual(f.reloads, []);
  } finally {
    await f.close();
  }
});

test('切换来源时卸载未生效就停止，不继续安装', async () => {
  const f = await fixture();
  try {
    f.manager.removeBundle = async () => ({ application: 'restart-required' });
    const service = createProjects(f);
    await service.register(f.directory);
    const report = await service.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(report.result?.application, 'restart-required');
    assert.equal(f.installs.length, 0);
  } finally {
    await f.close();
  }
});

test('构建只在准备和安装阶段查询清单，编译后仍拒绝随包插件', async () => {
  const f = await fixture();
  try {
    const queries: string[][] = [];
    const listBundles = f.manager.listBundles;
    f.manager.listBundles = async () => {
      const commands = f.commands.map(([command]) => command);
      queries.push(commands);
      return (await listBundles()).map((bundle) => ({
        ...bundle,
        removable: !commands.includes('run'),
      }));
    };
    const service = createProjects(f);
    await service.register(f.directory);
    queries.length = 0;

    const result = await service.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.deepEqual(queries, [[], ['install', 'run']]);
    assert.equal(result.stage, 'install');
    assert.match(result.error!, /随包插件/);
    assert.equal(f.installs.length, 0);
  } finally {
    await f.close();
  }
});

test('构建失败和取消均不触碰已安装版本', async () => {
  const f = await fixture();
  try {
    const service = createProjects(f);
    await service.register(f.directory);
    f.fail();
    const result = await service.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.match(result.error!, /构建错误/);
    assert.equal(result.stage, 'build');
    assert.match(result.log, /编译插件：\d+ ms[\s\S]*总耗时：\d+ ms/);
    assert.equal(f.installs.length, 0);
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    const cancelled = await service.build('test-demo', controller.signal);
    assert.match(cancelled.error!, /cancelled/);
    assert.equal(f.installs.length, 0);
  } finally {
    await f.close();
  }
});

test('构建未结束时提供最新一行日志', async () => {
  const f = await fixture();
  let resume!: () => void;
  let ready!: () => void;
  const entered = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let operation: Promise<BuildResult> | undefined;
  try {
    const runner: Runner = async (invocation, args, cwd, signal, log) => {
      if (args[0] === 'run') {
        log('\u001b[32m正在编', 'stdout');
        log('译\u001b[0m\n进度 1/2\r进度 2/2\r', 'stdout');
        ready();
        await gate;
      }
      return f.runner(invocation, args, cwd, signal, log);
    };
    const service = createProjects({ ...f, runner });
    await service.register(f.directory);
    operation = service.build('test-demo', new AbortController().signal);
    await entered;
    const [progress] = await service.list();
    assert.equal(progress.building, true);
    assert.equal(progress.latestLine, '进度 2/2');
    resume();
    const report = await operation;
    assert.equal(report.result?.application, 'applied');
    assert.match(report.log, /正在编译/);
    assert.doesNotMatch(report.log, /"filename"|\u001b/);
    assert.equal((await service.list())[0].latestLine, undefined);
  } finally {
    resume();
    await operation;
    await f.close();
  }
});

test('显式开发预览通过官方安装器加载开发目录，不进行正式构建', async () => {
  const f = await fixture();
  try {
    const service = createProjects(f);
    const result = await service.preview(
      f.directory,
      new AbortController().signal,
    );
    assert.equal(result.application, 'applied');
    assert.equal(f.installs[0].path, 'link:' + f.directory);
    assert.equal(f.installs[0].enabled, true);
    assert.equal(f.commands.length, 0);
    assert.deepEqual(await service.list(), []);
  } finally {
    await f.close();
  }
});

test('拒绝相对路径、随包插件和构建期间重复操作；原样报告重启要求', async () => {
  const f = await fixture();
  try {
    const service = createProjects(f);
    await assert.rejects(service.register('.'), /绝对路径/);
    const blocked = createProjects({
      ...f,
      manager: {
        ...f.manager,
        async listBundles() {
          return [{ name: 'test-demo', enabled: true, removable: false }];
        },
      },
    });
    await assert.rejects(blocked.register(f.directory), /随包插件/);
    let finish!: (result: Application) => void;
    const updating = createProjects({
      ...f,
      manager: {
        ...f.manager,
        installBundle() {
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      },
    });
    await updating.register(f.directory);
    const operation = updating.build('test-demo', new AbortController().signal);
    await assert.rejects(
      updating.build('test-demo', new AbortController().signal),
      /正在编译/,
    );
    while (!finish) await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(updating.forget('test-demo'), /编译期间/);
    finish({ application: 'restart-required', restartReason: 'package-moved' });
    assert.equal((await operation).result?.application, 'restart-required');
  } finally {
    await f.close();
  }
});

test('移除并卸载按安装状态调用官方卸载，失败时保留源码关联', async () => {
  const f = await fixture();
  const removedNames: string[] = [];
  let removeResult: Application = { application: 'applied' };
  let bundles = [
    {
      name: 'test-demo',
      enabled: true,
      removable: true,
      installed: true,
      availability: 'profile' as const,
    },
  ];
  try {
    const service = createProjects({
      ...f,
      manager: {
        ...f.manager,
        async listBundles() {
          return bundles;
        },
        async removeBundle(name) {
          removedNames.push(name);
          return removeResult;
        },
      },
    });

    await assert.rejects(
      service.uninstall('test-demo', new AbortController().signal),
      /未找到已关联/,
    );

    await service.register(f.directory);
    removeResult = {
      application: 'failed',
      error: { code: 'operation-error' },
    };
    const failed = await service.uninstall(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(failed.removed, false);
    assert.equal(failed.uninstalled, false);
    assert.equal(failed.result?.application, 'failed');
    assert.equal((await service.list()).length, 1);

    removeResult = {
      application: 'restart-required',
      restartReason: 'active-plugin',
    };
    const restart = await service.uninstall(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(restart.removed, true);
    assert.equal(restart.uninstalled, true);
    assert.equal(restart.result?.application, 'restart-required');
    assert.deepEqual(await service.list(), []);

    await service.register(f.directory);
    bundles = [];
    const notInstalled = await service.uninstall(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(notInstalled.removed, true);
    assert.equal(notInstalled.uninstalled, false);
    assert.equal(notInstalled.result, undefined);
    assert.deepEqual(await service.list(), []);
    assert.deepEqual(removedNames, ['test-demo', 'test-demo']);
  } finally {
    await f.close();
  }
});

test('移除并卸载期间阻止并发操作，并拒绝卸载随包插件', async () => {
  const f = await fixture();
  let finish!: (result: Application) => void;
  let removable = true;
  try {
    const service = createProjects({
      ...f,
      manager: {
        ...f.manager,
        async listBundles() {
          return [
            {
              name: 'test-demo',
              enabled: true,
              removable,
              installed: true,
              availability: 'profile',
            },
          ];
        },
        removeBundle() {
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      },
    });
    await service.register(f.directory);
    removable = false;
    await assert.rejects(
      service.uninstall('test-demo', new AbortController().signal),
      /随包插件/,
    );
    removable = true;
    const operation = service.uninstall(
      'test-demo',
      new AbortController().signal,
    );
    while (!finish) await new Promise((resolve) => setTimeout(resolve, 5));
    const [status] = await service.list();
    assert.equal(status.building, true);
    assert.equal(status.latestLine, '正在卸载插件…');
    await assert.rejects(
      service.build('test-demo', new AbortController().signal),
      /正在移除卸载/,
    );
    await assert.rejects(service.forget('test-demo'), /卸载期间/);
    await assert.rejects(
      service.uninstall('test-demo', new AbortController().signal),
      /正在移除卸载/,
    );
    finish({ application: 'applied' });
    const done = await operation;
    assert.equal(done.removed, true);
    assert.equal(done.uninstalled, true);
    assert.deepEqual(await service.list(), []);
  } finally {
    await f.close();
  }
});

test('依赖未变化时在当前会话跳过重复 pnpm install，依赖变化后重新安装，仅安装时跳过 prepare 中的构建', async () => {
  const f = await fixture();
  try {
    const manifestPath = join(f.directory, 'package.json');
    const baseManifest = {
      name: 'test-demo',
      version: '1.0.0',
      scripts: { build: 'node scripts/build.mjs' },
      dependencies: { a: '1.0.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    };
    await writeFile(manifestPath, JSON.stringify(baseManifest));
    await mkdir(join(f.directory, 'node_modules', '.pnpm'), {
      recursive: true,
    });
    await writeFile(join(f.directory, 'pnpm-lock.yaml'), 'lock-v1\r\n');
    await writeFile(
      join(f.directory, 'node_modules', '.pnpm', 'lock.yaml'),
      'lock-v1\n',
    );
    await writeFile(
      join(f.directory, 'node_modules', '.modules.yaml'),
      'modules-v1\n',
    );

    const calls: { args: string[]; skipPrepare?: string }[] = [];
    const runner: Runner = async (invocation, args, cwd, signal, log) => {
      calls.push({
        args,
        skipPrepare: invocation.env?.WINGMATE_SKIP_PREPARE,
      });
      return f.runner(invocation, args, cwd, signal, log);
    };

    const service = createProjects({ ...f, runner });
    await service.register(f.directory);

    const first = await service.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(first.result?.application, 'applied');
    assert.deepEqual(
      calls.map((c) => c.args[0]),
      ['install', 'run'],
    );
    assert.equal(calls[0].skipPrepare, '1');
    assert.equal(calls[1].skipPrepare, undefined);

    // Second build in the same session skips pnpm install
    calls.length = 0;
    const second = await service.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(second.result?.application, 'applied');
    assert.match(second.log, /跳过 pnpm install/);
    assert.deepEqual(
      calls.map((c) => c.args[0]),
      ['run'],
    );

    assert.equal(calls[0].skipPrepare, undefined);

    // Dependency change in package.json forces pnpm install again
    calls.length = 0;

    await writeFile(
      manifestPath,
      JSON.stringify({ ...baseManifest, dependencies: { a: '2.0.0' } }),
    );
    const third = await service.build(
      'test-demo',
      new AbortController().signal,
    );
    assert.equal(third.result?.application, 'applied');
    assert.deepEqual(
      calls.map((c) => c.args[0]),
      ['install', 'run'],
    );
  } finally {
    await f.close();
  }
});

async function cachedFixture() {
  const f = await fixture(true);
  const file = (path: string) => join(f.directory, path);
  await mkdir(file('node_modules/.pnpm'), { recursive: true });
  await writeFile(file('node_modules/.pnpm/lock.yaml'), 'lock');
  await writeFile(file('node_modules/.modules.yaml'), 'modules');
  await mkdir(file('dist'));
  await writeFile(file('dist/client.js'), 'client');
  const service = createProjects(f);
  await service.register(f.directory);
  const build = () => service.build('test-demo', new AbortController().signal);
  return { ...f, file, service, build };
}

test('同一链接复用已应用的构建，输入、产物和依赖变化时重新编译', async () => {
  const f = await cachedFixture();
  try {
    const first = await f.build();
    assert.equal(first.result?.application, 'applied');
    assert.match(
      first.log,
      /检查项目：\d+ ms[\s\S]*检查安装状态：\d+ ms[\s\S]*应用插件：\d+ ms/,
    );
    f.commands.length = 0;
    const hit = await f.build();
    assert.equal(hit.unchanged, true);
    assert.match(hit.log, /无需更新[\s\S]*总耗时：\d+ ms/);
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.reloads, []);
    for (const path of [
      'entry.ts',
      'entry.ts',
      'dist/client.js',
      'node_modules/.modules.yaml',
    ]) {
      await writeFile(f.file(path), String(f.reloads.length));
      assert.equal((await f.build()).result?.application, 'applied');
      assert.equal((await f.build()).unchanged, true);
    }
    assert.equal(f.reloads.length, 4);
    await rm(f.file('dist/client.js'));
    assert.equal((await f.build()).unchanged, undefined);
    assert.equal((await f.build()).unchanged, undefined);
  } finally {
    await f.close();
  }
});

test('强制重编、链接丢失或上次应用失败不能命中构建缓存', async () => {
  const f = await cachedFixture();
  try {
    await f.build();
    const signal = new AbortController().signal;
    await executeOperation(
      f.service,
      { action: 'build', name: 'test-demo', force: true },
      signal,
    );
    assert.deepEqual(f.reloads, [false]);
    f.manager.setBundleEnabled = async () => ({ application: 'failed' });
    assert.equal(
      (await f.service.build('test-demo', signal, true)).result?.application,
      'failed',
    );
    assert.equal((await f.build()).result?.application, 'failed');
    f.manager.setBundleEnabled = async () => ({ application: 'applied' });
    await f.build();
    f.manager.listBundles = async () => [];
    assert.equal((await f.build()).unchanged, undefined);
    assert.equal(f.installs.length, 2);
  } finally {
    await f.close();
  }
});

test('应用期间被替换的产物不能作为本次编译结果复用', async () => {
  const f = await cachedFixture();
  try {
    const install = f.manager.installBundle;
    f.manager.installBundle = async (path, options) => {
      const result = await install(path, options);
      await writeFile(f.file('dist/client.js'), 'external build');
      return result;
    };
    assert.equal((await f.build()).result?.application, 'applied');
    assert.equal((await f.build()).result?.application, 'applied');
    assert.deepEqual(f.reloads, [false]);
  } finally {
    await f.close();
  }
});
