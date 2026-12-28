import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const onWindows = process.platform === 'win32';
const npmCli = join(
  dirname(process.execPath),
  'node_modules/npm/bin/npm-cli.js',
);

// pnpm 切换 packageManager 或运行工作区脚本时会通过 npm_config_* 注入专属配置，
// npm 11 会将其报告为未知配置并在后续大版本中拒绝执行。
const pnpmOnlyNpmConfig = new Set([
  'npm_config_manage_package_manager_versions',
  'npm_config_verify_deps_before_run',
]);

export function npmEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (pnpmOnlyNpmConfig.has(key.toLowerCase())) continue;
    env[key] = value;
  }
  return env;
}

export function npmCommand(args) {
  if (onWindows) {
    if (!existsSync(npmCli)) throw new Error('当前 Node 安装缺少 npm CLI');
    return { command: process.execPath, args: [npmCli, ...args] };
  }
  return { command: 'npm', args };
}

export function spawnNpm(args, options = {}) {
  // Windows 直接运行 Node 随带的 npm CLI，避免 cmd.exe 对路径作二次解释。
  const { command, args: resolvedArgs } = npmCommand(args);
  const output =
    options.stdio === 'inherit'
      ? ['inherit', 'inherit']
      : Array.isArray(options.stdio)
        ? options.stdio.slice(1)
        : ['inherit', 'inherit'];
  return spawn(command, resolvedArgs, {
    windowsHide: true,
    ...options,
    env: npmEnv(options.env),
    stdio: ['ignore', ...output],
  });
}
