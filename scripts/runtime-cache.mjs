// 运行包准备完成后，按受管命名规则清理历史旧缓存与中断残留。
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const LEGACY_HASH_DIR = /^[0-9a-f]{64}$/;
const VERSIONED_DEPS_DIR = /^dsh-.+-[0-9a-f]{12}$/;
const COMPONENT_ARCHIVE = /^[a-z0-9-]+-[0-9a-f]{64}\.tar\.zst$/;
const COMPONENT_STAMP = /^[a-z0-9-]+\.sha256$/;

async function listDirectory(directory) {
  try {
    return await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function pruneDirectory(directory, shouldRemove) {
  const removed = [];
  for (const name of await listDirectory(directory)) {
    if (!shouldRemove(name)) continue;
    const target = join(directory, name);
    await rm(target, { recursive: true, force: true });
    removed.push(target);
  }
  return removed;
}

export async function prunePreparedCache({
  outputDir,
  components,
  activeScratchName,
  dependenciesDir,
  keepDependencyDir,
  nodeCacheDir,
  nodeLock,
  cliToolsCacheDir,
  cliToolsLock,
}) {
  const removed = [];

  if (outputDir && components) {
    const keep = new Set(['manifest.json']);
    if (activeScratchName) keep.add(activeScratchName);
    for (const [name, part] of Object.entries(components)) {
      keep.add(`${name}.sha256`);
      keep.add(`${name}-${part.sha256}.tar.zst`);
    }
    removed.push(
      ...(await pruneDirectory(
        outputDir,
        (name) =>
          !keep.has(name) &&
          (name.startsWith('.prepare-') ||
            COMPONENT_ARCHIVE.test(name) ||
            COMPONENT_STAMP.test(name)),
      )),
    );
  }

  if (dependenciesDir && keepDependencyDir) {
    removed.push(
      ...(await pruneDirectory(
        dependenciesDir,
        (name) =>
          name !== keepDependencyDir &&
          (name.startsWith('.install-') ||
            LEGACY_HASH_DIR.test(name) ||
            VERSIONED_DEPS_DIR.test(name)),
      )),
    );
  }

  if (nodeCacheDir && nodeLock?.version && nodeLock?.archives) {
    const keep = new Set(
      Object.keys(nodeLock.archives).map(
        (asset) => `node-v${nodeLock.version}-${asset}`,
      ),
    );
    removed.push(
      ...(await pruneDirectory(
        nodeCacheDir,
        (name) => name.startsWith('node-v') && !keep.has(name),
      )),
    );
  }

  if (cliToolsCacheDir && cliToolsLock) {
    const keep = new Set();
    for (const tool of Object.values(cliToolsLock)) {
      for (const asset of Object.values(tool?.assets ?? {})) {
        if (asset?.file) keep.add(asset.file);
      }
    }
    removed.push(
      ...(await pruneDirectory(
        cliToolsCacheDir,
        (name) => /^(?:ripgrep-|jq-)/.test(name) && !keep.has(name),
      )),
    );
  }

  return removed;
}
