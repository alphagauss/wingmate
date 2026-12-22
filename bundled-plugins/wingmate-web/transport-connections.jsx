/**
 * SSH 与 WSL 连接、检查更新与后台续传组件：
 * 供「我的主机」就地直连和下方「连接方式」页签共用，复用 DSH 原语与低重绘进度条。
 */

const installStageLabels = {
  check: '正在检查连接',
  login: '正在验证身份',
  prepare: '正在准备远端 Wingmate',
  download: '正在下载发行包',
  transfer: '正在传输发行包',
  verify: '正在校验并安装',
  connect: '正在打开工作台',
  ready: '远端 Wingmate 已就绪',
};

const updateStageLabels = {
  check: '正在准备更新',
  login: '正在验证身份',
  prepare: '正在启动新版服务',
  download: '正在下载新版发行包',
  transfer: '正在传输新版发行包',
  verify: '正在校验并替换',
  connect: '正在打开工作台',
  ready: '远端 Wingmate 已更新',
};

const checkStageLabels = {
  check: '正在连接主机',
  login: '正在验证身份',
  prepare: '正在获取远端版本并对比最新版',
};

const runtimeStateLabels = {
  business_running: '业务后台运行中',
  service_running: '管理服务运行中',
  stopped: '服务未启动',
  unknown: '服务状态未知',
};

const progressEvent = 'wingmate:transport-progress';
const stateEvent = 'wingmate:transport-state';
const recordsEvent = 'wingmate:connection-records';
const sshProfilesCacheKey = 'connections.sshProfiles';
const wslStateCacheKey = 'connections.wslState';
let sequence = 0;

function address({ username, host, port }) {
  const name =
    host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return username + '@' + name + ':' + port;
}

function isCancelLocked(stage, operation) {
  return stage === 'verify' || (operation === 'update' && stage === 'prepare');
}

function stageLabel(stage, operation, paused = false) {
  if (stage === 'cancelling') {
    if (paused) return '正在暂停下载';
    return operation === 'update' ? '正在取消更新' : '正在取消连接';
  }
  const map =
    operation === 'check'
      ? checkStageLabels
      : operation === 'update'
        ? updateStageLabels
        : installStageLabels;
  return map[stage] ?? installStageLabels[stage] ?? '正在处理';
}

function formatMib(size) {
  return (size / 1048576).toFixed(1);
}

function formatSizeMib(size) {
  return `${Math.max(1, Math.ceil(size / 1048576))} MiB`;
}

function formatRate(speed) {
  if (!(speed > 0)) return '';
  return speed >= 1048576
    ? ` · ${(speed / 1048576).toFixed(1)} MiB/s`
    : ` · ${Math.max(1, Math.round(speed / 1024))} KiB/s`;
}

function formatPackageMeta(stage, asset, version) {
  const showAsset = stage === 'download' || stage === 'transfer';
  return [showAsset ? asset : null, version].filter(Boolean).join(' · ');
}

import {
  getWindowErrorCenter,
  normalizeError,
} from '../../packages/errors/core.js';

const errorMessageOf = (error) => normalizeError(error).message;
const isCancelledError = (error) => {
  const problem = normalizeError(error);
  return problem.code === 'cancelled' || problem.message === '连接已取消';
};

export function createTransportConnections(react, primitives, ui, viewCache) {
  const { createElement: h, useId, useEffect, useRef, useState } = react;
  const {
    AnimatedRows,
    Button,
    Checkbox,
    IconEyeOffOutlineRegular,
    IconEyeOutlineRegular,
    Input,
    SegmentedControl,
    Tag,
  } = primitives;
  const { ProgressBar, RemoveRecord, SelectMenu, SettingRow, StatusIndicator } =
    ui;

  /** 订阅桌面宿主维护的传输状态快照（支持更新完成就绪态与跨页恢复）。 */
  function useTransportSnapshot(bridge) {
    const [snapshot, setSnapshot] = useState(null);
    const [entering, setEntering] = useState(false);
    const [actionError, setActionError] = useState('');

    useEffect(() => {
      let active = true;
      bridge
        .transportStatus?.()
        .then((initial) => {
          if (active) setSnapshot(initial ?? null);
        })
        .catch(() => {});

      function onState(event) {
        if (!active) return;
        const next = event.detail ?? null;
        setSnapshot(next);
        if (next?.stage !== 'ready') setActionError('');
      }

      window.addEventListener(stateEvent, onState);
      return () => {
        active = false;
        window.removeEventListener(stateEvent, onState);
      };
    }, [bridge]);

    async function enterReady(jobId) {
      if (entering || !bridge.enterReadyTransport) return;
      setEntering(true);
      setActionError('');
      try {
        await bridge.enterReadyTransport(jobId);
      } catch (reason) {
        setActionError(String(reason));
      } finally {
        setEntering(false);
      }
    }

    async function dismissSnapshot(jobId) {
      if (!bridge.cancelTransport) return;
      setActionError('');
      try {
        await bridge.cancelTransport({ jobId });
      } catch (reason) {
        setActionError(String(reason));
      }
    }

    return {
      snapshot,
      entering,
      actionError,
      enterReady,
      dismissSnapshot,
    };
  }

  function useConnection(bridge, onBusy) {
    const active = useRef(null);
    const [progress, setProgress] = useState(null);
    const [paused, setPaused] = useState(null);
    const [message, setMessage] = useState(null);

    useEffect(
      () => () => {
        const job = active.current;
        if (job) {
          job.abandoned = true;
          const keepBackground =
            job.operation === 'install' || job.operation === 'update';
          if (
            !keepBackground &&
            job.stage &&
            !isCancelLocked(job.stage, job.operation)
          ) {
            bridge.cancelTransport(job.id).catch(() => {});
          }
          onBusy?.(false);
        }
      },
      [bridge, onBusy],
    );

    async function run(
      operationFn,
      { operation = 'connect', offer = null, onResume = null } = {},
    ) {
      if (active.current) return;
      const job = {
        id: ++sequence,
        operation,
        offer,
        version: offer?.tag ?? null,
        asset: offer?.asset ?? null,
        completed: 0,
        total: offer?.size ?? null,
        paused: false,
      };
      active.current = job;
      onBusy?.(true);
      setMessage(null);
      setPaused(null);
      setProgress({
        stage: 'check',
        ready: false,
        operation,
        version: job.version,
        asset: job.asset,
      });

      function report(event) {
        const [id, stage, completed, total, bytesPerSecond, version, asset] =
          event.detail;
        if (id !== job.id) return;
        job.stage = stage;
        job.completed = completed ?? job.completed;
        job.total = total ?? job.total;
        if (version) job.version = version;
        if (asset) job.asset = asset;
        if (job.abandoned) {
          const keepBackground =
            job.operation === 'install' || job.operation === 'update';
          if (!keepBackground && !isCancelLocked(stage, job.operation)) {
            bridge.cancelTransport(job.id).catch(() => {});
          }
          return;
        }
        if (!job.cancelling || isCancelLocked(stage, job.operation)) {
          setProgress({
            stage,
            completed,
            total,
            bytesPerSecond,
            version: job.version,
            asset: job.asset,
            ready: true,
            operation: job.operation,
          });
        }
      }

      window.addEventListener(progressEvent, report);
      try {
        const reply = await operationFn(job.id);
        return job.abandoned ? undefined : reply;
      } catch (error) {
        if (!job.abandoned) {
          const cancelled = isCancelledError(error);
          const keepBackground =
            operation === 'install' || operation === 'update';
          const handledBySnapshot =
            keepBackground &&
            !cancelled &&
            Boolean(job.stage && bridge.transportStatus);
          if (cancelled && job.paused) {
            if (onResume) {
              setPaused({
                operation,
                offer: job.offer,
                completed: job.completed ?? 0,
                total: job.total ?? job.offer?.size ?? 0,
                onResume,
              });
            } else {
              setMessage({
                text: '下载已暂停，重新检查更新即可继续下载',
                error: false,
              });
            }
          } else if (!handledBySnapshot) {
            const text = cancelled
              ? operation === 'update'
                ? '已取消更新'
                : operation === 'check'
                  ? '已取消检查更新'
                  : '已取消连接'
              : errorMessageOf(error);
            if (!cancelled) {
              getWindowErrorCenter().reportFailure(
                operation === 'update'
                  ? '远端更新失败'
                  : operation === 'check'
                    ? '检查更新失败'
                    : '远端连接失败',
                error,
                '连接主机',
              );
            }
            setMessage({
              text,
              error: !cancelled,
            });
          }
        }
      } finally {
        window.removeEventListener(progressEvent, report);
        active.current = null;
        if (!job.abandoned) {
          setProgress(null);
          onBusy?.(false);
        }
      }
    }

    async function cancel() {
      const job = active.current;
      if (
        !job?.stage ||
        isCancelLocked(job.stage, job.operation) ||
        job.cancelling
      ) {
        return;
      }
      job.paused =
        job.stage === 'download' &&
        (job.operation === 'update' || job.operation === 'install');
      job.cancelling = true;
      setProgress({
        stage: 'cancelling',
        operation: job.operation,
        paused: job.paused,
        completed: job.completed,
        total: job.total,
        version: job.version,
        asset: job.asset,
      });
      try {
        await bridge.cancelTransport(job.id);
      } catch (error) {
        if (active.current !== job || job.abandoned) return;
        job.paused = false;
        job.cancelling = false;
        setProgress({
          stage: job.stage,
          completed: job.completed,
          total: job.total,
          version: job.version,
          asset: job.asset,
          ready: true,
          operation: job.operation,
        });
        setMessage({ text: errorMessageOf(error), error: true });
        getWindowErrorCenter().reportFailure(
          '取消远端连接失败',
          error,
          '连接主机',
        );
      }
    }

    return {
      progress,
      paused,
      message,
      reset: () => {
        setMessage(null);
        setPaused(null);
      },
      clearPaused: () => setPaused(null),
      setMessage,
      run,
      cancel,
    };
  }

  function CancelConnection({ connection }) {
    const { progress } = connection;
    if (!progress) return null;
    const locked = isCancelLocked(progress.stage, progress.operation);
    const pausing =
      progress.stage === 'download' &&
      (progress.operation === 'update' || progress.operation === 'install');
    const cancelling = progress.stage === 'cancelling';
    const label = locked
      ? progress.operation === 'update'
        ? '正在完成更新'
        : '正在完成安装'
      : cancelling
        ? progress.paused
          ? '正在暂停…'
          : '正在取消…'
        : pausing
          ? '暂停下载'
          : progress.operation === 'update'
            ? '取消更新'
            : progress.operation === 'check'
              ? '取消检查'
              : '取消连接';
    return (
      <Button
        size="sm"
        variant="outline"
        disabled={!progress.ready || locked || cancelling}
        onClick={connection.cancel}
      >
        {label}
      </Button>
    );
  }

  /** 共用更新检查结果卡片：支持未安装、发现新版本、已是最新与无需更新。 */
  function UpdateCheckCard({
    check,
    targetName,
    isCurrentHost = false,
    busy = false,
    onInstall,
    onUpdate,
    onDismiss,
  }) {
    if (!check) return null;
    if (check.result === 'missing') {
      const cacheLabel = check.cached
        ? '已命中本机缓存'
        : check.downloaded > 0
          ? `已下载 ${formatMib(check.downloaded)} MiB`
          : '将从 GitHub 下载';
      return (
        <div className="wm-inset wm-reveal">
          <div className="wm-update-head">
            <span className="wm-sub-title">未检测到 Wingmate</span>
            <Tag tone="neutral">{check.offer.tag}</Tag>
          </div>
          <div className="wm-update-meta wm-tabular">
            <span>{targetName}</span>
            {check.offer.asset && <span>{check.offer.asset}</span>}
            <span>{formatSizeMib(check.offer.size)}</span>
            <span>{cacheLabel}</span>
          </div>
          {check.path && <code className="wm-code">{check.path}</code>}
          {(onInstall || onDismiss) && (
            <div className="wm-actions">
              {onInstall && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() => onInstall(check.offer)}
                >
                  {!check.cached && check.downloaded > 0
                    ? '继续安装并连接'
                    : '安装并连接'}
                </Button>
              )}
              {onDismiss && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={onDismiss}
                >
                  暂不安装
                </Button>
              )}
            </div>
          )}
        </div>
      );
    }

    if (check.result === 'update_available') {
      const badge = check.currentVersion
        ? `v${check.currentVersion} → ${check.offer.tag}`
        : check.offer.tag;
      const stateLabel =
        runtimeStateLabels[check.runtimeState] ?? runtimeStateLabels.unknown;
      const cacheLabel = check.cached
        ? '已命中本机缓存'
        : check.downloaded > 0
          ? `已下载 ${formatMib(check.downloaded)} MiB`
          : '将从 GitHub 下载';
      const notes = [];
      if (check.versionUnrecognized) {
        notes.push('无法识别远端当前版本，可直接覆盖安装最新版。');
      }
      if (check.runtimeState === 'business_running') {
        notes.push('远端后台正在运行，更新时会重启后台并中断当前任务。');
      }
      if (isCurrentHost) {
        notes.push('当前正连接此主机，更新重启会暂时断开工作台。');
      }
      if (check.clearsCustomPath) {
        notes.push('将安装到默认位置并改用默认路径。');
      }
      const actionLabel =
        !check.cached && check.downloaded > 0
          ? '继续下载并更新'
          : check.versionUnrecognized
            ? '重新安装'
            : check.runtimeState === 'business_running' ||
                check.runtimeState === 'service_running'
              ? '更新并重启'
              : '立即更新';
      return (
        <div className="wm-inset wm-reveal">
          <div className="wm-update-head">
            <span className="wm-sub-title">
              {check.versionUnrecognized ? '重新安装最新版' : '发现新版本'}
            </span>
            <Tag tone="warning">{badge}</Tag>
          </div>
          <div className="wm-update-meta wm-tabular">
            <span>{targetName}</span>
            <span>{stateLabel}</span>
            {check.offer.asset && <span>{check.offer.asset}</span>}
            <span>{formatSizeMib(check.offer.size)}</span>
            <span>{cacheLabel}</span>
          </div>
          {check.path && <code className="wm-code">{check.path}</code>}
          {notes.length > 0 && <p className="wm-muted">{notes.join(' ')}</p>}
          <div className="wm-actions">
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => onUpdate?.(check.offer)}
            >
              {actionLabel}
            </Button>
            {onDismiss && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={onDismiss}
              >
                暂不更新
              </Button>
            )}
          </div>
        </div>
      );
    }

    const stateLabel =
      runtimeStateLabels[check.runtimeState] ?? runtimeStateLabels.unknown;
    const upToDate = check.result === 'up_to_date';
    const detail = upToDate
      ? `${targetName} · ${stateLabel}`
      : `${targetName} · 当前版本不低于最新正式版 ${check.latestTag}（${stateLabel}）`;
    return (
      <div className="wm-inset wm-reveal">
        <div className="wm-update-head">
          <span className="wm-sub-title">
            {upToDate ? '已是最新版本' : '无需更新'}
          </span>
          <Tag tone={upToDate ? 'success' : 'neutral'}>
            v{check.currentVersion}
          </Tag>
        </div>
        <span className="wm-muted">{detail}</span>
        {onDismiss && (
          <div className="wm-actions">
            <Button size="sm" variant="outline" onClick={onDismiss}>
              收起
            </Button>
          </div>
        )}
      </div>
    );
  }

  /** 展示来自桌面宿主的传输快照（更新完成待进入、后台续传进度、或后台失败）。 */
  function TransportSnapshotCard({
    snapshot,
    entering = false,
    actionError = '',
    onEnter,
    onDismiss,
  }) {
    if (!snapshot) return null;
    const isUpdate = snapshot.operation === 'update';
    const titlePrefix = snapshot.kind === 'wsl' ? 'WSL' : 'SSH';

    if (snapshot.stage === 'ready') {
      return (
        <div className="wm-inset wm-reveal" role="status">
          <div className="wm-update-head">
            <span className="wm-sub-title">
              {isUpdate ? '远端 Wingmate 已更新' : '远端 Wingmate 已就绪'}
            </span>
            {snapshot.version && <Tag tone="success">{snapshot.version}</Tag>}
          </div>
          <span className="wm-muted">
            {titlePrefix} · {snapshot.target}
          </span>
          {actionError && (
            <StatusIndicator state="error" error>
              {actionError}
            </StatusIndicator>
          )}
          <div className="wm-actions">
            <Button
              size="sm"
              variant="primary"
              disabled={entering}
              onClick={() => onEnter?.(snapshot.id)}
            >
              {entering ? '正在进入…' : '进入工作台'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={entering}
              onClick={() => onDismiss?.(snapshot.id)}
            >
              稍后
            </Button>
          </div>
        </div>
      );
    }

    if (snapshot.error) {
      return (
        <div className="wm-inset wm-reveal">
          <StatusIndicator state="error" error>
            {`${titlePrefix} · ${snapshot.target}：${snapshot.error}`}
          </StatusIndicator>
          <div className="wm-actions">
            <Button
              size="sm"
              variant="outline"
              onClick={() => onDismiss?.(snapshot.id)}
            >
              关闭
            </Button>
          </div>
        </div>
      );
    }

    const measured = snapshot.total > 0;
    const percent = measured
      ? Math.min(100, Math.floor((snapshot.completed * 100) / snapshot.total))
      : 0;
    const locked = isCancelLocked(snapshot.stage, snapshot.operation);
    const downloading = snapshot.stage === 'download';
    const showAsset =
      snapshot.stage === 'download' || snapshot.stage === 'transfer';
    const label = snapshot.cancelling
      ? downloading
        ? '正在暂停下载'
        : isUpdate
          ? '正在取消更新'
          : '正在取消连接'
      : stageLabel(snapshot.stage, snapshot.operation);
    return (
      <div className="wm-inset wm-reveal" role="status">
        <div className="wm-update-head">
          <span className="wm-sub-title">
            {titlePrefix} · {snapshot.target}
          </span>
          {snapshot.version && <Tag tone="neutral">{snapshot.version}</Tag>}
        </div>
        <div className="wm-progress">
          <StatusIndicator state="ongoing">
            <span className="wm-tabular">
              {label}
              {showAsset && snapshot.asset ? ` · ${snapshot.asset}` : ''}
            </span>
          </StatusIndicator>
          <ProgressBar
            label={isUpdate ? '更新进度' : '连接进度'}
            max={measured ? snapshot.total : undefined}
            value={measured ? snapshot.completed : undefined}
          />
          {measured && (
            <span className="wm-muted wm-tabular">
              {`${formatMib(snapshot.completed)} / ${formatMib(snapshot.total)} MiB · ${percent}%${formatRate(snapshot.bytesPerSecond)}`}
            </span>
          )}
        </div>
        <div className="wm-actions">
          <Button
            size="sm"
            variant="outline"
            disabled={locked || snapshot.cancelling}
            onClick={() => onDismiss?.(snapshot.id)}
          >
            {locked
              ? isUpdate
                ? '正在完成更新'
                : '正在完成安装'
              : downloading
                ? snapshot.cancelling
                  ? '正在暂停…'
                  : '暂停下载'
                : isUpdate
                  ? '取消更新'
                  : '取消连接'}
          </Button>
        </div>
      </div>
    );
  }

  function Feedback({
    connection,
    confirmation,
    updateCheck,
    targetName,
    isCurrentHost,
    busy,
    showCancel = false,
    onInstall,
    onUpdate,
    onDismissCheck,
    onConfirmHost,
    onCancelConfirm,
  }) {
    const { progress, paused, message } = connection;
    const measured = progress?.total > 0;
    const percent = measured
      ? Math.min(100, Math.floor((progress.completed * 100) / progress.total))
      : 0;
    const packageMeta = progress
      ? formatPackageMeta(
          progress.stage === 'cancelling' && progress.paused
            ? 'download'
            : progress.stage,
          progress.asset,
          progress.version,
        )
      : '';
    return (
      <>
        {progress && (
          <div className="wm-progress" role="status">
            <StatusIndicator state="ongoing">
              <span className="wm-tabular">
                {stageLabel(
                  progress.stage,
                  progress.operation,
                  progress.paused,
                )}
                {packageMeta ? ` · ${packageMeta}` : ''}
              </span>
            </StatusIndicator>
            <ProgressBar
              label={progress.operation === 'update' ? '更新进度' : '连接进度'}
              max={measured ? progress.total : undefined}
              value={measured ? progress.completed : undefined}
            />
            {measured && (
              <span className="wm-muted wm-tabular">
                {`${formatMib(progress.completed)} / ${formatMib(progress.total)} MiB · ${percent}%${formatRate(progress.bytesPerSecond)}`}
              </span>
            )}
            {showCancel && (
              <div className="wm-actions">
                <CancelConnection connection={connection} />
              </div>
            )}
          </div>
        )}
        {!progress && paused && (
          <div className="wm-inset wm-reveal" role="status">
            <div className="wm-update-head">
              <span className="wm-sub-title">下载已暂停</span>
              {paused.offer?.tag && (
                <Tag tone="neutral">{paused.offer.tag}</Tag>
              )}
            </div>
            <span className="wm-muted wm-tabular">
              {[
                targetName,
                paused.offer?.asset,
                paused.total > 0
                  ? `已下载 ${formatMib(paused.completed)} / ${formatMib(paused.total)} MiB`
                  : '已保留断点，可随时继续下载',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            <div className="wm-actions">
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => {
                  const resume = paused.onResume;
                  connection.clearPaused();
                  resume?.();
                }}
              >
                继续下载
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={connection.clearPaused}
              >
                取消
              </Button>
            </div>
          </div>
        )}
        {confirmation?.status === 'confirm_host' && (
          <div className="wm-inset wm-reveal">
            <span className="wm-sub-title">核对 SSH 主机指纹</span>
            <code className="wm-code">{confirmation.fingerprint}</code>
            {(onConfirmHost || onCancelConfirm) && (
              <div className="wm-actions">
                {onConfirmHost && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => onConfirmHost(confirmation.fingerprint)}
                  >
                    信任并继续
                  </Button>
                )}
                {onCancelConfirm && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={onCancelConfirm}
                  >
                    取消
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
        {confirmation?.status === 'install' && (
          <div className="wm-inset wm-reveal">
            <div className="wm-update-head">
              <span className="wm-sub-title">安装 Wingmate 后连接</span>
              <Tag tone="neutral">{confirmation.offer.tag}</Tag>
            </div>
            <div className="wm-update-meta wm-tabular">
              {targetName && <span>{targetName}</span>}
              {confirmation.offer.asset && (
                <span>{confirmation.offer.asset}</span>
              )}
              <span>{formatSizeMib(confirmation.offer.size)}</span>
              {typeof confirmation.cached === 'boolean' && (
                <span>
                  {confirmation.cached
                    ? '已命中本机缓存'
                    : confirmation.downloaded > 0
                      ? `已下载 ${formatMib(confirmation.downloaded)} MiB`
                      : '将从 GitHub 下载'}
                </span>
              )}
            </div>
            <code className="wm-code">{confirmation.path}</code>
            {(onInstall || onCancelConfirm) && (
              <div className="wm-actions">
                {onInstall && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => onInstall(confirmation.offer)}
                  >
                    {!confirmation.cached && confirmation.downloaded > 0
                      ? '继续安装并连接'
                      : '安装并连接'}
                  </Button>
                )}
                {onCancelConfirm && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={onCancelConfirm}
                  >
                    取消
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
        {updateCheck && (
          <UpdateCheckCard
            check={updateCheck}
            targetName={targetName}
            isCurrentHost={isCurrentHost}
            busy={busy}
            onInstall={onInstall}
            onUpdate={onUpdate}
            onDismiss={onDismissCheck}
          />
        )}
        {message && (
          <StatusIndicator
            state={message.error ? 'error' : undefined}
            error={message.error}
          >
            {message.text}
          </StatusIndicator>
        )}
      </>
    );
  }

  function Field({ label, children }) {
    return (
      <label className="wm-field">
        <span className="wm-field-label">{label}</span>
        {children}
      </label>
    );
  }

  /**
   * 面向「我的主机」的内联直连与检查更新执行器：
   * 直接在当前主机卡片内处理 SSH / WSL 连接、密码/指纹/安装确认与检查更新。
   */
  function useInlineTransport(bridge, onBusy) {
    const connection = useConnection(bridge, onBusy);
    const [activeRoute, setActiveRoute] = useState(null);
    const [pendingAction, setPendingAction] = useState(null);
    const [confirmation, setConfirmation] = useState(null);
    const [updateCheck, setUpdateCheck] = useState(null);
    const [secretVisible, setSecretVisible] = useState(false);
    const [rememberSecret, setRememberSecret] = useState(true);
    const authContext = useRef({
      secret: undefined,
      rememberSecret: true,
      fingerprint: undefined,
    });

    function resetAuthContext() {
      authContext.current = {
        secret: undefined,
        rememberSecret: true,
        fingerprint: undefined,
      };
    }

    function begin(route, action) {
      setActiveRoute(route);
      setPendingAction(action);
      setConfirmation(null);
      setUpdateCheck(null);
    }

    function mergeSshAuth(overrides) {
      const ctx = { ...authContext.current, ...overrides };
      authContext.current = ctx;
      return ctx;
    }

    function clear() {
      setActiveRoute(null);
      setPendingAction(null);
      setConfirmation(null);
      setUpdateCheck(null);
      setSecretVisible(false);
      resetAuthContext();
      connection.reset();
    }

    async function runSshConnect(route, overrides = {}) {
      const ctx = mergeSshAuth(overrides);
      begin(route, 'connect');
      const result = await connection.run(
        (progressId) =>
          bridge.connectSsh({
            profileId: route.profile_id,
            secret: ctx.secret,
            rememberSecret: ctx.rememberSecret,
            fingerprint: ctx.fingerprint,
            approved: overrides.approved,
            progressId,
          }),
        {
          operation: overrides.approved ? 'install' : 'connect',
          offer: overrides.approved ?? null,
          onResume: overrides.approved
            ? () => void runSshConnect(route, overrides)
            : null,
        },
      );
      if (result?.status === 'connected') {
        clear();
      } else if (result) {
        if (result.status === 'confirm_host') {
          authContext.current.fingerprint = result.fingerprint;
        }
        setConfirmation(result);
      }
    }

    async function runSshCheck(route, overrides = {}) {
      if (!bridge.checkSshUpdate) return;
      const ctx = mergeSshAuth(overrides);
      begin(route, 'check');
      const result = await connection.run(
        (progressId) =>
          bridge.checkSshUpdate({
            profileId: route.profile_id,
            secret: ctx.secret,
            rememberSecret: ctx.rememberSecret,
            fingerprint: ctx.fingerprint,
            progressId,
          }),
        { operation: 'check' },
      );
      if (!result) return;
      if (result.status === 'checked') {
        setUpdateCheck(result);
      } else {
        if (result.status === 'confirm_host') {
          authContext.current.fingerprint = result.fingerprint;
        }
        setConfirmation(result);
      }
    }

    async function runSshUpdate(route, offer, overrides = {}) {
      if (!bridge.updateSsh) return;
      const ctx = mergeSshAuth(overrides);
      begin(route, 'update');
      const result = await connection.run(
        (progressId) =>
          bridge.updateSsh({
            profileId: route.profile_id,
            secret: ctx.secret,
            rememberSecret: ctx.rememberSecret,
            fingerprint: ctx.fingerprint,
            approved: offer,
            progressId,
          }),
        {
          operation: 'update',
          offer,
          onResume: () => void runSshUpdate(route, offer, overrides),
        },
      );
      if (result?.status === 'ready') {
        clear();
      } else if (result) {
        if (result.status === 'confirm_host') {
          authContext.current.fingerprint = result.fingerprint;
        }
        setConfirmation({ ...result, offer });
      }
    }

    async function runWslConnect(route, approved) {
      if (!bridge.connectWsl) return;
      begin(route, 'connect');
      const result = await connection.run(
        (progressId) =>
          bridge.connectWsl({
            distro: route.distro,
            executable: route.executable || undefined,
            approved,
            progressId,
          }),
        {
          operation: approved ? 'install' : 'connect',
          offer: approved ?? null,
          onResume: approved ? () => void runWslConnect(route, approved) : null,
        },
      );
      if (result?.status === 'connected') {
        clear();
      } else if (result?.status === 'install') {
        setConfirmation(result);
      }
    }

    async function runWslCheck(route) {
      if (!bridge.checkWslUpdate) return;
      begin(route, 'check');
      const result = await connection.run(
        (progressId) =>
          bridge.checkWslUpdate({
            distro: route.distro,
            executable: route.executable || undefined,
            progressId,
          }),
        { operation: 'check' },
      );
      if (result) setUpdateCheck(result);
    }

    async function runWslUpdate(route, offer) {
      if (!bridge.updateWsl) return;
      begin(route, 'update');
      const result = await connection.run(
        (progressId) =>
          bridge.updateWsl({
            distro: route.distro,
            executable: route.executable || undefined,
            approved: offer,
            progressId,
          }),
        {
          operation: 'update',
          offer,
          onResume: () => void runWslUpdate(route, offer),
        },
      );
      if (result?.status === 'ready') clear();
    }

    function connectRoute(route) {
      resetAuthContext();
      if (route.kind === 'ssh') return void runSshConnect(route);
      if (route.kind === 'wsl') return void runWslConnect(route);
    }

    function checkRouteUpdate(route) {
      resetAuthContext();
      if (route.kind === 'ssh') return void runSshCheck(route);
      if (route.kind === 'wsl') return void runWslCheck(route);
    }

    function resumeAfterSshPrompt(overrides) {
      if (activeRoute?.kind !== 'ssh') return;
      if (pendingAction === 'check') {
        void runSshCheck(activeRoute, overrides);
      } else if (pendingAction === 'update' && confirmation?.offer) {
        void runSshUpdate(activeRoute, confirmation.offer, overrides);
      } else {
        void runSshConnect(activeRoute, overrides);
      }
    }

    const hasInlineState = Boolean(
      connection.progress || connection.message || confirmation || updateCheck,
    );

    function renderInline({ busy, isCurrentHost }) {
      if (!hasInlineState || !activeRoute) return null;
      const targetName = activeRoute.address || activeRoute.distro || '';
      return (
        <div className="wm-host-feedback wm-stack">
          {confirmation?.status === 'credential_required' && (
            <form
              method="post"
              className="wm-inset wm-stack wm-reveal"
              onSubmit={(event) => {
                event.preventDefault();
                const input = event.currentTarget.elements.namedItem('secret');
                const value = input?.value ?? '';
                if (input) input.value = '';
                setSecretVisible(false);
                resumeAfterSshPrompt({ secret: value, rememberSecret });
              }}
            >
              <StatusIndicator state="error" error>
                {confirmation.message}
              </StatusIndicator>
              <div className="wm-inline-form-end">
                <div className="wm-input-grow">
                  <Field label="SSH 密码或私钥口令">
                    <Input
                      name="secret"
                      type={secretVisible ? 'text' : 'password'}
                      autoComplete="off"
                      autoFocus
                      maxLength={4096}
                      disabled={busy}
                      className="wm-input-full"
                    />
                  </Field>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="wm-icon-btn"
                  aria-label={secretVisible ? '隐藏密码' : '显示密码'}
                  title={secretVisible ? '隐藏' : '显示'}
                  aria-pressed={secretVisible}
                  disabled={busy}
                  icon={
                    secretVisible ? (
                      <IconEyeOffOutlineRegular size={16} />
                    ) : (
                      <IconEyeOutlineRegular size={16} />
                    )
                  }
                  onClick={() => setSecretVisible((prev) => !prev)}
                />
              </div>
              <Checkbox
                checked={rememberSecret}
                onChange={setRememberSecret}
                disabled={busy}
                label="保存密码或口令"
              />
              <div className="wm-actions">
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={busy}
                >
                  {pendingAction === 'check'
                    ? '继续检查'
                    : pendingAction === 'update'
                      ? '继续更新'
                      : '继续连接'}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={clear}
                >
                  取消
                </Button>
              </div>
            </form>
          )}
          <Feedback
            connection={connection}
            confirmation={
              confirmation?.status === 'credential_required'
                ? null
                : confirmation
            }
            updateCheck={updateCheck}
            targetName={targetName}
            isCurrentHost={isCurrentHost}
            busy={busy}
            showCancel
            onConfirmHost={(fingerprint) =>
              resumeAfterSshPrompt({ fingerprint })
            }
            onInstall={(offer) => {
              if (activeRoute.kind === 'ssh') {
                void runSshConnect(activeRoute, { approved: offer });
              } else if (activeRoute.kind === 'wsl') {
                void runWslConnect(activeRoute, offer);
              }
            }}
            onUpdate={(offer) => {
              if (activeRoute.kind === 'ssh') {
                void runSshUpdate(activeRoute, offer);
              } else if (activeRoute.kind === 'wsl') {
                void runWslUpdate(activeRoute, offer);
              }
            }}
            onDismissCheck={clear}
            onCancelConfirm={clear}
          />
        </div>
      );
    }

    return {
      busy: Boolean(connection.progress),
      hasInlineState,
      connectRoute,
      checkRouteUpdate,
      clear,
      renderInline,
    };
  }

  function SshForm({
    bridge,
    selection,
    saving,
    onSave,
    onClose,
    onConnected,
    onBusy,
    autoCheck = false,
  }) {
    const authId = useId();
    const { mode, profile } = selection;
    const editing = mode === 'edit';
    const saved = mode === 'saved';
    const target = profile?.target;
    const [auth, setAuth] = useState(target?.auth ?? 'password');
    const [rememberSecret, setRememberSecret] = useState(true);
    const [confirmation, setConfirmation] = useState(null);
    const [updateCheck, setUpdateCheck] = useState(null);
    const [pendingAction, setPendingAction] = useState('connect');
    const [fingerprint, setFingerprint] = useState();
    const [secretVisible, setSecretVisible] = useState(false);
    const [enteringSecret, setEnteringSecret] = useState(false);
    const usingCredential = saved && profile.hasCredential && !enteringSecret;
    const hasSecretField = !editing && !usingCredential;
    const connection = useConnection(bridge, onBusy);
    const secret = useRef(null);
    const lastSecret = useRef(undefined);
    const formElement = useRef(null);
    const autoChecked = useRef(false);
    const busy = Boolean(connection.progress || saving);

    useEffect(() => {
      formElement.current
        ?.querySelector('input, button[type="submit"]')
        ?.focus();
    }, []);

    useEffect(() => {
      if (enteringSecret) secret.current?.focus();
    }, [enteringSecret]);

    function clearConfirmation() {
      setConfirmation(null);
      setUpdateCheck(null);
      setFingerprint(undefined);
      connection.reset();
    }

    async function checkUpdate(secretOverride, fingerprintOverride) {
      if (!saved || busy || !bridge.checkSshUpdate) return;
      const secretValue =
        secretOverride !== undefined
          ? secretOverride
          : (secret.current?.value ?? lastSecret.current);
      if (secretValue) lastSecret.current = secretValue;
      setPendingAction('check');
      setConfirmation(null);
      setUpdateCheck(null);
      const result = await connection.run(
        (progressId) =>
          bridge.checkSshUpdate({
            profileId: profile.id,
            secret: secretValue || undefined,
            rememberSecret,
            fingerprint: fingerprintOverride ?? fingerprint,
            progressId,
          }),
        { operation: 'check' },
      );
      if (!result) return;
      if (result.status === 'checked') {
        setUpdateCheck(result);
      } else {
        if (result.status === 'confirm_host')
          setFingerprint(result.fingerprint);
        if (result.status === 'credential_required') setEnteringSecret(true);
        setConfirmation(result);
      }
    }

    async function performUpdate(offer, secretOverride, fingerprintOverride) {
      if (!saved || busy || !bridge.updateSsh) return;
      const secretValue =
        secretOverride !== undefined
          ? secretOverride
          : (secret.current?.value ?? lastSecret.current);
      if (secretValue) lastSecret.current = secretValue;
      setPendingAction('update');
      setConfirmation(null);
      setUpdateCheck(null);
      const result = await connection.run(
        (progressId) =>
          bridge.updateSsh({
            profileId: profile.id,
            secret: secretValue || undefined,
            rememberSecret,
            fingerprint: fingerprintOverride ?? fingerprint,
            approved: offer,
            progressId,
          }),
        {
          operation: 'update',
          offer,
          onResume: () =>
            void performUpdate(offer, secretValue, fingerprintOverride),
        },
      );
      if (result?.status === 'ready') {
        if (secret.current) secret.current.value = '';
        lastSecret.current = undefined;
        setSecretVisible(false);
        setEnteringSecret(false);
        setFingerprint(undefined);
        onConnected();
      } else if (result) {
        if (result.status === 'confirm_host')
          setFingerprint(result.fingerprint);
        if (result.status === 'credential_required') setEnteringSecret(true);
        setConfirmation({ ...result, offer });
      }
    }

    useEffect(() => {
      if (autoCheck && saved && !autoChecked.current) {
        autoChecked.current = true;
        void checkUpdate();
      }
    }, [autoCheck, saved]);

    async function submit(event) {
      event.preventDefault();
      if (busy) return;
      const form = new FormData(event.currentTarget);
      const secretValue = form.get('secret') ?? undefined;
      if (secretValue) lastSecret.current = secretValue;
      const options = saved
        ? target
        : {
            host: form.get('host'),
            port: Number(form.get('port')),
            username: form.get('username'),
            auth,
            identityFile:
              auth === 'key' ? form.get('key')?.trim() || undefined : undefined,
            executable: form.get('executable')?.trim() || undefined,
          };
      if (editing) return onSave(profile.id, form.get('label'), options);
      if (saved && pendingAction === 'check' && confirmation) {
        return void checkUpdate(secretValue, fingerprint);
      }
      if (saved && pendingAction === 'update' && confirmation?.offer) {
        return void performUpdate(confirmation.offer, secretValue, fingerprint);
      }
      setPendingAction('connect');
      setConfirmation(null);
      setUpdateCheck(null);
      const approved = confirmation?.offer ?? updateCheck?.offer;
      async function runConnect() {
        const result = await connection.run(
          (progressId) =>
            bridge.connectSsh({
              target: saved ? undefined : options,
              profileId: saved ? profile.id : undefined,
              secret: secretValue,
              rememberSecret,
              fingerprint,
              approved,
              progressId,
            }),
          {
            operation: approved ? 'install' : 'connect',
            offer: approved ?? null,
            onResume: approved ? () => void runConnect() : null,
          },
        );
        if (result?.status === 'connected') {
          if (secret.current) secret.current.value = '';
          lastSecret.current = undefined;
          setSecretVisible(false);
          setEnteringSecret(false);
          setFingerprint(undefined);
          onConnected();
        } else if (result) {
          if (result.status === 'confirm_host')
            setFingerprint(result.fingerprint);
          if (result.status === 'credential_required') setEnteringSecret(true);
          setConfirmation(result);
        }
      }
      await runConnect();
    }

    const submitLabel = editing
      ? '保存更改'
      : confirmation?.status === 'confirm_host'
        ? pendingAction === 'check'
          ? '信任并检查'
          : pendingAction === 'update'
            ? '信任并更新'
            : '信任并连接'
        : confirmation?.status === 'install'
          ? '安装并连接'
          : pendingAction === 'check' &&
              confirmation?.status === 'credential_required'
            ? '继续检查'
            : pendingAction === 'update' &&
                confirmation?.status === 'credential_required'
              ? '继续更新'
              : '连接 SSH';

    return (
      <form
        ref={formElement}
        method="post"
        className="wm-inset wm-reveal"
        onSubmit={submit}
        onChange={(event) => {
          if (event.target.name && event.target.name !== 'secret')
            clearConfirmation();
        }}
      >
        <h3 className="wm-section-title">
          {editing
            ? '编辑 SSH 主机'
            : saved
              ? address(target)
              : '新建 SSH 连接'}
        </h3>
        {!saved && (
          <>
            {editing && (
              <Field label="备注（可选）">
                <Input
                  name="label"
                  defaultValue={profile.label}
                  maxLength={60}
                  disabled={busy}
                  className="wm-input-full"
                />
              </Field>
            )}
            <div className="wm-form-grid">
              <Field label="主机">
                <Input
                  name="host"
                  defaultValue={target?.host}
                  placeholder="例如 192.168.1.10"
                  required
                  maxLength={253}
                  autoComplete="off"
                  disabled={busy}
                  className="wm-input-full"
                />
              </Field>
              <Field label="端口">
                <Input
                  name="port"
                  type="number"
                  min={1}
                  max={65535}
                  defaultValue={target?.port ?? 22}
                  required
                  disabled={busy}
                  className="wm-input-full"
                />
              </Field>
              <Field label="用户名">
                <Input
                  name="username"
                  defaultValue={target?.username}
                  required
                  maxLength={256}
                  autoComplete="off"
                  disabled={busy}
                  className="wm-input-full"
                />
              </Field>
            </div>
            <div className="wm-field">
              <span className="wm-field-label">认证方式</span>
              <div className="wm-subtabs-bar">
                <SegmentedControl
                  id={authId}
                  label="认证方式"
                  value={auth}
                  disabled={busy}
                  options={[
                    { value: 'password', label: '密码' },
                    { value: 'key', label: '私钥' },
                  ]}
                  onChange={(next) => {
                    setAuth(next);
                    clearConfirmation();
                    if (secret.current) secret.current.value = '';
                    setSecretVisible(false);
                  }}
                />
              </div>
            </div>
            {auth === 'key' && (
              <Field label="本机私钥路径">
                <Input
                  name="key"
                  defaultValue={target?.identityFile}
                  required
                  maxLength={4096}
                  autoComplete="off"
                  disabled={busy}
                  className="wm-input-full"
                />
              </Field>
            )}
            <Field label="目标上的 Wingmate 路径（可选）">
              <Input
                name="executable"
                defaultValue={target?.executable}
                placeholder="/home/user/wingmate"
                maxLength={4096}
                autoComplete="off"
                disabled={busy}
                className="wm-input-full"
              />
            </Field>
          </>
        )}
        {usingCredential && (
          <div className="wm-actions">
            <Tag tone="success">
              {auth === 'key' ? '已保存私钥口令' : '已保存密码'}
            </Tag>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setEnteringSecret(true)}
            >
              重新输入
            </Button>
          </div>
        )}
        {hasSecretField && (
          <>
            <div className="wm-inline-form-end">
              <div className="wm-input-grow">
                <Field
                  label={auth === 'password' ? '密码' : '私钥口令（可选）'}
                >
                  <Input
                    ref={secret}
                    name="secret"
                    type={secretVisible ? 'text' : 'password'}
                    required={auth === 'password'}
                    maxLength={4096}
                    autoComplete="off"
                    disabled={busy}
                    className="wm-input-full"
                  />
                </Field>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="wm-icon-btn"
                aria-label={secretVisible ? '隐藏密码' : '显示密码'}
                title={secretVisible ? '隐藏' : '显示'}
                aria-pressed={secretVisible}
                disabled={busy}
                icon={
                  secretVisible ? (
                    <IconEyeOffOutlineRegular size={16} />
                  ) : (
                    <IconEyeOutlineRegular size={16} />
                  )
                }
                onClick={() => setSecretVisible(!secretVisible)}
              />
            </div>
            <Checkbox
              checked={rememberSecret}
              onChange={setRememberSecret}
              disabled={busy}
              label={auth === 'key' ? '保存私钥口令' : '保存密码'}
            />
          </>
        )}
        {confirmation?.status === 'credential_required' && (
          <StatusIndicator state="error" error>
            {confirmation.message}
          </StatusIndicator>
        )}
        <Feedback
          connection={connection}
          confirmation={
            confirmation?.status === 'credential_required' ? null : confirmation
          }
          updateCheck={updateCheck}
          targetName={target ? address(target) : ''}
          busy={busy}
          onInstall={(offer) => {
            setPendingAction('connect');
            setUpdateCheck(null);
            setConfirmation(null);
            void connection
              .run(
                (progressId) =>
                  bridge.connectSsh({
                    profileId: profile.id,
                    secret: secret.current?.value || lastSecret.current,
                    rememberSecret,
                    fingerprint,
                    approved: offer,
                    progressId,
                  }),
                { operation: 'install' },
              )
              .then((res) => {
                if (res?.status === 'connected') {
                  if (secret.current) secret.current.value = '';
                  lastSecret.current = undefined;
                  setSecretVisible(false);
                  setEnteringSecret(false);
                  setFingerprint(undefined);
                  onConnected();
                } else if (res) {
                  if (res.status === 'confirm_host')
                    setFingerprint(res.fingerprint);
                  if (res.status === 'credential_required')
                    setEnteringSecret(true);
                  setConfirmation(res);
                }
              });
          }}
          onUpdate={(offer) => void performUpdate(offer)}
          onDismissCheck={() => setUpdateCheck(null)}
        />
        <div className="wm-actions">
          <Button type="submit" size="sm" variant="primary" disabled={busy}>
            {submitLabel}
          </Button>
          {saved && bridge.checkSshUpdate && !connection.progress && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void checkUpdate()}
            >
              检查更新
            </Button>
          )}
          {connection.progress ? (
            <CancelConnection connection={connection} />
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={onClose}
            >
              {editing ? '取消编辑' : '收起'}
            </Button>
          )}
        </div>
      </form>
    );
  }

  function SshConnections({ bridge, onBusy, busy }) {
    const [profiles, setProfiles] = useState(() =>
      viewCache.get(sshProfilesCacheKey),
    );
    const [selection, setSelection] = useState(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const loading = useRef(0);
    const newButton = useRef(null);

    function refresh() {
      const id = ++loading.current;
      bridge
        .transportProfiles()
        .then((result) => {
          if (id !== loading.current) return;
          viewCache.set(sshProfilesCacheKey, result.ssh);
          setProfiles(result.ssh);
          setError('');
        })
        .catch((reason) => {
          if (id === loading.current) setError(errorMessageOf(reason));
        });
    }

    useEffect(() => {
      refresh();
      window.addEventListener('focus', refresh);
      window.addEventListener(recordsEvent, refresh);
      return () => {
        loading.current++;
        window.removeEventListener('focus', refresh);
        window.removeEventListener(recordsEvent, refresh);
      };
    }, [bridge]);

    async function update(operation, next) {
      if (saving || busy) return;
      setSaving(true);
      setError('');
      loading.current++;
      try {
        const result = await operation();
        loading.current++;
        viewCache.set(sshProfilesCacheKey, result.ssh);
        setProfiles(result.ssh);
        next();
      } catch (reason) {
        setError(errorMessageOf(reason));
        getWindowErrorCenter().reportFailure(
          '更新 SSH 记录失败',
          reason,
          'SSH',
        );
      } finally {
        setSaving(false);
      }
    }

    const selected =
      selection?.id && profiles?.find(({ id }) => id === selection.id);
    const disabled = busy || saving;

    const restoreFocus = useRef(false);
    useEffect(() => {
      if (!disabled && restoreFocus.current) {
        restoreFocus.current = false;
        newButton.current?.focus();
      }
    }, [disabled]);

    function closeForm() {
      setSelection(null);
      newButton.current?.focus();
    }

    return (
      <div className="wm-stack">
        <SettingRow
          label="已保存的 SSH 主机"
          compact
          control={
            <Button
              ref={newButton}
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => setSelection({ mode: 'new' })}
            >
              新建连接
            </Button>
          }
        />
        {error && (
          <StatusIndicator state="error" error>
            {error}
          </StatusIndicator>
        )}
        {selection?.id && profiles && !selected && (
          <span role="status" className="wm-detail">
            所选 SSH 配置已删除，请重新选择
          </span>
        )}
        {(selected || selection?.mode === 'new') && (
          <SshForm
            key={
              selection.mode +
              (selected?.id ?? '') +
              (selection.checkNonce ?? '')
            }
            bridge={bridge}
            selection={{ ...selection, profile: selected }}
            saving={saving}
            onBusy={onBusy}
            onClose={closeForm}
            onConnected={refresh}
            autoCheck={Boolean(selection.autoCheck)}
            onSave={(id, label, target) =>
              update(
                () => bridge.saveSshProfile(id, label, target),
                () => setSelection({ mode: 'saved', id }),
              )
            }
          />
        )}
        {profiles && profiles.length > 0 && (
          <AnimatedRows
            rowKeys={profiles.map(({ id }) => id)}
            className="wm-animated-list"
          >
            {profiles.map((profile) => {
              const endpoint = address(profile.target);
              const { id, label } = profile;
              return (
                <div
                  key={id}
                  data-row-key={id}
                  className="wm-animated-item wm-animated-item-padded"
                >
                  <SettingRow
                    compact
                    wrap
                    label={label || endpoint}
                    control={
                      <div className="wm-actions">
                        {bridge.checkSshUpdate && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={disabled}
                            onClick={() =>
                              setSelection({
                                mode: 'saved',
                                id,
                                autoCheck: true,
                                checkNonce: ++sequence,
                              })
                            }
                          >
                            检查更新
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={disabled}
                          aria-expanded={
                            selection?.id === id && selection.mode === 'saved'
                          }
                          onClick={() => setSelection({ mode: 'saved', id })}
                        >
                          连接
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={disabled}
                          onClick={() => setSelection({ mode: 'edit', id })}
                        >
                          编辑
                        </Button>
                        <RemoveRecord
                          name={label ? label + ' · ' + endpoint : endpoint}
                          disabled={disabled}
                          onClick={() =>
                            update(
                              () => bridge.deleteSshProfile(id),
                              () => {
                                if (selection?.id === id) setSelection(null);
                                restoreFocus.current = true;
                              },
                            )
                          }
                        />
                      </div>
                    }
                  >
                    {label && <code className="wm-code">{endpoint}</code>}
                  </SettingRow>
                </div>
              );
            })}
          </AnimatedRows>
        )}
        {!profiles?.length && !error && (
          <StatusIndicator state={profiles ? undefined : 'ongoing'}>
            {profiles ? '暂无保存的 SSH 主机' : '正在读取 SSH 主机…'}
          </StatusIndicator>
        )}
      </div>
    );
  }

  function WslConnections({ bridge, onBusy, busy: parentBusy = false }) {
    const cached = viewCache.get(wslStateCacheKey);
    const [distros, setDistros] = useState(() => cached?.distros ?? []);
    const [stored, setStored] = useState(() => cached?.stored ?? null);
    const [distro, setDistro] = useState(() => cached?.distro ?? '');
    const [executable, setExecutable] = useState(
      () => cached?.executable ?? '',
    );
    const [status, setStatus] = useState(() =>
      cached
        ? !cached.distros.length
          ? '请先在 Windows 中安装 WSL 发行版'
          : ''
        : '正在读取 WSL 发行版…',
    );
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(() => !cached);
    const [refreshToken, setRefreshToken] = useState(0);
    const [confirmation, setConfirmation] = useState(null);
    const [updateCheck, setUpdateCheck] = useState(null);
    const distroRef = useRef(distro);
    distroRef.current = distro;
    const executableRef = useRef(executable);
    executableRef.current = executable;
    const connection = useConnection(bridge, onBusy);
    const busy = Boolean(connection.progress || loading || parentBusy);

    useEffect(() => {
      let current = true;
      const isManualRefresh = refreshToken > 0;
      const hasCached = Boolean(viewCache.get(wslStateCacheKey));
      if (isManualRefresh || !hasCached) {
        setError('');
        setLoading(true);
        setStatus('正在读取 WSL 发行版…');
      }
      Promise.all([bridge.listWsl(), bridge.transportProfiles()])
        .then(([items, { wsl }]) => {
          if (!current) return;
          const prevDistro = distroRef.current;
          const preferred = items.includes(wsl?.distro)
            ? wsl.distro
            : (items[0] ?? '');
          const next = prevDistro
            ? items.includes(prevDistro)
              ? prevDistro
              : ''
            : preferred;
          const nextExecutable =
            next !== prevDistro
              ? next === wsl?.distro
                ? (wsl.executable ?? '')
                : ''
              : executableRef.current;
          viewCache.set(wslStateCacheKey, {
            distros: items,
            stored: wsl,
            distro: next,
            executable: nextExecutable,
          });
          setDistros(items);
          setStored(wsl);
          setDistro(next);
          if (next !== prevDistro) setExecutable(nextExecutable);
          setError('');
          setStatus(
            !items.length
              ? '请先在 Windows 中安装 WSL 发行版'
              : prevDistro && !next
                ? '所选发行版已不可用，请重新选择'
                : '',
          );
          setLoading(false);
        })
        .catch((reason) => {
          if (!current) return;
          setError(errorMessageOf(reason));
          setStatus('');
          if (isManualRefresh || !hasCached) setDistros([]);
          setLoading(false);
        });
      return () => {
        current = false;
      };
    }, [bridge, refreshToken]);

    async function connectWsl(approved) {
      if (busy || !distro) return;
      setConfirmation(null);
      setUpdateCheck(null);
      const result = await connection.run(
        (progressId) =>
          bridge.connectWsl({
            distro,
            executable: executable.trim() || undefined,
            approved,
            progressId,
          }),
        {
          operation: approved ? 'install' : 'connect',
          offer: approved ?? null,
          onResume: approved ? () => void connectWsl(approved) : null,
        },
      );
      if (result?.status === 'install') setConfirmation(result);
    }

    async function checkUpdate() {
      if (busy || !distro || !bridge.checkWslUpdate) return;
      setConfirmation(null);
      setUpdateCheck(null);
      const result = await connection.run(
        (progressId) =>
          bridge.checkWslUpdate({
            distro,
            executable: executable.trim() || undefined,
            progressId,
          }),
        { operation: 'check' },
      );
      if (result) setUpdateCheck(result);
    }

    async function performUpdate(offer) {
      if (busy || !distro || !bridge.updateWsl) return;
      setConfirmation(null);
      setUpdateCheck(null);
      await connection.run(
        (progressId) =>
          bridge.updateWsl({
            distro,
            executable: executable.trim() || undefined,
            approved: offer,
            progressId,
          }),
        {
          operation: 'update',
          offer,
          onResume: () => void performUpdate(offer),
        },
      );
    }

    function submit(event) {
      event.preventDefault();
      void connectWsl(confirmation?.offer);
    }

    return (
      <form
        method="post"
        className="wm-stack"
        onSubmit={submit}
        onChange={() => {
          setConfirmation(null);
          setUpdateCheck(null);
          connection.reset();
        }}
      >
        <div className="wm-inline-form-end">
          <div className="wm-input-grow">
            <div className="wm-field wm-input-full">
              <span className="wm-field-label">WSL 发行版</span>
              <SelectMenu
                label="WSL 发行版"
                placeholder="选择发行版"
                value={distro}
                disabled={busy || distros.length === 0}
                options={distros.map((name) => ({ value: name, label: name }))}
                onChange={(name) => {
                  setConfirmation(null);
                  setUpdateCheck(null);
                  connection.reset();
                  const nextExecutable =
                    name === stored?.distro ? (stored.executable ?? '') : '';
                  setDistro(name);
                  setExecutable(nextExecutable);
                  viewCache.set(wslStateCacheKey, {
                    distros,
                    stored,
                    distro: name,
                    executable: nextExecutable,
                  });
                }}
              />
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setConfirmation(null);
              setUpdateCheck(null);
              connection.reset();
              setRefreshToken((token) => token + 1);
            }}
          >
            刷新发行版
          </Button>
        </div>
        {status && (
          <StatusIndicator state={loading ? 'ongoing' : undefined}>
            {status}
          </StatusIndicator>
        )}
        {error && (
          <StatusIndicator state="error" error>
            {error}
          </StatusIndicator>
        )}
        {distros.length > 0 && (
          <>
            <Field label="发行版内的 Wingmate 路径（可选）">
              <Input
                placeholder="/home/user/wingmate"
                value={executable}
                onChange={(event) => setExecutable(event.target.value)}
                maxLength={4096}
                autoComplete="off"
                disabled={busy}
                className="wm-input-full"
              />
            </Field>
            <Feedback
              connection={connection}
              confirmation={confirmation}
              updateCheck={updateCheck}
              targetName={distro}
              busy={busy}
              onInstall={(offer) => void connectWsl(offer)}
              onUpdate={(offer) => void performUpdate(offer)}
              onDismissCheck={() => setUpdateCheck(null)}
            />
            <div className="wm-actions">
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={busy || !distro}
              >
                {confirmation ? '安装并连接' : '连接 WSL'}
              </Button>
              {bridge.checkWslUpdate && !connection.progress && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !distro}
                  onClick={() => void checkUpdate()}
                >
                  检查更新
                </Button>
              )}
              <CancelConnection connection={connection} />
            </div>
          </>
        )}
      </form>
    );
  }

  return {
    SshConnections,
    WslConnections,
    useTransportSnapshot,
    useInlineTransport,
    TransportSnapshotCard,
  };
}
