import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  fitTerminalWidth,
  formatBytes,
  formatInstallProgress,
  formatSpeed,
  parsePackageName,
} from './runtime-npm-progress.mjs';

const hookUrl = pathToFileURL(
  fileURLToPath(new URL('./runtime-npm-progress.mjs', import.meta.url)),
).href;

test('parsePackageName 正确提取各类 registry 与 CDN 路径中的包名', () => {
  assert.equal(
    parsePackageName(
      '/packages/%40deepseek-ai/libreoffice-kit-win32-x64/0.2.4/libreoffice-kit-win32-x64-0.2.4.tgz',
    ),
    '@deepseek-ai/libreoffice-kit-win32-x64',
  );
  assert.equal(
    parsePackageName('/packages/fflate/0.8.2/fflate-0.8.2.tgz?token=abc'),
    'fflate',
  );
  assert.equal(
    parsePackageName('/@deepseek-ai/dsh/-/dsh-0.3.0-rc.5.tgz'),
    '@deepseek-ai/dsh',
  );
  assert.equal(parsePackageName('/zod/-/zod-4.6.6.tgz'), 'zod');
});

test('fitTerminalWidth 按终端列宽截断中英文文本避免折行刷屏', () => {
  assert.equal(fitTerminalWidth('abc', 20), 'abc');
  const trimmed = fitTerminalWidth(
    '下载 @deepseek-ai/libreoffice-kit-win32-x64 · 42.3/118.5 MB (36%) · 8.4 MB/s',
    30,
  );
  assert.ok(trimmed.endsWith('…'));
  assert.ok(trimmed.length < 30);
});

test('formatInstallProgress 生成简洁的单行下载与收尾摘要', () => {
  const downloading = formatInstallProgress({
    activeCount: 3,
    primary: {
      name: '@deepseek-ai/libreoffice-kit-win32-x64',
      loaded: 42 * 1024 * 1024,
      total: 100 * 1024 * 1024,
    },
    speed: 8.5 * 1024 * 1024,
    completedPackages: 2,
    elapsedSec: 12,
  });
  assert.equal(
    downloading,
    '下载 @deepseek-ai/libreoffice-kit-win32-x64 (+2) · 42.0 MB/100.0 MB (42%) · 8.5 MB/s · 已完 2 包 · 12s',
  );

  const finished = formatInstallProgress({
    completedPackages: 3,
    completedBytes: 150 * 1024 * 1024,
    cacheChecks: 657,
    elapsedSec: 45,
    final: true,
  });
  assert.equal(
    finished,
    '依赖获取 · 已下载 3 包 (150.0 MB) · 缓存检查 657 次 · 已用 45s',
  );
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatSpeed(2048), '2.0 KB/s');
});

test('子进程通过 --import 和 IPC 实时上报下载进度且不干扰响应体完整性', async () => {
  const payload = Buffer.alloc(128 * 1024, 0x61);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-length': payload.length });
    res.write(payload.subarray(0, 64 * 1024));
    setTimeout(() => res.end(payload.subarray(64 * 1024)), 30);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const child = spawn(
      process.execPath,
      [
        '--import',
        hookUrl,
        '--input-type=module',
        '-e',
        `import http from 'node:http';
        const url = 'http://127.0.0.1:${port}/packages/%40deepseek-ai/demo-pkg/1.0.0/demo-pkg-1.0.0.tgz';
        await new Promise((resolve, reject) => {
          http.get(url, (res) => {
            let received = 0;
            res.on('data', (chunk) => { received += chunk.length; });
            res.on('end', () => {
              if (received !== ${payload.length}) reject(new Error('size mismatch: ' + received));
              else resolve();
            });
            res.on('error', reject);
          }).on('error', reject);
        });`,
      ],
      {
        env: { ...process.env, WINGMATE_NPM_PROGRESS_IPC: '1' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      },
    );

    const messages = [];
    child.on('message', (msg) => messages.push(msg));
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    assert.ok(
      messages.some(
        (m) =>
          m.type === 'npm-download-progress' &&
          m.primary?.name === '@deepseek-ai/demo-pkg' &&
          m.primary?.total === payload.length,
      ),
      '应收到包含包名和总大小的实时下载消息',
    );
    const last = messages.at(-1);
    assert.equal(last.completedPackages, 1);
    assert.equal(last.completedBytes, payload.length);
  } finally {
    server.close();
  }
});
