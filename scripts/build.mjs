// 先构建独立组件，再将其与运行归档一起内嵌到无 GUI 的发行入口。
import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';

const headless = process.argv.includes('--headless');
if (process.argv.slice(2).some((arg) => arg !== '--headless'))
  throw new Error('用法: build.mjs [--headless]');
function run(command, args) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
function rustHostTarget() {
  const result = spawnSync('rustc', ['-vV'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  const match = result.stdout.match(/^host:\s*(\S+)/m);
  if (!match) throw new Error('无法解析 rustc host 目标三元组');
  return match[1];
}
if (headless) {
  run('cargo', [
    'run',
    '--quiet',
    '-p',
    'wingmate-launcher',
    '--no-default-features',
    '--bin',
    'wingmate-runtime',
    '--',
    'prepare-build',
  ]);
} else {
  run(process.execPath, [
    'node_modules/@tauri-apps/cli/tauri.js',
    'build',
    '--no-bundle',
  ]);
}
run('cargo', [
  'build',
  '-p',
  'wingmate-launcher',
  '--release',
  '--bin',
  'wingmate',
  ...(headless
    ? ['--no-default-features', '--features', 'bundled-runtime']
    : []),
]);

// 桌面组件不携带运行资源，必须等完整发行入口生成后再打包。
if (!headless && process.platform === 'darwin') {
  copyFileSync(
    'target/release/wingmate-desktop',
    `target/release/wingmate-desktop-${rustHostTarget()}`,
  );
  run(process.execPath, [
    'node_modules/@tauri-apps/cli/tauri.js',
    'bundle',
    '--config',
    'src-tauri/tauri.bundle.macos.conf.json',
  ]);
}
