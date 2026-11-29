import { detailHeading, detailSection } from './preinstalled.tsx';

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
const fields = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 170px), 1fr))',
  gap: 12,
};
const inputStyle = { width: '100%', minWidth: 0 };
let sequence = 0;

function address({ username, host, port }) {
  const name =
    host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
  return username + '@' + name + ':' + port;
}

export function createTransportConnections(
  react,
  primitives,
  SettingRow,
  RemoveRecord,
  styles,
) {
  const { createElement: h, useId, useEffect, useRef, useState } = react;
  const { AnimatedRows, Button, Input } = primitives;
  const {
    actionsStyle,
    alertStyle,
    detailStyle,
    valueStyle,
    inset,
    selectStyle,
  } = styles;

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
          <div style={detailSection} role="status">
            <span style={detailStyle}>
              {stageLabels[progress.stage] ?? '正在取消连接'}
              {measured &&
                ' · ' +
                  mib(progress.completed) +
                  ' / ' +
                  mib(progress.total) +
                  ' MiB'}
            </span>
            <progress
              aria-label="连接进度"
              max={measured ? progress.total : undefined}
              value={measured ? progress.completed : undefined}
              style={{
                width: '100%',
                height: 6,
                accentColor: 'var(--dsw-alias-brand-primary)',
              }}
            />
          </div>
        )}
        {confirmation?.status === 'confirm_host' && (
          <div style={inset}>
            <strong>核对 SSH 主机指纹</strong>
            <code style={valueStyle}>{confirmation.fingerprint}</code>
          </div>
        )}
        {confirmation?.status === 'install' && (
          <div style={inset}>
            <strong>安装 Wingmate 后连接</strong>
            <span style={detailStyle}>
              {confirmation.offer.tag} ·{' '}
              {Math.ceil(confirmation.offer.size / 1048576)} MiB
            </span>
            <code style={valueStyle}>{confirmation.path}</code>
          </div>
        )}
        {message && (
          <span
            role={message.error ? 'alert' : 'status'}
            style={message.error ? alertStyle : detailStyle}
          >
            {message.text}
          </span>
        )}
      </>
    );
  }

  function CancelConnection({ connection }) {
    const { progress } = connection;
    return (
      progress && (
        <Button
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
      <label style={{ ...detailStyle, display: 'grid', gap: 4, minWidth: 0 }}>
        <span>{label}</span>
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
    const { mode, profile } = selection;
    const editing = mode === 'edit';
    const saved = mode === 'saved';
    const target = profile?.target;
    const [auth, setAuth] = useState(
      editing && target.auth === 'agent' ? '' : (target?.auth ?? 'password'),
    );
    const [confirmation, setConfirmation] = useState(null);
    const [fingerprint, setFingerprint] = useState();
    const [secretVisible, setSecretVisible] = useState(false);
    const [enteringSecret, setEnteringSecret] = useState(false);
    const usingCredential = saved && profile.hasCredential && !enteringSecret;
    const hasSecretField =
      !editing && !usingCredential && (auth === 'password' || auth === 'key');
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
          rememberSecret: form.has('remember-secret'),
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
        style={inset}
        onSubmit={submit}
        onChange={(event) => {
          if (!['secret', 'remember-secret'].includes(event.target.name))
            clearConfirmation();
        }}
      >
        <h2 style={detailHeading}>
          {editing
            ? '编辑 SSH 主机'
            : saved
              ? address(target)
              : '新建 SSH 连接'}
        </h2>
        {!saved && (
          <>
            {editing && (
              <Field label="备注（可选）">
                <Input
                  name="label"
                  defaultValue={profile.label}
                  maxLength={60}
                  disabled={busy}
                  style={inputStyle}
                />
              </Field>
            )}
            <div style={fields}>
              <Field label="主机">
                <Input
                  name="host"
                  defaultValue={target?.host}
                  placeholder="例如 192.168.1.10"
                  required
                  maxLength={253}
                  autoComplete="off"
                  disabled={busy}
                  style={inputStyle}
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
                  style={inputStyle}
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
                  style={inputStyle}
                />
              </Field>
            </div>
            <Field label="认证方式">
              <select
                name="auth"
                style={selectStyle}
                value={auth}
                required
                disabled={busy}
                onChange={(event) => {
                  setAuth(event.target.value);
                  if (secret.current) secret.current.value = '';
                  setSecretVisible(false);
                }}
              >
                <option value="" disabled>
                  选择认证方式
                </option>
                <option value="password">密码</option>
                <option value="key">私钥</option>
              </select>
            </Field>
            {auth === 'key' && (
              <Field label="本机私钥路径">
                <Input
                  name="key"
                  defaultValue={target?.identityFile}
                  required
                  maxLength={4096}
                  autoComplete="off"
                  disabled={busy}
                  style={inputStyle}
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
                style={inputStyle}
              />
            </Field>
          </>
        )}
        {usingCredential && (
          <div style={actionsStyle}>
            <span style={detailStyle}>
              {auth === 'key' ? '已保存私钥口令' : '已保存密码'}
            </span>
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
            <div style={{ ...actionsStyle, alignItems: 'end' }}>
              <div style={{ flex: '1 1 180px', minWidth: 0 }}>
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
                    style={inputStyle}
                  />
                </Field>
              </div>
              <Button
                size="sm"
                variant="outline"
                aria-pressed={secretVisible}
                disabled={busy}
                onClick={() => setSecretVisible(!secretVisible)}
              >
                {secretVisible ? '隐藏' : '显示'}
              </Button>
            </div>
            <label style={{ ...actionsStyle, ...detailStyle }}>
              <input
                type="checkbox"
                name="remember-secret"
                defaultChecked
                disabled={busy}
                style={{ margin: 0 }}
              />
              {auth === 'key' ? '保存私钥口令' : '保存密码'}
            </label>
          </>
        )}
        {confirmation?.status === 'credential_required' && (
          <span role="alert" style={alertStyle}>
            {confirmation.message}
          </span>
        )}
        <Feedback connection={connection} confirmation={confirmation} />
        <div style={actionsStyle}>
          <Button type="submit" variant="primary" disabled={busy}>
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
            <Button variant="outline" disabled={busy} onClick={onClose}>
              {editing ? '取消编辑' : '收起'}
            </Button>
          )}
        </div>
      </form>
    );
  }

  function SshConnections({ bridge, onBusy, busy, initialProfile }) {
    const [profiles, setProfiles] = useState(null);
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
      <div style={detailSection}>
        <SettingRow
          label="已保存的 SSH 主机"
          compact
          last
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
          <span role="alert" style={alertStyle}>
            {error}
          </span>
        )}
        {selection?.id && profiles && !selected && (
          <span role="status" style={detailStyle}>
            所选 SSH 配置已删除，请重新选择。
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
        {profiles && (
          <AnimatedRows
            rowKeys={profiles.map(({ id }) => id)}
            style={{ position: 'relative' }}
          >
            {profiles.map((profile) => {
              const endpoint = address(profile.target);
              const { id, label } = profile;
              return (
                <div key={id} data-row-key={id} style={{ paddingBlock: 4 }}>
                  <SettingRow
                    compact
                    wrap
                    label={
                      <span style={{ overflowWrap: 'anywhere' }}>
                        {label || endpoint}
                      </span>
                    }
                    control={
                      <div style={actionsStyle}>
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
                    {label && <code style={valueStyle}>{endpoint}</code>}
                  </SettingRow>
                </div>
              );
            })}
          </AnimatedRows>
        )}
        {!profiles?.length && !error && (
          <span role="status" style={detailStyle}>
            {profiles ? '暂无保存的 SSH 主机' : '正在读取 SSH 主机…'}
          </span>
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
              ? '请先在 Windows 中安装 WSL 发行版。'
              : requested && !next
                ? '所选发行版已不可用，请重新选择。'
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
        style={detailSection}
        onSubmit={submit}
        onChange={() => {
          setConfirmation(null);
          connection.reset();
        }}
      >
        <div style={{ ...actionsStyle, alignItems: 'end' }}>
          <div style={{ flex: '1 1 180px', minWidth: 0 }}>
            <Field label="WSL 发行版">
              <select
                style={selectStyle}
                required
                disabled={busy || distros.length === 0}
                value={distro}
                onChange={(event) => {
                  const name = event.target.value;
                  setDistro(name);
                  setExecutable(
                    name === initialDistro
                      ? (initialExecutable ?? '')
                      : name === stored?.distro
                        ? (stored.executable ?? '')
                        : '',
                  );
                }}
              >
                <option value="" disabled>
                  选择发行版
                </option>
                {distros.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </Field>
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
          <span style={detailStyle} role="status">
            {status}
          </span>
        )}
        {error && (
          <span style={alertStyle} role="alert">
            {error}
          </span>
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
                style={inputStyle}
              />
            </Field>
            <Feedback connection={connection} confirmation={confirmation} />
            <div style={actionsStyle}>
              <Button
                type="submit"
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
