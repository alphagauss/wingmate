import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
  rm,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { pnpmCommand, runCommand } from './process.ts';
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
  wingmate?: { reuseBuild?: boolean };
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
  unchanged?: boolean;
  result?: Application;
  error?: string;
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

async function fingerprintFiles(
  directory: string,
  output: boolean,
  signal: AbortSignal,
) {
  const hash = createHash('sha256');
  let files = 0;
  async function visit(folder: string) {
    const entries = await readdir(folder, { withFileTypes: true });
    for (const entry of entries.sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      signal.throwIfAborted();
      if (
        folder === directory &&
        !output &&
        ['.git', '.dev', 'node_modules', 'coverage', 'dist'].includes(
          entry.name,
        )
      )
        continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const content = await readFile(path, { signal });
        hash
          .update(path)
          .update('\0')
          .update(createHash('sha256').update(content).digest());
        files++;
      } else throw new Error('不缓存包含链接或特殊文件的项目');
    }
  }
  try {
    await visit(directory);
    return files ? hash.digest('hex') : undefined;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

async function linksTo(current: Bundle | undefined, directory: string) {
  return (
    current?.source?.startsWith('link:') &&
    current.installed !== false &&
    current.availability !== 'missing' &&
    (await realpath(current.source.slice(5)).catch(() => undefined)) ===
      directory
  );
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
  const builds = new Map<
    string,
    { inputs: string; output: string; dependencies: string }
  >();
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

  async function applyLink(
    name: string,
    directory: string,
    signal: AbortSignal,
    current: Bundle | undefined,
    preview = false,
  ) {
    const enabled = preview || (current?.enabled ?? true);
    const linked = await linksTo(current, directory);
    signal.throwIfAborted();
    if (linked) {
      if (current?.error)
        return { application: 'failed', error: current.error };
      return manager.setBundleEnabled(name, enabled);
    }
    if (current && current.installed !== false) {
      const removed = await manager.removeBundle(name);
      if (removed.application !== 'applied') return removed;
    }
    return install('link:' + directory, enabled, signal);
  }

  async function build(
    name: string,
    caller: AbortSignal,
    force: boolean,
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
    const started = performance.now();
    let phaseStart = started;
    let phase = '检查项目';
    const timings: string[] = [];
    function nextPhase(next: string) {
      const now = performance.now();
      timings.push(phase + '：' + Math.round(now - phaseStart) + ' ms');
      phaseStart = now;
      phase = next;
    }
    const previous = builds.get(name);
    builds.delete(name);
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
    try {
      const project = (await read()).find((item) => item.name === name);
      if (!project) throw new Error('请先关联插件源码目录');
      const before = await readManifest(project.directory);
      if (before.name !== name)
        throw new Error('源码包名已变化，请重新关联目录');
      const current = await findIndependentBundle(before.name);
      nextPhase('准备依赖');
      const pnpm = packageManager ?? pnpmCommand();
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
      const reuseDependencies =
        existingFingerprint &&
        verifiedInstalls.get(project.directory) === existingFingerprint;
      if (reuseDependencies) {
        log('依赖未变化，跳过 pnpm install\n');
      } else {
        log(
          '准备依赖：pnpm install' +
            (locked ? ' --frozen-lockfile' : '') +
            '\n',
        );
        await runner(
          { ...pnpm, env: { ...pnpm.env, WINGMATE_SKIP_PREPARE: '1' } },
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
      const dependencies = locked && verifiedInstalls.get(project.directory);
      const dist = join(project.directory, 'dist');
      let inputs: string | undefined;
      if (before.wingmate?.reuseBuild === true && dependencies) {
        nextPhase('检查源码和产物');
        inputs = await fingerprintFiles(project.directory, false, signal);
        if (
          !force &&
          reuseDependencies &&
          inputs &&
          previous?.inputs === inputs &&
          previous.dependencies === dependencies &&
          current?.installed === true &&
          current.availability === 'profile' &&
          !current.error &&
          (await linksTo(current, project.directory)) &&
          previous.output === (await fingerprintFiles(dist, true, signal))
        ) {
          signal.throwIfAborted();
          builds.set(name, previous);
          report.unchanged = true;
          log('源码、依赖和产物未变化，无需更新。\n');
          return report;
        }
      }
      nextPhase('编译插件');
      report.stage = 'build';
      log('\n编译插件：pnpm run build\n');
      await runner(pnpm, ['run', 'build'], project.directory, signal, log);
      signal.throwIfAborted();
      const after = await readManifest(project.directory);
      if (after.name !== name || after.version !== before.version)
        throw new Error('构建期间包名或版本发生变化，请重新执行');
      let output: string | undefined;
      if (inputs) {
        nextPhase('记录构建摘要');
        output = await fingerprintFiles(dist, true, signal);
        if (
          inputs !== (await fingerprintFiles(project.directory, false, signal))
        )
          output = undefined;
      }
      nextPhase('检查安装状态');
      report.stage = 'install';
      const installed = await findIndependentBundle(name);
      nextPhase('应用插件');
      log('\n正在通过 DSH 链接或重新加载项目…\n');
      report.result = await applyLink(
        name,
        project.directory,
        signal,
        installed,
      );
      if (
        inputs &&
        output &&
        dependencies &&
        report.result.application === 'applied' &&
        !signal.aborted
      ) {
        builds.set(name, { inputs, output, dependencies });
      }
      return report;
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
      return report;
    } finally {
      nextPhase('');
      log(
        '\n阶段耗时（后台）\n' +
          timings.join('\n') +
          '\n总耗时：' +
          Math.round(phaseStart - started) +
          ' ms\n',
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
    builds.delete(name);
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
      builds.delete(value.name);
      const operation = applyLink(
        value.name,
        resolved,
        signal,
        await findIndependentBundle(value.name),
        true,
      );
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
        builds.delete(value.name);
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
        builds.delete(name);
        await save((await read()).filter((item) => item.name !== name));
      });
    },
    uninstall(name: string, signal: AbortSignal) {
      const operation = uninstall(name, signal);
      pending.add(operation);
      void operation.finally(() => pending.delete(operation)).catch(() => {});
      return operation;
    },
    build(name: string, signal: AbortSignal, force = false) {
      const operation = build(name, signal, force);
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
