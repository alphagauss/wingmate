import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { packageCommand, runCommand } from './process.ts';
import type { Invocation, Runner } from './process.ts';

export type Project = { name: string; directory: string };
export type Bundle = {
  name: string;
  enabled: boolean;
  removable: boolean;
  source?: string;
  installed?: boolean;
  availability?: 'profile' | 'installation' | 'missing';
  error?: unknown;
};
export type Application = { application: string; [key: string]: unknown };
export type Manager = {
  listBundles(): Promise<Bundle[]>;
  installBundle(
    spec: string,
    options: { enabled: boolean; requestId: string },
  ): Promise<Application>;
  cancelInstall(requestId: string): Promise<unknown>;
  removeBundle(name: string): Promise<Application>;
  setBundleEnabled(name: string, enabled: boolean): Promise<Application>;
};
type Manifest = {
  name: string;
  version: string;
  scripts?: { build?: string };
  dsh?: { bundle?: { patch?: unknown } };
  dependencies?: unknown;
  devDependencies?: unknown;
  optionalDependencies?: unknown;
  peerDependencies?: unknown;
  peerDependenciesMeta?: unknown;
  overrides?: unknown;
  pnpm?: unknown;
  packageManager?: unknown;
};
export type BuildResult = {
  name: string;
  stage: string;
  log: string;
  result?: Application;
  error?: string;
  archive?: string;
  unchanged?: boolean;
};
export type UninstallResult = {
  name: string;
  removed: boolean;
  uninstalled: boolean;
  result?: Application;
};
type Options = {
  storage: string;
  manager: Manager;
  packageManager?: Invocation;
  runner?: Runner;
};

async function computeInstallFingerprint(
  directory: string,
  manifest: Manifest,
): Promise<string | null> {
  const [rootLock, installedLock, modulesYaml, workspaceYaml] =
    await Promise.all([
      readFile(join(directory, 'pnpm-lock.yaml'), 'utf8').catch(() => null),
      readFile(
        join(directory, 'node_modules', '.pnpm', 'lock.yaml'),
        'utf8',
      ).catch(() => null),
      readFile(join(directory, 'node_modules', '.modules.yaml'), 'utf8').catch(
        () => null,
      ),
      readFile(join(directory, 'pnpm-workspace.yaml'), 'utf8').catch(
        () => null,
      ),
    ]);
  if (rootLock === null || installedLock === null || modulesYaml === null) {
    return null;
  }
  const normalizedRoot = rootLock.replaceAll('\r\n', '\n');
  if (normalizedRoot !== installedLock.replaceAll('\r\n', '\n')) return null;
  const depsSnapshot = JSON.stringify({
    dependencies: manifest.dependencies ?? null,
    devDependencies: manifest.devDependencies ?? null,
    optionalDependencies: manifest.optionalDependencies ?? null,
    peerDependencies: manifest.peerDependencies ?? null,
    peerDependenciesMeta: manifest.peerDependenciesMeta ?? null,
    overrides: manifest.overrides ?? null,
    pnpm: manifest.pnpm ?? null,
    packageManager: manifest.packageManager ?? null,
  });
  return createHash('sha256')
    .update(
      [
        depsSnapshot,
        normalizedRoot,
        modulesYaml.replaceAll('\r\n', '\n'),
        workspaceYaml ? workspaceYaml.replaceAll('\r\n', '\n') : '',
      ].join('\0'),
    )
    .digest('hex');
}

export function createProjects({
  storage,
  manager,
  packageManager,
  runner = runCommand,
}: Options) {
  const file = join(storage, 'sources.json');
  let loaded: Promise<Project[]> | undefined;
  let writing = Promise.resolve();
  const running = new Map<string, string>();
  const verifiedInstalls = new Map<string, string>();
  const removing = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const lifetime = new AbortController();

  function read(): Promise<Project[]> {
    return (loaded ??= readFile(file, 'utf8')
      .then((text) => JSON.parse(text) as Project[])
      .catch((error) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      }));
  }
  async function save(projects: Project[]) {
    await mkdir(storage, { recursive: true });
    const temporary = file + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(projects, null, 2));
    try {
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    loaded = Promise.resolve(projects);
  }
  function edit<T>(operation: () => Promise<T>): Promise<T> {
    const next = writing.then(operation);
    writing = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  async function readManifest(
    directory: string,
    buildRequired = true,
  ): Promise<Manifest> {
    const value = JSON.parse(
      await readFile(join(directory, 'package.json'), 'utf8'),
    ) as Manifest;
    if (
      typeof value.name !== 'string' ||
      !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(value.name) ||
      typeof value.version !== 'string' ||
      !value.dsh?.bundle?.patch ||
      (buildRequired && !value.scripts?.build)
    ) {
      throw new Error(
        '目录必须是声明名称、版本、dsh.bundle 和 build 命令的插件项目',
      );
    }
    return value;
  }

  async function findIndependentBundle(name: string) {
    const installed = (await manager.listBundles()).find(
      (bundle) => bundle.name === name,
    );
    if (name === 'dsh-wingmate-devtools' || installed?.removable === false)
      throw new Error('随包插件通过 Wingmate 更新，请选择独立插件源码');
    return installed;
  }

  async function install(spec: string, enabled: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    const requestId = randomUUID();
    let cancellation: Promise<unknown> | undefined;
    const cancel = () => {
      cancellation = manager.cancelInstall(requestId).catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const operation = manager.installBundle(spec, { enabled, requestId });
      if (signal.aborted) cancel();
      return await operation;
    } finally {
      signal.removeEventListener('abort', cancel);
      await cancellation;
    }
  }

  async function build(
    name: string,
    caller: AbortSignal,
  ): Promise<BuildResult> {
    lifetime.signal.throwIfAborted();
    if (running.has(name)) throw new Error('这个插件正在编译更新');
    if (removing.has(name)) throw new Error('这个插件正在移除卸载');
    running.set(name, '检查插件项目');
    const signal = AbortSignal.any([
      caller,
      lifetime.signal,
      AbortSignal.timeout(10 * 60_000),
    ]);
    const report: BuildResult = { name, stage: 'prepare', log: '' };
    const log = (text: string) => {
      report.log = stripVTControlCharacters(report.log + text).slice(-32_768);
      running.set(
        name,
        report.log
          .trimEnd()
          .split(/[\r\n]/)
          .at(-1) || '',
      );
    };
    let temporary: string | undefined;
    try {
      const project = (await read()).find((item) => item.name === name);
      if (!project) throw new Error('请先关联插件源码目录');
      const before = await readManifest(project.directory);
      if (before.name !== name)
        throw new Error('源码包名已变化，请重新关联目录');
      await findIndependentBundle(before.name);
      const pnpm = packageManager ?? packageCommand('pnpm');
      const pnpmForBuild: Invocation = {
        ...pnpm,
        env: { ...pnpm.env, WINGMATE_BUILD_TARGET: 'dsh' },
      };
      report.stage = 'dependencies';
      const locked = await stat(join(project.directory, 'pnpm-lock.yaml')).then(
        () => true,
        (error) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      );
      const existingFingerprint = locked
        ? await computeInstallFingerprint(project.directory, before)
        : null;
      if (
        existingFingerprint &&
        verifiedInstalls.get(project.directory) === existingFingerprint
      ) {
        log('依赖未变化，跳过 pnpm install\n');
      } else {
        log(
          '准备依赖：pnpm install' +
            (locked ? ' --frozen-lockfile' : '') +
            '\n',
        );
        await runner(
          pnpmForBuild,
          ['install', ...(locked ? ['--frozen-lockfile'] : [])],
          project.directory,
          signal,
          log,
        );
        if (locked) {
          const verified = await computeInstallFingerprint(
            project.directory,
            before,
          );
          if (verified) verifiedInstalls.set(project.directory, verified);
          else verifiedInstalls.delete(project.directory);
        }
      }
      report.stage = 'build';
      log('\n编译插件：pnpm run build\n');
      await runner(
        pnpmForBuild,
        ['run', 'build'],
        project.directory,
        signal,
        log,
      );
      signal.throwIfAborted();
      const after = await readManifest(project.directory);
      if (after.name !== name || after.version !== before.version)
        throw new Error('构建期间包名或版本发生变化，请重新执行');
      report.stage = 'pack';
      log('\n打包插件：npm pack --ignore-scripts\n');
      await mkdir(join(storage, 'packages'), { recursive: true });
      temporary = await mkdtemp(join(storage, 'packages', '.pack-'));
      let packOutput = '';
      const output = await runner(
        packageCommand('npm'),
        ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary],
        project.directory,
        signal,
        (chunk, stream) => {
          if (stream === 'stderr') log(chunk);
          else packOutput = (packOutput + chunk).slice(-32_768);
        },
      ).catch((error) => {
        if (packOutput) log(packOutput);
        throw error;
      });
      const packed = JSON.parse(output) as {
        name: string;
        version: string;
        filename: string;
      }[];
      if (
        packed.length !== 1 ||
        packed[0].name !== name ||
        packed[0].version !== before.version ||
        basename(packed[0].filename) !== packed[0].filename
      )
        throw new Error('打包结果与项目声明不一致');
      log('打包完成：' + packed[0].filename + '\n');
      const source = join(temporary, packed[0].filename);
      const hash = createHash('sha256')
        .update(await readFile(source))
        .digest('hex');
      const archive = join(storage, 'packages', hash + '.tgz');
      signal.throwIfAborted();
      report.stage = 'install';
      const installed = await findIndependentBundle(name);
      report.archive = archive;
      let unchanged = false;
      if (
        installed?.installed === true &&
        installed.availability === 'profile' &&
        !installed.error &&
        installed.source?.startsWith('file:') &&
        isAbsolute(installed.source.slice(5))
      ) {
        const [currentPath, archivePath] = await Promise.all([
          realpath(installed.source.slice(5)).catch(() => undefined),
          realpath(archive).catch(() => undefined),
        ]);
        if (currentPath && currentPath === archivePath) {
          // Check before moving: replacing the saved archive would hide corruption.
          const content = await readFile(currentPath).catch(() => undefined);
          unchanged =
            content !== undefined &&
            createHash('sha256').update(content).digest('hex') === hash;
        }
      }
      signal.throwIfAborted();
      if (unchanged) {
        report.unchanged = true;
        log('\n内容未变化，无需更新；保留当前插件的启停状态。\n');
        return report;
      }
      await rename(source, archive);
      log('\n正在通过 DSH 安装并应用插件…\n');
      report.result = await install(
        archive,
        installed?.enabled ?? true,
        signal,
      );
      return report;
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
      return report;
    } finally {
      if (temporary)
        await rm(temporary, { recursive: true, force: true }).catch((error) =>
          log('\n临时打包目录清理失败：' + error.message),
        );
      running.delete(name);
    }
  }

  async function uninstall(
    name: string,
    caller: AbortSignal,
  ): Promise<UninstallResult> {
    lifetime.signal.throwIfAborted();
    caller.throwIfAborted();
    if (running.has(name)) throw new Error('编译期间不能移除并卸载插件');
    if (removing.has(name)) throw new Error('这个插件正在移除卸载');
    removing.add(name);
    const signal = AbortSignal.any([caller, lifetime.signal]);
    try {
      const project = (await read()).find((item) => item.name === name);
      if (!project) throw new Error('未找到已关联的插件项目');
      const installed = (await manager.listBundles()).find(
        (bundle) => bundle.name === name,
      );
      if (name === 'dsh-wingmate-devtools' || installed?.removable === false)
        throw new Error('随包插件不能在此卸载');
      signal.throwIfAborted();
      let result: Application | undefined;
      let uninstalled = false;
      if (installed && installed.installed !== false) {
        result = await manager.removeBundle(name);
        if (
          result.application !== 'applied' &&
          result.application !== 'restart-required' &&
          result.application !== 'overridden'
        ) {
          return { name, removed: false, uninstalled: false, result };
        }
        uninstalled = true;
      }
      await edit(async () => {
        await save((await read()).filter((item) => item.name !== name));
      });
      return { name, removed: true, uninstalled, result };
    } finally {
      removing.delete(name);
    }
  }

  return {
    async preview(directory: string, caller: AbortSignal) {
      const signal = AbortSignal.any([caller, lifetime.signal]);
      signal.throwIfAborted();
      if (!isAbsolute(directory))
        throw new Error('请输入开发产物目录的绝对路径');
      const resolved = await realpath(directory);
      const value = await readManifest(resolved, false);
      const current = await findIndependentBundle(value.name);
      const operation = (async () => {
        if (
          current?.source?.startsWith('link:') &&
          (await realpath(current.source.slice(5)).catch(() => undefined)) ===
            resolved
        ) {
          return manager.setBundleEnabled(value.name, true);
        }
        if (current) {
          const removed = await manager.removeBundle(value.name);
          if (removed.application !== 'applied') return removed;
        }
        return install('link:' + resolved, true, signal);
      })();
      pending.add(operation);
      try {
        return await operation;
      } finally {
        pending.delete(operation);
      }
    },
    async list() {
      return (await read()).map((project) => ({
        ...project,
        building: running.has(project.name) || removing.has(project.name),
        latestLine:
          running.get(project.name) ??
          (removing.has(project.name) ? '正在卸载插件…' : undefined),
      }));
    },
    register(directory: string) {
      return edit(async () => {
        if (!isAbsolute(directory)) throw new Error('请输入源码目录的绝对路径');
        const resolved = await realpath(directory);
        const value = await readManifest(resolved);
        await findIndependentBundle(value.name);
        if (running.has(value.name))
          throw new Error('编译期间不能修改源码关联');
        if (removing.has(value.name))
          throw new Error('卸载期间不能修改源码关联');
        const project = { name: value.name, directory: resolved };
        await save([
          ...(await read()).filter((item) => item.name !== value.name),
          project,
        ]);
        return project;
      });
    },
    forget(name: string) {
      return edit(async () => {
        if (running.has(name)) throw new Error('编译期间不能移除源码关联');
        if (removing.has(name)) throw new Error('卸载期间不能移除源码关联');
        await save((await read()).filter((item) => item.name !== name));
      });
    },
    uninstall(name: string, signal: AbortSignal) {
      const operation = uninstall(name, signal);
      pending.add(operation);
      void operation.finally(() => pending.delete(operation)).catch(() => {});
      return operation;
    },
    build(name: string, signal: AbortSignal) {
      const operation = build(name, signal);
      pending.add(operation);
      void operation.finally(() => pending.delete(operation)).catch(() => {});
      return operation;
    },
    async dispose() {
      lifetime.abort(new Error('开发辅助插件已停止'));
      await Promise.allSettled([...pending, writing]);
    },
  };
}
