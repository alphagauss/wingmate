/**
 * SSH 与 WSL 连接表单和列表：复用 DSH SegmentedControl、SelectMenu、Checkbox、
 * ProgressBar、StateDot、AnimatedRows 与视图缓存。
 */

const stageLabels = {
  check: '正在检查连接',
  login: '正在验证身份',
  prepare: '正在准备远端 Wingmate',
  download: '正在下载发行包',
  transfer: '正在传输发行包',
  verify: '正在校验并安装',
  connect: '正在打开工作台',
};
const progressEvent = 'wingmate:transport-progress';
const recordsEvent = 'wingmate:connection-records';
const sshProfilesCacheKey = 'connections.sshProfiles';
let sequence = 0;

function address({ username, host, port }) {
  const name =
    host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return username + '@' + name + ':' + port;
}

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

  function useConnection(bridge, onBusy) {
    const active = useRef(null);
    const [progress, setProgress] = useState(null);
    const [message, setMessage] = useState(null);

    useEffect(
      () => () => {
        const job = active.current;
        if (job) {
          job.abandoned = true;
          if (job.stage && job.stage !== 'verify') {
            bridge.cancelTransport(job.id).catch(() => {});
          }
        }
        onBusy(false);
      },
      [bridge, onBusy],
    );

    async function run(operation) {
      if (active.current) return;
      const job = { id: ++sequence };
      active.current = job;
      onBusy(true);
      setMessage(null);
      setProgress({ stage: 'check', ready: false });

      function report(event) {
        const [id, stage, completed, total] = event.detail;
        if (id !== job.id) return;
        job.stage = stage;
        if (job.abandoned) {
          if (stage !== 'verify')
            bridge.cancelTransport(job.id).catch(() => {});
          return;
        }
        if (!job.cancelling || stage === 'verify') {
          setProgress({ stage, completed, total, ready: true });
        }
      }

      window.addEventListener(progressEvent, report);
      try {
        const reply = await operation(job.id);
        return job.abandoned ? undefined : reply;
      } catch (error) {
        if (!job.abandoned) {
          const cancelled = String(error) === '连接已取消';
          setMessage({
            text: cancelled ? '已取消连接' : String(error),
            error: !cancelled,
          });
        }
      } finally {
        window.removeEventListener(progressEvent, report);
        active.current = null;
        if (!job.abandoned) {
          setProgress(null);
          onBusy(false);
        }
      }
    }

    async function cancel() {
      const job = active.current;
      if (!job?.stage || job.stage === 'verify' || job.cancelling) return;
      job.cancelling = true;
      setProgress({ stage: 'cancelling' });
      try {
        await bridge.cancelTransport(job.id);
      } catch (error) {
        if (active.current !== job || job.abandoned) return;
        job.cancelling = false;
        setProgress({ stage: job.stage, ready: true });
        setMessage({ text: String(error), error: true });
      }
    }

    return { progress, message, reset: () => setMessage(null), run, cancel };
  }

  function Feedback({ connection, confirmation }) {
    const { progress, message } = connection;
    const measured = progress?.total > 0;
    const mib = (size) => (size / 1048576).toFixed(1);
    return (
      <>
        {progress && (
          <div className="wm-progress" role="status">
            <StatusIndicator state="ongoing">
              <span className="wm-tabular">
                {stageLabels[progress.stage] ?? '正在取消连接'}
                {measured &&
                  ' · ' +
                    mib(progress.completed) +
                    ' / ' +
                    mib(progress.total) +
                    ' MiB'}
              </span>
            </StatusIndicator>
            <ProgressBar
              label="连接进度"
              max={measured ? progress.total : undefined}
              value={measured ? progress.completed : undefined}
            />
          </div>
        )}
        {confirmation?.status === 'confirm_host' && (
          <div className="wm-inset wm-reveal">
            <span className="wm-sub-title">核对 SSH 主机指纹</span>
            <code className="wm-code">{confirmation.fingerprint}</code>
          </div>
        )}
        {confirmation?.status === 'install' && (
          <div className="wm-inset wm-reveal">
            <span className="wm-sub-title">安装 Wingmate 后连接</span>
            <span className="wm-detail wm-tabular">
              {confirmation.offer.tag} ·{' '}
              {Math.ceil(confirmation.offer.size / 1048576)} MiB
            </span>
            <code className="wm-code">{confirmation.path}</code>
          </div>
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

  function CancelConnection({ connection }) {
    const { progress } = connection;
    return (
      progress && (
        <Button
          size="sm"
          variant="outline"
          disabled={!progress.ready || progress.stage === 'verify'}
          onClick={connection.cancel}
        >
          {progress.stage === 'verify' ? '正在完成安装' : '取消连接'}
        </Button>
      )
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

  function SshForm({
    bridge,
    selection,
    saving,
    onSave,
    onClose,
    onConnected,
    onBusy,
  }) {
    const authId = useId();
    const { mode, profile } = selection;
    const editing = mode === 'edit';
    const saved = mode === 'saved';
    const target = profile?.target;
    const [auth, setAuth] = useState(target?.auth ?? 'password');
    const [rememberSecret, setRememberSecret] = useState(true);
    const [confirmation, setConfirmation] = useState(null);
    const [fingerprint, setFingerprint] = useState();
    const [secretVisible, setSecretVisible] = useState(false);
    const [enteringSecret, setEnteringSecret] = useState(false);
    const usingCredential = saved && profile.hasCredential && !enteringSecret;
    const hasSecretField = !editing && !usingCredential;
    const connection = useConnection(bridge, onBusy);
    const secret = useRef(null);
    const formElement = useRef(null);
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
      setFingerprint(undefined);
      connection.reset();
    }

    async function submit(event) {
      event.preventDefault();
      if (busy) return;
      const form = new FormData(event.currentTarget);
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
      setConfirmation(null);
      const result = await connection.run((progressId) =>
        bridge.connectSsh({
          target: saved ? undefined : options,
          profileId: saved ? profile.id : undefined,
          secret: form.get('secret') ?? undefined,
          rememberSecret,
          fingerprint,
          approved: confirmation?.offer,
          progressId,
        }),
      );
      if (result?.status === 'connected') {
        if (secret.current) secret.current.value = '';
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
        <Feedback connection={connection} confirmation={confirmation} />
        <div className="wm-actions">
          <Button type="submit" size="sm" variant="primary" disabled={busy}>
            {editing
              ? '保存更改'
              : confirmation?.status === 'confirm_host'
                ? '信任并连接'
                : confirmation?.status === 'install'
                  ? '安装并连接'
                  : '连接 SSH'}
          </Button>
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

  function SshConnections({ bridge, onBusy, busy, initialProfile }) {
    const [profiles, setProfiles] = useState(() =>
      viewCache.get(sshProfilesCacheKey),
    );
    const [selection, setSelection] = useState(
      initialProfile ? { mode: 'saved', id: initialProfile } : null,
    );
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
          if (id === loading.current) setError(String(reason));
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
        setError(String(reason));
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
            key={selection.mode + (selected?.id ?? '')}
            bridge={bridge}
            selection={{ ...selection, profile: selected }}
            saving={saving}
            onBusy={onBusy}
            onClose={closeForm}
            onConnected={refresh}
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

  function WslConnections({
    bridge,
    onBusy,
    initialDistro,
    initialExecutable,
  }) {
    const [distros, setDistros] = useState([]);
    const [stored, setStored] = useState(null);
    const [distro, setDistro] = useState(initialDistro ?? '');
    const [executable, setExecutable] = useState(initialExecutable ?? '');
    const [status, setStatus] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [confirmation, setConfirmation] = useState(null);
    const connection = useConnection(bridge, onBusy);
    const busy = Boolean(connection.progress || loading);

    useEffect(() => {
      if (!loading) return;
      let current = true;
      setError('');
      setStatus('正在读取 WSL 发行版…');
      Promise.all([bridge.listWsl(), bridge.transportProfiles()])
        .then(([items, { wsl }]) => {
          if (!current) return;
          const preferred = items.includes(wsl?.distro)
            ? wsl.distro
            : (items[0] ?? '');
          const requested = distro || initialDistro;
          const next = requested
            ? items.includes(requested)
              ? requested
              : ''
            : preferred;
          setDistros(items);
          setStored(wsl);
          setDistro(next);
          if (next !== distro)
            setExecutable(
              next === initialDistro
                ? (initialExecutable ?? '')
                : next === wsl?.distro
                  ? (wsl.executable ?? '')
                  : '',
            );
          setStatus(
            !items.length
              ? '请先在 Windows 中安装 WSL 发行版'
              : requested && !next
                ? '所选发行版已不可用，请重新选择'
                : '',
          );
        })
        .catch((reason) => {
          if (current) {
            setError(String(reason));
            setStatus('');
            setDistros([]);
          }
        })
        .finally(() => {
          if (current) setLoading(false);
        });
      return () => {
        current = false;
      };
    }, [bridge, loading, distro, initialDistro, initialExecutable]);

    async function submit(event) {
      event.preventDefault();
      if (busy || !distro) return;
      setConfirmation(null);
      const result = await connection.run((progressId) =>
        bridge.connectWsl({
          distro,
          executable: executable.trim() || undefined,
          approved: confirmation?.offer,
          progressId,
        }),
      );
      if (result?.status === 'install') setConfirmation(result);
    }

    return (
      <form
        method="post"
        className="wm-stack"
        onSubmit={submit}
        onChange={() => {
          setConfirmation(null);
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
                  connection.reset();
                  setDistro(name);
                  setExecutable(
                    name === initialDistro
                      ? (initialExecutable ?? '')
                      : name === stored?.distro
                        ? (stored.executable ?? '')
                        : '',
                  );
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
              connection.reset();
              setLoading(true);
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
            <Feedback connection={connection} confirmation={confirmation} />
            <div className="wm-actions">
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={busy || !distro}
              >
                {confirmation ? '安装并连接' : '连接 WSL'}
              </Button>
              <CancelConnection connection={connection} />
            </div>
          </>
        )}
      </form>
    );
  }

  return { SshConnections, WslConnections };
}
