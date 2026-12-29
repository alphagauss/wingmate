// 通过 diagnostics_channel 无侵入观测 npm 子进程的 tarball 实时下载进度。
import { subscribe } from 'node:diagnostics_channel';

const SPEED_WINDOW_MS = 2500;
const SPEED_BUCKET_MS = 250;
const EMIT_INTERVAL_MS = 350;

export function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatSpeed(bytesPerSec) {
  return `${formatBytes(Math.max(0, Math.round(bytesPerSec)))}/s`;
}

export function parsePackageName(requestPath) {
  if (typeof requestPath !== 'string') return '';
  const pathname = requestPath.split('?')[0];
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // 保留原始路径继续解析。
  }
  const cdnMatch = decoded.match(/^\/packages\/(@[^/]+\/[^/]+|[^/]+)\//);
  if (cdnMatch) return cdnMatch[1];
  const registryMatch = decoded.match(/^\/(@[^/]+\/[^/]+|[^/]+)\/-\//);
  if (registryMatch) return registryMatch[1];
  const filename = decoded.split('/').at(-1) || '';
  return filename.replace(/\.tgz$/i, '');
}

function charDisplayWidth(codePoint) {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function fitTerminalWidth(text, maxColumns) {
  if (!Number.isFinite(maxColumns) || maxColumns <= 4) return text;
  let width = 0;
  let result = '';
  for (const ch of text) {
    const chWidth = charDisplayWidth(ch.codePointAt(0));
    if (width + chWidth > maxColumns - 1) return `${result}…`;
    result += ch;
    width += chWidth;
  }
  return result;
}

export function formatInstallProgress({
  activeCount = 0,
  primary = null,
  speed = 0,
  completedPackages = 0,
  completedBytes = 0,
  cacheChecks = 0,
  elapsedSec = 0,
  final = false,
}) {
  if (!final && primary) {
    const more = activeCount > 1 ? ` (+${activeCount - 1})` : '';
    const sizePart =
      primary.total > 0
        ? `${formatBytes(primary.loaded)}/${formatBytes(primary.total)} (${Math.min(100, Math.floor((primary.loaded * 100) / primary.total))}%)`
        : formatBytes(primary.loaded);
    const parts = [`下载 ${primary.name}${more}`, sizePart];
    if (speed > 0) parts.push(formatSpeed(speed));
    if (completedPackages > 0) parts.push(`已完 ${completedPackages} 包`);
    parts.push(`${elapsedSec}s`);
    return parts.join(' · ');
  }
  const parts = ['依赖获取'];
  if (completedPackages > 0) {
    const bytesLabel =
      completedBytes > 0 ? ` (${formatBytes(completedBytes)})` : '';
    parts.push(`已下载 ${completedPackages} 包${bytesLabel}`);
  }
  if (cacheChecks > 0) parts.push(`缓存检查 ${cacheChecks} 次`);
  if (!final && (completedPackages > 0 || cacheChecks > 0))
    parts.push('解压写入中');
  parts.push(`已用 ${elapsedSec}s`);
  return parts.join(' · ');
}

function attachNpmProgressHook() {
  const active = new Map();
  const samples = [];
  let nextId = 1;
  let completedPackages = 0;
  let completedBytes = 0;
  let lastEmit = 0;
  let dirty = false;

  function pruneSamples(now) {
    const cutoff = now - SPEED_WINDOW_MS;
    while (samples.length && samples[0].time < cutoff) samples.shift();
  }

  function currentSpeed(now) {
    pruneSamples(now);
    if (!samples.length) return 0;
    let total = 0;
    for (const sample of samples) total += sample.bytes;
    const spanMs = Math.max(500, now - samples[0].time);
    return (total * 1000) / spanMs;
  }

  function pickPrimary() {
    let best = null;
    for (const entry of active.values()) {
      if (!best) {
        best = entry;
        continue;
      }
      if (entry.total > best.total) best = entry;
      else if (entry.total === best.total && entry.loaded > best.loaded)
        best = entry;
    }
    return best
      ? { name: best.name, loaded: best.loaded, total: best.total }
      : null;
  }

  function emitSnapshot(force = false) {
    if (typeof process.send !== 'function' || !process.connected) return;
    const now = Date.now();
    if (!force && now - lastEmit < EMIT_INTERVAL_MS) return;
    lastEmit = now;
    dirty = false;
    try {
      process.send({
        type: 'npm-download-progress',
        activeCount: active.size,
        primary: pickPrimary(),
        speed: active.size > 0 ? currentSpeed(now) : 0,
        completedPackages,
        completedBytes,
      });
    } catch {
      // IPC 通道已关闭时静默忽略。
    }
  }

  const timer = setInterval(() => {
    if (dirty || active.size > 0) emitSnapshot(true);
  }, 500);
  timer.unref();

  subscribe('http.client.request.start', ({ request }) => {
    const pathname = typeof request?.path === 'string' ? request.path : '';
    if (!pathname.split('?')[0].endsWith('.tgz')) return;
    const name = parsePackageName(pathname);
    if (!name) return;

    request.on('response', (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      const id = nextId++;
      const total = Number(res.headers['content-length'] || 0);
      const entry = {
        name,
        loaded: 0,
        total: Number.isFinite(total) && total > 0 ? total : 0,
      };
      active.set(id, entry);
      dirty = true;
      emitSnapshot(true);

      let finished = false;
      function finish(counted) {
        if (finished) return;
        finished = true;
        active.delete(id);
        if (counted) {
          completedPackages++;
          completedBytes += entry.loaded;
        }
        dirty = true;
        emitSnapshot(true);
      }

      const originalPush = res.push;
      res.push = function (chunk, encoding) {
        if (chunk?.length) {
          entry.loaded += chunk.length;
          const bucket =
            Math.floor(Date.now() / SPEED_BUCKET_MS) * SPEED_BUCKET_MS;
          const tail = samples.at(-1);
          if (tail && tail.time === bucket) tail.bytes += chunk.length;
          else samples.push({ time: bucket, bytes: chunk.length });
          dirty = true;
          emitSnapshot(false);
        }
        return originalPush.call(this, chunk, encoding);
      };

      res.once('end', () => finish(true));
      res.once('aborted', () => finish(false));
      res.once('error', () => finish(false));
      res.once('close', () => finish(Boolean(res.complete)));
    });
  });
}

if (
  process.env.WINGMATE_NPM_PROGRESS_IPC === '1' &&
  typeof process.send === 'function'
) {
  attachNpmProgressHook();
}
