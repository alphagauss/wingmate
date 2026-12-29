// 从锁定的 npm 发布包准备开发安装树或发行归档。
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  writeFile,
  copyFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { existsSync, createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { stripVTControlCharacters } from 'node:util';
import { createZstdCompress, constants } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { basename, join, dirname } from 'node:path';
import * as tar from 'tar';
import { prunePreparedCache } from './runtime-cache.mjs';
import { excludedRuntimeFile } from './runtime-files.mjs';
import { npmEnv, spawnNpm } from './runtime-npm.mjs';
import {
  fitTerminalWidth,
  formatBytes,
  formatInstallProgress,
} from './runtime-npm-progress.mjs';
import { applyRuntimePatches } from './runtime-patches.mjs';
import { validatePluginArchive } from './runtime-plugins.mjs';
import {
  prepareNode,
  prepareToolchains,
  toolchainInputs,
} from './runtime-toolchains.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = join(root, 'runtime');
const dev = process.argv.includes('--dev');
if (process.env.WINGMATE_PREPARE_LOCKED !== '1')
  throw new Error(
    '请使用 pnpm runtime:dev 或 pnpm runtime:prepare，以取得构建锁',
  );
process.stdin.on('end', () => process.exit(1));
process.stdin.resume();
process.stdin.unref();
const target = process.env.TAURI_ENV_TARGET_TRIPLE;
const host = spawnSync('rustc', ['-vV'], {
  encoding: 'utf8',
  windowsHide: true,
});
if (host.status !== 0) throw new Error('无法读取 Rust 构建目标');
const hostTarget = host.stdout.match(/^host: (.+)$/m)?.[1];
if (!hostTarget) throw new Error('无法读取 Rust 主机目标');
if (target && target !== hostTarget)
  throw new Error(
    `请在目标平台和架构上本机构建运行包：${target}（当前 ${hostTarget}）`,
  );
const rustArch = hostTarget
  .split('-')[0]
  .replace(/^x86_64$/, 'x64')
  .replace(/^i[3-6]86$/, 'ia32')
  .replace(/^aarch64$/, 'arm64')
  .replace(/^(?:armv\d.*|thumbv\d.*)$/, 'arm')
  .replace(/^powerpc64(?:le)?$/, 'ppc64')
  .replace(/^riscv64gc$/, 'riscv64');
const rustPlatform = hostTarget.includes('-windows-')
  ? 'win32'
  : hostTarget.endsWith('-apple-darwin')
    ? 'darwin'
    : hostTarget.includes('-linux-')
      ? 'linux'
      : undefined;
if (rustPlatform !== process.platform || rustArch !== process.arch) {
  throw new Error(
    `Node ${process.platform}-${process.arch} 与 Rust ${hostTarget} 的平台或架构不匹配`,
  );
}
const nodeTarget = `${process.platform}-${process.arch}/node-${process.versions.modules}`;
const out = join(root, 'work/build/runtime');
const cache = join(root, 'work/cache/npm');
const manifest = await readFile(join(runtime, 'package.json'));
const selected = JSON.parse(manifest).dependencies['@deepseek-ai/dsh'];
const lockPath = join(runtime, 'package-lock.json');
const lock = await readFile(lockPath).catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const fileRules = dev
  ? ''
  : await readFile(new URL('./runtime-files.mjs', import.meta.url));
const patchRecipe = await readFile(
  new URL('./runtime-patches.mjs', import.meta.url),
);
const patchBytes = await readFile(
  join(runtime, 'patches', `dsh-${selected}.json`),
);
const patches = JSON.parse(patchBytes);
const registry =
  process.env.npm_config_registry ||
  process.env.NPM_CONFIG_REGISTRY ||
  'https://registry.npmmirror.com/';

const pluginPatch = 'plugins/cordis.patch.yml';
const pluginPatchBytes = Buffer.concat(
  await Promise.all([
    readFile(join(runtime, 'cordis.shared.patch.yml')),
    readFile(join(runtime, 'desktop/cordis.patch.yml')),
  ]),
);
const plugins = JSON.parse(
  await readFile(join(runtime, 'desktop/plugins.json'), 'utf8'),
);

if (!lock) throw new Error('准备运行包需要 runtime/package-lock.json');
const output = dev ? join(root, 'work/dev/components') : out;
const dependencies = join(root, 'work/cache/runtime-dependencies');
const nodeCache = join(root, 'work/cache/node');
const cliToolsCache = join(root, 'work/cache/cli-tools');
const inputs = await toolchainInputs();
const nodeLock = JSON.parse(inputs[0]);
const cliToolsLock = JSON.parse(inputs[1]);
const nodeMajor = String(nodeLock.version).split('.')[0];
const installFlags = [
  '--omit=dev',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
  '--replace-registry-host=always',
];
const dependencyKey = createHash('sha256')
  .update(manifest)
  .update(lock)
  .update(hostTarget)
  .update(nodeMajor)
  .update(JSON.stringify(installFlags))
  .digest('hex');
const baseDirName = `dsh-${selected}`;
const base = join(dependencies, baseDirName);
const baseFingerprint = join(base, '.fingerprint');
const archiveOptions = {
  portable: true,
  mtime: new Date('2026-01-01T00:00:00Z'),
};
const compressionLevel = dev ? 1 : 9;
const compression = () =>
  createZstdCompress({
    params: { [constants.ZSTD_c_compressionLevel]: compressionLevel },
  });
const archiveRecipe = digest(
  JSON.stringify(archiveOptions),
  compression.toString(),
  String(compressionLevel),
  process.versions.node,
  'tar-zstd-v1',
);
const patchFiles = patches.map((patch) => ({
  target: join('node_modules', patch.package, patch.file).replaceAll('\\', '/'),
  manifest: join('node_modules', patch.package, 'package.json'),
}));
const targets = [
  ...new Set(
    patchFiles
      .map((file) => file.target)
      .filter((file) => dev || !excludedRuntimeFile(file)),
  ),
].sort();
await mkdir(output, { recursive: true });
await using scratch = await mkdtempDisposable(join(output, '.prepare-'));

// 随包工具归档与 DSH 安装树独立命中缓存。任一需要 Node 时才解包，同次准备只解包一次。
let stagedNode;
function runtimeNode() {
  return (stagedNode ??= prepareNode(nodeCache, scratch.path, nodeLock));
}

const components = {};
components.toolchains = await archiveComponent(
  'toolchains',
  digest(...inputs, hostTarget),
  ['toolchains'],
  async () =>
    prepareToolchains(
      await runtimeNode(),
      scratch.path,
      cache,
      registry,
      cliToolsCache,
    ),
  { showProgress: true },
);
components.base = await archiveComponent(
  'base',
  digest(
    dependencyKey,
    fileRules,
    JSON.stringify(targets),
    baseFilter.toString(),
  ),
  ['package.json', 'node_modules'],
  async () => {
    await prepareDependencies();
    return { cwd: base, filter: baseFilter };
  },
  { showProgress: true },
);

if (targets.length) {
  components.patches = await archiveComponent(
    'patches',
    digest(dependencyKey, patchBytes, patchRecipe, JSON.stringify(targets)),
    targets,
    async () => {
      await prepareDependencies();
      const stage = join(scratch.path, 'patches');
      const files = new Set(
        patchFiles.flatMap((file) => [file.target, file.manifest]),
      );
      for (const file of files) {
        await mkdir(dirname(join(stage, file)), { recursive: true });
        await copyFile(join(base, file), join(stage, file));
      }
      await applyRuntimePatches(stage, patches);
      return { cwd: stage };
    },
  );
}
const devPluginInputs = dev
  ? digest(
      selected,
      hostTarget,
      nodeTarget,
      process.env.NODE_ENV ?? '',
      await readFile(join(root, 'package.json')),
      await readFile(join(root, 'pnpm-workspace.yaml')),
      await readFile(join(root, 'pnpm-lock.yaml')),
      await readFile(new URL('./runtime-plugins.mjs', import.meta.url)),
      await readFile(new URL('./runtime-npm.mjs', import.meta.url)),
      buildPlugin.toString(),
    )
  : null;
const sharedSources = join(root, 'packages');
const sharedDigest = dev ? await sourceDigest(sharedSources) : null;
const pluginComponents = await Promise.all(
  plugins.map(async (name) => {
    const directory = `plugins/${name}`;
    const source = join(root, 'bundled-plugins', name);
    const packed = dev ? null : await buildPlugin(name, source);
    const sourceKey = dev
      ? digest(
          await sourceDigest(source),
          name === 'wingmate-devtools'
            ? await sourceDigest(join(root, 'plugins/dsh-plugin-demo'))
            : '',
        )
      : null;
    const inputs = dev
      ? digest(devPluginInputs, sharedDigest, sourceKey)
      : digest(await readFile(packed));
    const component = await archiveComponent(
      name,
      inputs,
      [directory],
      async () => {
        const archive = packed ?? (await buildPlugin(name, source));
        if (
          dev &&
          (sourceKey !==
            digest(
              await sourceDigest(source),
              name === 'wingmate-devtools'
                ? await sourceDigest(join(root, 'plugins/dsh-plugin-demo'))
                : '',
            ) ||
            sharedDigest !== (await sourceDigest(sharedSources)))
        ) {
          throw new Error(
            `准备期间插件源码已变化，请重新准备开发运行时: ${name}`,
          );
        }
        const stage = join(scratch.path, name);
        const plugin = join(stage, directory);
        await mkdir(plugin, { recursive: true });
        await tar.x({ file: archive, cwd: plugin, strip: 1, strict: true });
        return { cwd: stage };
      },
    );
    return [name, component];
  }),
);
for (const [name, component] of pluginComponents) {
  components[name] = component;
}
components.config = await archiveComponent(
  'config',
  digest(pluginPatchBytes),
  [pluginPatch],
  async () => {
    await mkdir(join(scratch.path, 'plugins'), { recursive: true });
    await writeFile(join(scratch.path, pluginPatch), pluginPatchBytes);
    return { cwd: scratch.path };
  },
);
await publish(
  'manifest.json',
  JSON.stringify(
    {
      format: 1,
      target: hostTarget,
      node_arch: process.arch,
      components,
    },
    null,
    2,
  ) + '\n',
);
const pruned = await prunePreparedCache({
  outputDir: output,
  components,
  activeScratchName: basename(scratch.path),
  dependenciesDir: dependencies,
  keepDependencyDir: baseDirName,
  nodeCacheDir: nodeCache,
  nodeLock,
  cliToolsCacheDir: cliToolsCache,
  cliToolsLock,
});
if (pruned.length) {
  console.log(`已清理旧缓存: ${pruned.length} 项`);
}

function digest(...values) {
  const hash = createHash('sha256');
  for (const value of values) {
    const bytes = Buffer.from(value);
    hash.update(String(bytes.length)).update(':').update(bytes);
  }
  return hash.digest('hex');
}

async function sourceDigest(directory) {
  const files = [];
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) =>
    left.name < right.name ? -1 : Number(left.name > right.name),
  );
  for (const entry of entries) {
    if (['node_modules', 'dist', '.dev', '.git'].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push([entry.name, await sourceDigest(path)]);
    else if (entry.isFile())
      files.push([entry.name, digest(await readFile(path))]);
  }
  return digest(JSON.stringify(files));
}

async function buildPlugin(name, source) {
  const build = spawnNpm(['run', 'build', '--if-present'], {
    cwd: source,
    stdio: 'inherit',
  });
  const [buildStatus] = await once(build, 'close');
  if (buildStatus !== 0) throw new Error(`插件编译失败: ${name}`);
  const pack = spawnNpm(
    [
      'pack',
      '--ignore-scripts',
      '--pack-destination',
      scratch.path,
      '--cache',
      cache,
      '--json',
    ],
    { cwd: source, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  let packed = '';
  pack.stdout.setEncoding('utf8');
  pack.stdout.on('data', (chunk) => {
    packed += chunk;
  });
  const [packStatus] = await once(pack, 'close');
  if (packStatus !== 0) throw new Error(`插件打包失败: ${name}`);
  const [{ filename }] = JSON.parse(packed);
  const archive = join(scratch.path, filename);
  await validatePluginArchive(archive, selected);
  console.log(`插件包检查通过: ${name}`);
  return archive;
}

async function prepareDependencies() {
  if (
    existsSync(join(base, 'node_modules/@deepseek-ai/dsh/lib/bin.js')) &&
    (await readOptional(baseFingerprint)) === dependencyKey
  )
    return;
  await mkdir(dependencies, { recursive: true });
  await using installTree = await mkdtempDisposable(
    join(dependencies, '.install-'),
  );
  await install(installTree.path);
  await writeFile(join(installTree.path, '.fingerprint'), dependencyKey);
  await rm(base, { recursive: true, force: true });
  await rename(installTree.path, base);
}

function baseFilter(path, entry) {
  const normalized = path.replaceAll('\\', '/');
  if (
    (!dev && normalized === 'node_modules/.bin') ||
    targets.includes(normalized)
  )
    return false;
  return dev || !entry.isFile() || !excludedRuntimeFile(normalized);
}

function createLineProgress(
  stream = process.stderr,
  { nonTtyIntervalMs = 5000 } = {},
) {
  const terminal = Boolean(stream.isTTY);
  let active = false;
  let lastUpdate = terminal ? 0 : Date.now();

  function clear() {
    if (!active) return;
    stream.cursorTo(0);
    stream.clearLine(0);
    active = false;
  }

  function update(text, { force = false, final = false } = {}) {
    const now = Date.now();
    if (
      !force &&
      !final &&
      now - lastUpdate < (terminal ? 350 : nonTtyIntervalMs)
    )
      return;
    clear();
    active = terminal && !final;
    const outputText = active
      ? fitTerminalWidth(text, Math.max(20, (stream.columns || 80) - 2))
      : text;
    stream.write(`${outputText}${active ? '' : '\n'}`);
    lastUpdate = now;
  }

  return { clear, update, terminal };
}

async function archiveComponent(
  name,
  input,
  paths,
  prepare,
  { showProgress = false } = {},
) {
  const key = digest(
    archiveRecipe,
    input,
    JSON.stringify(paths),
    prepare.toString(),
  );
  const stamp = `${name}.sha256`;
  const cached = await readOptional(join(output, stamp));
  if (cached) {
    const [oldKey, sha256] = cached.trim().split('\n');
    const path = join(output, `${name}-${sha256}.tar.zst`);
    if (
      oldKey === key &&
      /^[0-9a-f]{64}$/.test(sha256) &&
      existsSync(path) &&
      sha256 === (await archiveDigest(path))
    ) {
      console.log(`复用运行组件: ${name}`);
      return { sha256, paths };
    }
  }
  const options = await prepare();
  const partial = join(scratch.path, `${name}.tar.zst`);
  const progress = showProgress ? createLineProgress() : null;
  const startedAt = Date.now();
  let rawBytes = 0;
  const statusLine = () =>
    `打包运行组件: ${name} · 已读取 ${formatBytes(rawBytes)} · 已用 ${Math.floor((Date.now() - startedAt) / 1000)}s`;
  const streams = [tar.create({ ...archiveOptions, ...options }, paths)];
  let heartbeat = null;
  if (progress) {
    progress.update(`正在打包运行组件: ${name}...`, { force: true });
    streams.push(
      new Transform({
        transform(chunk, _encoding, callback) {
          rawBytes += chunk.length;
          progress.update(statusLine());
          callback(null, chunk);
        },
      }),
    );
    if (progress.terminal) {
      heartbeat = setInterval(() => {
        if (rawBytes > 0) progress.update(statusLine(), { force: true });
      }, 1000);
      heartbeat.unref();
    }
  }
  streams.push(compression(), createWriteStream(partial));
  try {
    await pipeline(...streams);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    progress?.clear();
  }
  const sha256 = await archiveDigest(partial);
  const size = (await stat(partial)).size;
  await rename(partial, join(output, `${name}-${sha256}.tar.zst`));
  await publish(stamp, `${key}\n${sha256}\n`);
  console.log(`已打包运行组件: ${name} (${formatBytes(size)})`);
  return { sha256, paths };
}

async function readOptional(path) {
  return readFile(path, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function publish(name, content) {
  const destination = join(output, name);
  if ((await readOptional(destination)) === content) return;
  const partial = join(scratch.path, name);
  await writeFile(partial, content);
  await rename(partial, destination);
}

async function archiveDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function install(stage) {
  await writeFile(join(stage, 'package.json'), manifest);
  if (lock) await writeFile(join(stage, 'package-lock.json'), lock);
  const loglevel =
    process.env.npm_config_loglevel || process.env.NPM_CONFIG_LOGLEVEL;
  const command = lock ? 'ci' : 'install';
  const args = [
    command,
    ...installFlags,
    '--prefer-offline',
    '--cache',
    cache,
    `--registry=${registry}`,
    '--progress',
    `--loglevel=${loglevel || 'http'}`,
  ];
  const { node, npm: cli } = await runtimeNode();
  console.log(
    `安装 DSH ${selected} 运行依赖 (随包 Node ${nodeLock.version}, npm ${command}, npm 源 ${new URL(registry).host})`,
  );
  const outputMode = loglevel ? 'inherit' : 'pipe';
  const progressHook = pathToFileURL(
    fileURLToPath(new URL('./runtime-npm-progress.mjs', import.meta.url)),
  ).href;
  const spawnArgs = loglevel
    ? [cli, ...args]
    : ['--import', progressHook, cli, ...args];
  const installProcess = spawn(node, spawnArgs, {
    cwd: stage,
    env: loglevel ? npmEnv() : { ...npmEnv(), WINGMATE_NPM_PROGRESS_IPC: '1' },
    windowsHide: true,
    stdio: loglevel
      ? ['ignore', outputMode, outputMode]
      : ['ignore', outputMode, outputMode, 'ipc'],
  });
  const progress = createLineProgress(process.stderr, {
    nonTtyIntervalMs: 3000,
  });
  const startedAt = Date.now();
  let fetched = 0;
  let cacheChecks = 0;
  let downloadState = {
    activeCount: 0,
    primary: null,
    speed: 0,
    completedPackages: 0,
    completedBytes: 0,
  };
  const statusLine = (final = false) =>
    formatInstallProgress({
      ...downloadState,
      completedPackages: Math.max(downloadState.completedPackages, fetched),
      cacheChecks,
      elapsedSec: Math.floor((Date.now() - startedAt) / 1000),
      final,
    });
  const hasProgress = () =>
    Boolean(
      downloadState.activeCount ||
        downloadState.completedPackages ||
        fetched ||
        cacheChecks,
    );
  const heartbeat =
    !loglevel && progress.terminal
      ? setInterval(() => {
          if (hasProgress()) progress.update(statusLine(), { force: true });
        }, 1000)
      : null;
  heartbeat?.unref();
  if (!loglevel) {
    installProcess.on('message', (message) => {
      if (message?.type !== 'npm-download-progress') return;
      downloadState = message;
      progress.update(statusLine());
    });
    createInterface({ input: installProcess.stderr }).on('line', (line) => {
      const message = stripVTControlCharacters(line);
      if (/^npm http fetch GET (?:2\d\d|304) /.test(message)) fetched++;
      else if (message.startsWith('npm http cache ')) cacheChecks++;
      else {
        progress.clear();
        console.error(line);
        return;
      }
      progress.update(statusLine());
    });
    createInterface({ input: installProcess.stdout }).on('line', (line) => {
      progress.clear();
      console.log(line);
    });
  }
  let status;
  try {
    [status] = await once(installProcess, 'close');
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (hasProgress()) progress.update(statusLine(true), { final: true });
    else progress.clear();
  }
  if (status !== 0) throw new Error('DSH 运行依赖安装失败');
  if (!lock) await copyFile(join(stage, 'package-lock.json'), lockPath);
  const installedDsh = JSON.parse(
    await readFile(
      join(stage, 'node_modules/@deepseek-ai/dsh/package.json'),
      'utf8',
    ),
  );
  if (installedDsh.version !== selected)
    throw new Error('安装的 DSH 版本与声明不一致');
}
