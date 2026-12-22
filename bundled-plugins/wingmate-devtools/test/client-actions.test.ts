import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeUninstallOutcome,
  formatCompletedTime,
  formatDuration,
  postDevtoolsAction,
  registerAndBuildProject,
} from '../src/client-actions.ts';
import type { DevtoolsPostPayload } from '../src/client-actions.ts';
import { apiPath } from '../src/operations.ts';

test('关联并编译先完成源码关联和界面刷新，再触发编译更新', async () => {
  const events: string[] = [];
  const calls: DevtoolsPostPayload[] = [];
  const result = await registerAndBuildProject({
    directory: 'D:/plugins/demo',
    signal: new AbortController().signal,
    async post(payload) {
      calls.push(payload);
      events.push(`post:${payload.action}`);
      if (payload.action === 'register')
        return { name: 'demo-plugin', directory: payload.directory };
      return {
        name: 'demo-plugin',
        stage: 'install',
        log: 'done',
        result: { application: 'applied' },
      };
    },
    async onRegistered(project) {
      events.push(`registered:${project.name}`);
    },
  });
  assert.deepEqual(events, [
    'post:register',
    'registered:demo-plugin',
    'post:build',
  ]);
  assert.deepEqual(calls, [
    { action: 'register', directory: 'D:/plugins/demo' },
    { action: 'build', name: 'demo-plugin' },
  ]);
  assert.equal(result.project.name, 'demo-plugin');
  assert.equal(result.report.result?.application, 'applied');
});

test('关联失败时不触发回调或编译', async () => {
  let registered = false;
  const calls: DevtoolsPostPayload[] = [];
  await assert.rejects(
    registerAndBuildProject({
      directory: '.',
      signal: new AbortController().signal,
      async post(payload) {
        calls.push(payload);
        throw new Error('请输入源码目录的绝对路径');
      },
      onRegistered() {
        registered = true;
      },
    }),
    /绝对路径/,
  );
  assert.equal(registered, false);
  assert.deepEqual(calls, [{ action: 'register', directory: '.' }]);
});

test('关联成功后编译失败或取消时仍已完成关联回调', async () => {
  const registered: string[] = [];
  const failed = await registerAndBuildProject({
    directory: 'D:/plugins/broken',
    signal: new AbortController().signal,
    async post(payload) {
      if (payload.action === 'register')
        return { name: 'broken-plugin', directory: payload.directory };
      return {
        name: 'broken-plugin',
        stage: 'build',
        log: 'compile error',
        error: '命令失败，退出状态 1',
      };
    },
    onRegistered(project) {
      registered.push(project.name);
    },
  });
  assert.deepEqual(registered, ['broken-plugin']);
  assert.equal(failed.report.stage, 'build');
  assert.match(failed.report.error!, /退出状态 1/);

  const controller = new AbortController();
  const calls: string[] = [];
  await assert.rejects(
    registerAndBuildProject({
      directory: 'D:/plugins/cancel',
      signal: controller.signal,
      async post(payload, signal) {
        calls.push(payload.action);
        if (payload.action === 'register')
          return { name: 'cancel-plugin', directory: payload.directory };
        signal.throwIfAborted();
        return {};
      },
      onRegistered(project) {
        registered.push(project.name);
        controller.abort(new Error('cancelled'));
      },
    }),
    /cancelled/,
  );
  assert.deepEqual(registered, ['broken-plugin', 'cancel-plugin']);
  assert.deepEqual(calls, ['register']);
});

test('postDevtoolsAction 发送 JSON POST 并在错误响应时抛出后端消息', async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const ok = await postDevtoolsAction(
    { action: 'register', directory: 'D:/plugins/demo' },
    new AbortController().signal,
    (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return Response.json({ name: 'demo', directory: 'D:/plugins/demo' });
    }) as typeof fetch,
  );
  assert.equal(requests[0].url, apiPath);
  assert.equal(requests[0].init?.method, 'POST');
  assert.deepEqual(ok, { name: 'demo', directory: 'D:/plugins/demo' });

  await assert.rejects(
    postDevtoolsAction(
      { action: 'build', name: 'missing' },
      new AbortController().signal,
      (async () =>
        Response.json(
          { error: '请先关联插件源码目录' },
          { status: 400 },
        )) as typeof fetch,
    ),
    /请先关联插件源码目录/,
  );
});

test('describeUninstallOutcome 映射解除关联的各类结果', () => {
  assert.deepEqual(
    describeUninstallOutcome({
      name: 'demo',
      removed: true,
      uninstalled: true,
      result: { application: 'applied' },
    }),
    { tone: 'success', label: '已解除关联并卸载插件' },
  );
  assert.deepEqual(
    describeUninstallOutcome({
      name: 'demo',
      removed: true,
      uninstalled: true,
      result: { application: 'restart-required' },
    }),
    { tone: 'warning', label: '已解除关联，卸载需重启 DSH 后生效' },
  );
  assert.deepEqual(
    describeUninstallOutcome({
      name: 'demo',
      removed: true,
      uninstalled: true,
      result: { application: 'overridden' },
    }),
    { tone: 'warning', label: '已解除关联，其他配置仍然生效' },
  );
  assert.deepEqual(
    describeUninstallOutcome({
      name: 'demo',
      removed: true,
      uninstalled: false,
    }),
    { tone: 'neutral', label: '已解除关联（当前未安装）' },
  );
  assert.deepEqual(
    describeUninstallOutcome({
      name: 'demo',
      removed: false,
      uninstalled: false,
      result: { application: 'failed' },
    }),
    { tone: 'danger', label: '卸载失败，已保留关联' },
  );
  assert.deepEqual(
    describeUninstallOutcome({
      name: 'demo',
      removed: false,
      uninstalled: false,
      result: { application: 'cancelled' },
    }),
    { tone: 'warning', label: '卸载已取消，已保留关联' },
  );
});

test('formatCompletedTime 当天仅显示时分秒，跨天补充月日', () => {
  const now = new Date(2026, 11, 14, 16, 10, 0).getTime();
  const sameDay = new Date(2026, 11, 14, 9, 5, 7).getTime();
  const previousDay = new Date(2026, 11, 13, 23, 59, 58).getTime();
  assert.equal(formatCompletedTime(sameDay, now), '09:05:07');
  assert.equal(formatCompletedTime(previousDay, now), '12-13 23:59:58');
});

test('formatDuration 按毫秒、秒、分钟与小时格式化耗时', () => {
  assert.equal(formatDuration(-5), '0ms');
  assert.equal(formatDuration(Number.NaN), '0ms');
  assert.equal(formatDuration(0), '0ms');
  assert.equal(formatDuration(420), '420ms');
  assert.equal(formatDuration(999.6), '1.0s');
  assert.equal(formatDuration(3440), '3.4s');
  assert.equal(formatDuration(59_950), '1m');
  assert.equal(formatDuration(65_400), '1m 5s');
  assert.equal(formatDuration(3_600_000), '1h');
  assert.equal(formatDuration(3_725_000), '1h 2m 5s');
});
