import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prunePreparedCache } from './runtime-cache.mjs';

test('prunePreparedCache 只清理旧版本受管缓存与中断残留并保留当前及非受管文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wingmate-cache-prune-'));
  const outputDir = join(root, 'output');
  const dependenciesDir = join(root, 'deps');
  const nodeCacheDir = join(root, 'node');
  const cliToolsCacheDir = join(root, 'cli-tools');

  const curHash = 'a'.repeat(64);
  const oldHash = 'b'.repeat(64);
  const legacyDep = 'c'.repeat(64);
  const curDep = 'dsh-0.3.0-rc.5';
  const oldDep = 'dsh-0.2.2-rc.5';
  const oldHashedDep = `dsh-0.3.0-rc.5-${'2'.repeat(12)}`;

  try {
    await Promise.all([
      mkdir(join(outputDir, '.prepare-active'), { recursive: true }),
      mkdir(join(outputDir, '.prepare-stale'), { recursive: true }),
      mkdir(join(dependenciesDir, curDep), { recursive: true }),
      mkdir(join(dependenciesDir, oldDep), { recursive: true }),
      mkdir(join(dependenciesDir, oldHashedDep), { recursive: true }),
      mkdir(join(dependenciesDir, legacyDep), { recursive: true }),
      mkdir(join(dependenciesDir, '.install-stale'), { recursive: true }),
      mkdir(join(dependenciesDir, 'custom-keep'), { recursive: true }),
      mkdir(join(nodeCacheDir, 'node-v24.24.0-win-x64'), { recursive: true }),
      mkdir(cliToolsCacheDir, { recursive: true }),
    ]);

    await Promise.all([
      writeFile(join(outputDir, 'manifest.json'), '{}'),
      writeFile(join(outputDir, 'base.sha256'), curHash),
      writeFile(join(outputDir, `base-${curHash}.tar.zst`), 'cur'),
      writeFile(join(outputDir, `base-${oldHash}.tar.zst`), 'old'),
      writeFile(join(outputDir, 'removed-plugin.sha256'), oldHash),
      writeFile(join(outputDir, `removed-plugin-${oldHash}.tar.zst`), 'old'),
      writeFile(join(outputDir, 'notes.txt'), 'keep'),
      writeFile(join(nodeCacheDir, 'node-v24.24.0-win-x64.zip'), 'cur'),
      writeFile(join(nodeCacheDir, 'node-v24.22.0-win-x64.zip'), 'old'),
      writeFile(
        join(cliToolsCacheDir, 'ripgrep-16.0.0-x86_64-pc-windows-msvc.zip'),
        'cur',
      ),
      writeFile(
        join(cliToolsCacheDir, 'ripgrep-15.0.0-x86_64-pc-windows-msvc.zip'),
        'old',
      ),
      writeFile(join(cliToolsCacheDir, 'jq-windows-amd64.exe'), 'cur'),
      writeFile(
        join(cliToolsCacheDir, 'fd-v9.0.0-x86_64-pc-windows-msvc.zip'),
        'old',
      ),
      writeFile(
        join(cliToolsCacheDir, 'fd-v10.0.0-x86_64-pc-windows-msvc.zip'),
        'cur',
      ),
    ]);

    const removed = await prunePreparedCache({
      outputDir,
      components: { base: { sha256: curHash } },
      activeScratchName: '.prepare-active',
      dependenciesDir,
      keepDependencyDir: curDep,
      nodeCacheDir,
      nodeLock: {
        version: '24.24.0',
        archives: { 'win-x64.zip': curHash },
      },
      cliToolsCacheDir,
      cliToolsLock: {
        rg: {
          assets: {
            'win-x64': { file: 'ripgrep-16.0.0-x86_64-pc-windows-msvc.zip' },
          },
        },
        jq: {
          assets: {
            'win-x64': { file: 'jq-windows-amd64.exe' },
          },
        },
        fd: {
          assets: {
            'win-x64': { file: 'fd-v10.0.0-x86_64-pc-windows-msvc.zip' },
          },
        },
      },
    });

    assert.equal(removed.length, 12);
    assert.deepEqual(
      (await readdir(outputDir)).sort(),
      [
        '.prepare-active',
        `base-${curHash}.tar.zst`,
        'base.sha256',
        'manifest.json',
        'notes.txt',
      ].sort(),
    );
    assert.deepEqual(
      (await readdir(dependenciesDir)).sort(),
      ['custom-keep', curDep].sort(),
    );
    assert.deepEqual((await readdir(nodeCacheDir)).sort(), [
      'node-v24.24.0-win-x64.zip',
    ]);
    assert.deepEqual(
      (await readdir(cliToolsCacheDir)).sort(),
      [
        'fd-v10.0.0-x86_64-pc-windows-msvc.zip',
        'jq-windows-amd64.exe',
        'ripgrep-16.0.0-x86_64-pc-windows-msvc.zip',
      ].sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
