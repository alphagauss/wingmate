import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { npmCommand, npmEnv } from './runtime-npm.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('npmEnv 按大小写不敏感移除 pnpm 专属配置并保留合法 npm 配置', () => {
  const source = {
    PATH: '/usr/bin',
    npm_config_registry: 'https://registry.npmjs.org/',
    NPM_CONFIG_LOGLEVEL: 'warn',
    npm_config_manage_package_manager_versions: 'false',
    NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
    npm_config_verify_deps_before_run: 'false',
  };
  const cleaned = npmEnv(source);
  assert.deepEqual(cleaned, {
    PATH: '/usr/bin',
    npm_config_registry: 'https://registry.npmjs.org/',
    NPM_CONFIG_LOGLEVEL: 'warn',
  });
  assert.equal(source.npm_config_manage_package_manager_versions, 'false');
});

test('清理后的环境调用 npm 不触发 Unknown env config 警告', () => {
  const { command, args } = npmCommand(['run']);
  const result = spawnSync(command, args, {
    cwd: root,
    env: npmEnv({
      ...process.env,
      npm_config_manage_package_manager_versions: 'false',
      npm_config_verify_deps_before_run: 'false',
    }),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.doesNotMatch(result.stderr, /Unknown env config/i);
});
