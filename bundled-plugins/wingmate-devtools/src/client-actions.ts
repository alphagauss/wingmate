import { apiPath } from './operations.ts';
import type { BuildResult, Project } from './projects.ts';

export type DevtoolsPostPayload =
  | { action: 'register'; directory: string }
  | { action: 'build' | 'forget'; name: string };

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
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || '操作失败');
  return value;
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
