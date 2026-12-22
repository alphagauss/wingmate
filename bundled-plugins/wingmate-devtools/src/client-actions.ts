import { parseResponseError } from '../../../packages/errors/core.js';
import { apiPath } from './operations.ts';
import type { BuildResult, Project, UninstallResult } from './projects.ts';

export type DevtoolsPostPayload =
  | { action: 'register'; directory: string }
  | { action: 'build'; name: string; force?: boolean }
  | { action: 'forget' | 'uninstall'; name: string };

export type DevtoolsPoster = (
  payload: DevtoolsPostPayload,
  signal: AbortSignal,
) => Promise<unknown>;

export async function postDevtoolsAction(
  payload: DevtoolsPostPayload,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
) {
  const response = await fetchImpl(apiPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) throw await parseResponseError(response, '操作失败');
  return response.json();
}

export async function registerAndBuildProject(options: {
  directory: string;
  signal: AbortSignal;
  post: DevtoolsPoster;
  onRegistered(project: Project): Promise<void> | void;
}): Promise<{ project: Project; report: BuildResult }> {
  const project = (await options.post(
    { action: 'register', directory: options.directory },
    options.signal,
  )) as Project;
  await options.onRegistered(project);
  options.signal.throwIfAborted();
  const report = (await options.post(
    { action: 'build', name: project.name },
    options.signal,
  )) as BuildResult;
  return { project, report };
}

export function describeUninstallOutcome(result: UninstallResult): {
  tone: 'neutral' | 'success' | 'warning' | 'danger';
  label: string;
} {
  if (!result.removed) {
    if (result.result?.application === 'cancelled')
      return { tone: 'warning', label: '卸载已取消，已保留关联' };
    return { tone: 'danger', label: '卸载失败，已保留关联' };
  }
  if (!result.uninstalled)
    return { tone: 'neutral', label: '已解除关联（当前未安装）' };
  switch (result.result?.application) {
    case 'applied':
      return { tone: 'success', label: '已解除关联并卸载插件' };
    case 'restart-required':
      return { tone: 'warning', label: '已解除关联，卸载需重启 DSH 后生效' };
    case 'overridden':
      return { tone: 'warning', label: '已解除关联，其他配置仍然生效' };
    default:
      return { tone: 'warning', label: '请检查卸载结果' };
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatCompletedTime(
  timestamp: number,
  now: number = Date.now(),
): string {
  const date = new Date(timestamp);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  const current = new Date(now);
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  if (sameDay) return clock;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`;
}

export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0ms';
  const roundedMs = Math.round(durationMs);
  if (roundedMs < 1000) return `${roundedMs}ms`;
  const tenths = Math.round(roundedMs / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSeconds = Math.round(roundedMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    const parts = [`${hours}h`];
    if (minutes > 0 || seconds > 0) parts.push(`${minutes}m`);
    if (seconds > 0) parts.push(`${seconds}s`);
    return parts.join(' ');
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
