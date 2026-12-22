//! SSH 登录、主机指纹确认和到目标 Wingmate 网关的本地转发。
use super::{
    connection_panel, remote, remote_install, remote_profiles, remote_relay::BoxStream, Desktop,
};
use anyhow::{bail, ensure, Context, Result};
use russh::{
    client,
    keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKey},
    ChannelMsg,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{Manager, State, Webview};
use tokio_util::sync::CancellationToken;
use wingmate_launcher::errors::ErrorInfo;

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Auth {
    Password,
    Key,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    host: String,
    port: u16,
    username: String,
    pub(super) executable: Option<String>,
    identity_file: Option<String>,
    auth: Auth,
}

impl Target {
    pub(super) fn validate(&mut self) -> Result<()> {
        self.host = self
            .host
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_ascii_lowercase();
        if let Ok(address) = self.host.parse::<std::net::IpAddr>() {
            self.host = address.to_string();
        }
        self.username = self.username.trim().to_owned();
        ensure!(
            self.host.parse::<std::net::IpAddr>().is_ok()
                || (!self.host.is_empty()
                    && self.host.len() <= 253
                    && self
                        .host
                        .bytes()
                        .all(|ch| ch.is_ascii_alphanumeric() || b".-_".contains(&ch))),
            "SSH 主机地址无效"
        );
        ensure!(
            self.port != 0
                && !self.username.is_empty()
                && self.username.len() <= 256
                && !self.username.chars().any(char::is_control),
            "请填写有效的 SSH 端口和用户"
        );
        if matches!(self.auth, Auth::Key) {
            ensure!(
                self.identity_file.as_ref().is_some_and(|path| {
                    !path.trim().is_empty()
                        && path.len() <= 4096
                        && !path.chars().any(char::is_control)
                }),
                "请填写有效的本机 SSH 私钥路径"
            );
        } else {
            self.identity_file = None;
        }
        remote::validate_executable(self.executable.as_deref())
    }

    pub(super) fn same_account(&self, other: &Self) -> bool {
        self.host == other.host && self.port == other.port && self.username == other.username
    }

    pub(super) fn same_auth(&self, other: &Self) -> bool {
        self.same_account(other)
            && self.auth == other.auth
            && self.identity_file == other.identity_file
    }

    pub(super) fn display_address(&self) -> String {
        format!("{}@{}", self.username, self.authority())
    }

    fn authority(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(super) enum Reply {
    ConfirmHost {
        fingerprint: String,
    },
    CredentialRequired {
        message: String,
    },
    Install {
        offer: remote_install::Offer,
        path: String,
        cached: bool,
        downloaded: u64,
    },
    Ready,
    Connected,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(super) enum CheckReply {
    ConfirmHost {
        fingerprint: String,
    },
    CredentialRequired {
        message: String,
    },
    Checked {
        #[serde(flatten)]
        check: remote_install::UpdateCheck,
    },
}

pub(super) struct ReadySsh {
    session: Arc<Session>,
    target: Target,
    profile_id: Option<String>,
    secret: Option<String>,
    remember_secret: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ConnectRequest {
    target: Option<Target>,
    profile_id: Option<String>,
    secret: Option<String>,
    #[serde(default)]
    remember_secret: bool,
    fingerprint: Option<String>,
    approved: Option<remote_install::Offer>,
    progress_id: Option<u32>,
}

struct VerifyHost {
    path: PathBuf,
    endpoint: String,
    approved: Option<String>,
    unknown: Arc<Mutex<Option<String>>>,
}

impl VerifyHost {
    fn check(&self, fingerprint: &str) -> Result<bool> {
        let parent = self.path.parent().context("缺少 SSH 主机记录目录")?;
        fs::create_dir_all(parent)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.path.with_extension("lock"))?;
        fs2::FileExt::lock_exclusive(&lock)?;
        let mut hosts: BTreeMap<String, String> = match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(error.into()),
        };
        let address = self.endpoint.parse::<std::net::SocketAddr>().ok();
        let mut known = false;
        for (endpoint, recorded) in &hosts {
            if endpoint != &self.endpoint
                && !address.is_some_and(|address| endpoint.parse().ok() == Some(address))
            {
                continue;
            }
            ensure!(
                recorded == fingerprint,
                "SSH 主机指纹已变更，原指纹为 {recorded}，当前为 {fingerprint}"
            );
            known = true;
        }
        if known {
            return Ok(true);
        }
        if self.approved.as_deref() != Some(fingerprint) {
            *self.unknown.lock().unwrap() = Some(fingerprint.to_owned());
            return Ok(false);
        }
        hosts.insert(self.endpoint.clone(), fingerprint.to_owned());
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        file.write_all(&serde_json::to_vec(&hosts)?)?;
        file.persist(&self.path)?;
        Ok(true)
    }
}

impl client::Handler for VerifyHost {
    type Error = anyhow::Error;

    async fn check_server_key(&mut self, key: &PublicKey) -> Result<bool> {
        self.check(&key.fingerprint(HashAlg::Sha256).to_string())
    }
}

type Session = client::Handle<VerifyHost>;

async fn authenticate(session: &mut Session, target: &Target, secret: Option<&str>) -> Result<()> {
    let authenticated = match target.auth {
        Auth::Password => {
            let secret = secret
                .filter(|value| !value.is_empty())
                .context("请输入 SSH 密码")?;
            session
                .authenticate_password(&target.username, secret)
                .await?
                .success()
        }
        Auth::Key => {
            let path = target
                .identity_file
                .as_deref()
                .context("请填写 SSH 私钥路径")?;
            let key = keys::load_secret_key(path, secret).context("无法读取 SSH 私钥")?;
            let hash = session.best_supported_rsa_hash().await?.flatten();
            session
                .authenticate_publickey(
                    &target.username,
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                )
                .await?
                .success()
        }
    };
    ensure!(authenticated, "SSH 身份验证失败，请检查用户和凭据");
    Ok(())
}

async fn exec(
    session: &Session,
    command: String,
    timeout: Duration,
) -> Result<(u32, Vec<u8>, Vec<u8>)> {
    tokio::time::timeout(timeout, async {
        let mut channel = session.channel_open_session().await?;
        channel
            .exec(true, format!("sh -c {}", remote::shell_quote(&command)))
            .await?;
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        let mut status = None;
        while let Some(message) = channel.wait().await {
            let (target, data) = match message {
                ChannelMsg::Data { data } => (&mut stdout, data),
                ChannelMsg::ExtendedData { data, .. } => (&mut stderr, data),
                ChannelMsg::ExitStatus { exit_status } => {
                    status = Some(exit_status);
                    continue;
                }
                ChannelMsg::Failure => bail!("SSH 主机拒绝执行命令"),
                _ => continue,
            };
            ensure!(target.len() + data.len() <= 64 * 1024, "SSH 命令输出过长");
            target.extend_from_slice(&data);
        }
        Ok((status.context("SSH 命令未返回退出状态")?, stdout, stderr))
    })
    .await
    .context("SSH 命令执行超时")?
}

async fn checked_exec_timeout(
    session: &Session,
    script: String,
    timeout: Duration,
) -> Result<String> {
    let (status, stdout, stderr) = exec(session, script, timeout).await?;
    ensure!(
        status == 0,
        "SSH 命令失败（退出码 {status}）。{}",
        String::from_utf8_lossy(&stderr)
            .trim()
            .chars()
            .take(500)
            .collect::<String>()
    );
    Ok(String::from_utf8(stdout)?.trim().to_owned())
}

async fn checked_exec(session: &Session, script: String) -> Result<String> {
    checked_exec_timeout(session, script, Duration::from_secs(15)).await
}

async fn platform(session: &Session) -> Result<String> {
    let output = checked_exec(session, "uname -sm".into()).await?;
    Ok(output
        .lines()
        .last()
        .context("SSH 服务器未返回系统信息")?
        .to_owned())
}

async fn upload(
    session: &Session,
    download: remote_install::Download,
    offer: &remote_install::Offer,
    progress: &remote_install::Progress,
    cancellation: &CancellationToken,
    keep_backup: bool,
) -> Result<Option<String>> {
    let result = checked_exec(
        session,
        r#"
        umask 077
        base="$HOME/.wingmate/downloads"
        mkdir -p -- "$base" || exit
        mktemp "$base/.part.XXXXXXXXXX"
    "#
        .into(),
    )
    .await?;
    // 登录 Shell 可能有欢迎词。仅使用 mktemp 的最后一行和本任务专用的路径形状。
    let staged = result.lines().last().context("服务器未返回临时文件位置")?;
    let (base, name) = staged
        .rsplit_once('/')
        .context("服务器返回的临时文件位置无效")?;
    ensure!(
        base.starts_with('/')
            && base.ends_with("/.wingmate/downloads")
            && !staged.chars().any(char::is_control)
            && name
                .strip_prefix(".part.")
                .is_some_and(|suffix| suffix.len() == 10
                    && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())),
        "服务器返回的临时文件位置无效"
    );
    let transfer = tokio::time::timeout(Duration::from_secs(900), async {
        remote::cancellable(cancellation, async {
            let channel = session.channel_open_session().await?;
            channel.request_subsystem(true, "sftp").await?;
            let sftp = russh_sftp::client::SftpSession::new(channel.into_stream())
                .await
                .context("SSH 服务器未提供 SFTP")?;
            let mut output = sftp.create(staged).await?;
            remote_install::transfer(download, &mut output, offer.size, progress).await?;
            output.close().await?;
            sftp.close().await?;
            Ok::<(), anyhow::Error>(())
        })
        .await
        .map_err(anyhow::Error::msg)??;
        ensure!(!cancellation.is_cancelled(), "连接已取消");
        progress.stage(remote_install::Stage::Verify);
        let script = format!(
            "base={}; staged={}; {}",
            remote::shell_quote(base),
            remote::shell_quote(staged),
            remote_install::publish_script(&offer.asset, &offer.sha256, keep_backup),
        );
        let output = checked_exec_timeout(session, script, Duration::from_secs(60)).await?;
        let backup = if keep_backup {
            remote_install::parse_backup_path(&output)?
        } else {
            None
        };
        Ok::<Option<String>, anyhow::Error>(backup)
    })
    .await
    .context("SFTP 上传或安装超时");
    let cleanup = checked_exec(session, format!("rm -f -- {}", remote::shell_quote(staged))).await;
    let backup = transfer??;
    cleanup?;
    Ok(backup)
}

async fn open_ssh_workbench(
    attempt: remote::Attempt,
    progress: &remote_install::Progress,
    session: Arc<Session>,
    pairing: tauri::Url,
    target: Target,
    profile_id: Option<String>,
    secret: Option<String>,
    remember_secret: bool,
    installed: bool,
) -> Result<(), String> {
    let port = pairing.port().expect("validated gateway port");
    let dial_session = session.clone();
    let dial = move || {
        let session = dial_session.clone();
        async move {
            let channel = session
                .channel_open_direct_tcpip("127.0.0.1", u32::from(port), "127.0.0.1", 0)
                .await
                .context("SSH 主机拒绝转发到 Wingmate 网关")?;
            Ok(Box::new(channel.into_stream()) as BoxStream)
        }
    };
    progress.stage(remote_install::Stage::Connect);
    let address = target.display_address();
    let desktop = attempt.desktop.clone();
    let (relay, url, identity) = remote::prepare_tunnel(&attempt, pairing, dial).await?;
    attempt.verify()?;
    if let Some(id) = &profile_id {
        remote::check_saved_transport(&desktop.home, id, &identity)?;
    }
    let profile_id = remote_profiles::remember_ssh(
        &desktop,
        target,
        profile_id,
        secret,
        remember_secret,
        installed,
    )
    .await?;
    remote::open_workbench(
        attempt,
        url,
        address.clone(),
        "ssh".into(),
        identity.host_id.clone(),
        Some(relay),
    )
    .await?;
    remote::remember_host(
        &desktop,
        identity,
        remote::HostRoute::Ssh {
            profile_id,
            address,
        },
        true,
    )
    .await?;
    Ok(())
}

pub(super) async fn finish_ready(
    attempt: remote::Attempt,
    token: &CancellationToken,
    progress: &remote_install::Progress,
    ready: ReadySsh,
) -> Result<(), String> {
    progress.stage(remote_install::Stage::Prepare);
    let pairing = remote::cancellable(
        token,
        remote::bootstrap(None, |command, timeout| {
            exec(&ready.session, command, timeout)
        }),
    )
    .await?
    .map_err(|error| format!("无法进入已安装的 SSH 主机：{error:#}"))?;
    open_ssh_workbench(
        attempt,
        progress,
        ready.session,
        pairing,
        ready.target,
        ready.profile_id,
        ready.secret,
        ready.remember_secret,
        true,
    )
    .await
    .map_err(|error| {
        if error == "连接已取消" {
            error
        } else {
            format!("无法进入已安装的 SSH 主机：{error}")
        }
    })
}

enum SessionReply {
    Connected(Session),
    ConfirmHost { fingerprint: String },
    CredentialRequired { message: String },
}

#[allow(clippy::too_many_arguments)]
async fn open_session(
    desktop: &Desktop,
    attempt: &remote::Attempt,
    token: &CancellationToken,
    progress: &remote_install::Progress,
    target: &Target,
    credential: Option<uuid::Uuid>,
    secret: Option<&str>,
    fingerprint: Option<String>,
    background: bool,
) -> Result<SessionReply, String> {
    progress.stage(remote_install::Stage::Check);
    let endpoint = target.authority();
    let unknown = Arc::new(Mutex::new(None));
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    };
    let session = remote::cancellable(
        token,
        tokio::time::timeout(
            Duration::from_secs(15),
            client::connect(
                Arc::new(config),
                (target.host.as_str(), target.port),
                VerifyHost {
                    path: desktop.home.join("ssh-hosts.json"),
                    endpoint,
                    approved: fingerprint,
                    unknown: unknown.clone(),
                },
            ),
        ),
    )
    .await?
    .map_err(|_| "SSH 连接超时".to_owned())?;
    if background {
        attempt.verify_background()?;
    } else {
        attempt.verify()?;
    }
    let mut session = match session {
        Ok(session) => session,
        Err(error) => {
            return match unknown.lock().unwrap().take() {
                Some(fingerprint) => Ok(SessionReply::ConfirmHost { fingerprint }),
                None => Err(format!("无法连接 SSH 主机：{error}")),
            }
        }
    };
    progress.stage(remote_install::Stage::Login);
    let stored = if let Some(id) = credential.filter(|_| secret.is_none()) {
        match remote_profiles::ssh_credential(desktop, id).await {
            Ok(Some(value)) => Some(value),
            Ok(None) | Err(_) => {
                return Ok(SessionReply::CredentialRequired {
                    message: "无法读取已保存的 SSH 凭据，请重新输入。".into(),
                })
            }
        }
    } else {
        None
    };
    let provided = secret
        .or(stored.as_deref())
        .filter(|value| !value.is_empty());
    let authenticated = remote::cancellable(
        token,
        tokio::time::timeout(
            Duration::from_secs(20),
            authenticate(&mut session, target, provided),
        ),
    )
    .await?
    .map_err(|_| "SSH 登录超时".to_owned())?;
    if let Err(error) = authenticated {
        if stored.is_some() {
            return Ok(SessionReply::CredentialRequired {
                message: format!("已保存的 SSH 凭据无法登录，请重新输入。{error:#}"),
            });
        }
        return Err(format!("{error:#}"));
    }
    Ok(SessionReply::Connected(session))
}

async fn resolve_target(
    desktop: &Desktop,
    target: Option<Target>,
    profile_id: Option<&str>,
) -> Result<(Target, Option<uuid::Uuid>), String> {
    let (mut target, credential) = if let Some(id) = profile_id {
        remote_profiles::ssh_target(desktop, id.to_owned()).await?
    } else {
        (target.ok_or("请填写 SSH 主机")?, None)
    };
    target.validate().map_err(|error| error.to_string())?;
    Ok((target, credential))
}

async fn download_and_upload(
    desktop: &Desktop,
    attempt: &remote::Attempt,
    token: &CancellationToken,
    progress: &remote_install::Progress,
    session: &Session,
    offer: &remote_install::Offer,
    keep_backup: bool,
) -> Result<Option<String>, String> {
    attempt.verify_background()?;
    async {
        let download = remote::cancellable(token, async {
            let platform = platform(session).await?;
            remote_install::download(&desktop.home, &platform, offer, progress).await
        })
        .await
        .map_err(anyhow::Error::msg)??;
        attempt.verify_background().map_err(anyhow::Error::msg)?;
        upload(session, download, offer, progress, token, keep_backup).await
    }
    .await
    .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub(super) async fn check_ssh_update(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    request: ConnectRequest,
    instance: Option<String>,
) -> Result<CheckReply, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    let (target, credential) =
        resolve_target(&desktop, request.target, request.profile_id.as_deref()).await?;
    let (attempt, job) = remote::Attempt::transport(
        &webview,
        &desktop,
        remote::TransportKind::Ssh,
        target.display_address(),
        request.profile_id,
        remote_install::Operation::Connect,
        None,
        None,
        request.progress_id,
        instance.as_deref(),
    )?;
    let app = webview.app_handle().clone();
    let desktop = desktop.inner().clone();
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(async move {
        let progress = remote_install::Progress::new(app.clone(), desktop.clone(), job.job_id);
        let outcome: Result<CheckReply, String> = async {
            let session = match open_session(
                &desktop,
                &attempt,
                &job.token,
                &progress,
                &target,
                credential,
                request.secret.as_deref(),
                request.fingerprint,
                false,
            )
            .await?
            {
                SessionReply::Connected(session) => session,
                SessionReply::ConfirmHost { fingerprint } => {
                    return Ok(CheckReply::ConfirmHost { fingerprint })
                }
                SessionReply::CredentialRequired { message } => {
                    return Ok(CheckReply::CredentialRequired { message })
                }
            };
            attempt.verify()?;
            progress.stage(remote_install::Stage::Prepare);
            let check = remote_install::check_remote(
                &desktop.home,
                target.executable.as_deref(),
                false,
                &job.token,
                |script, timeout| exec(&session, script, timeout),
            )
            .await?;
            attempt.verify()?;
            Ok(CheckReply::Checked { check })
        }
        .await;
        let reply = match outcome {
            Ok(reply) => {
                job.finish_clear();
                Ok(reply)
            }
            Err(error) => {
                job.finish_failed(error.clone(), error == "连接已取消");
                Err(error)
            }
        };
        let _ = reply_tx.send(reply);
    });
    Ok(reply_rx
        .await
        .map_err(|_| ErrorInfo::new("cancelled", "连接已取消"))??)
}

#[tauri::command]
pub(super) async fn update_ssh(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    request: ConnectRequest,
    instance: Option<String>,
) -> Result<Reply, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    let offer = request.approved.ok_or("请先检查更新并确认版本")?;
    let (mut target, credential) =
        resolve_target(&desktop, request.target, request.profile_id.as_deref()).await?;
    let (attempt, job) = remote::Attempt::transport(
        &webview,
        &desktop,
        remote::TransportKind::Ssh,
        target.display_address(),
        request.profile_id.clone(),
        remote_install::Operation::Update,
        Some(offer.tag.clone()),
        Some(offer.asset.clone()),
        request.progress_id,
        instance.as_deref(),
    )?;
    let app = webview.app_handle().clone();
    let desktop = desktop.inner().clone();
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(async move {
        enum Outcome {
            Reply(Reply),
            Ready(ReadySsh),
        }
        let progress = remote_install::Progress::new(app.clone(), desktop.clone(), job.job_id);
        let outcome: Result<Outcome, String> = async {
            let session = match open_session(
                &desktop,
                &attempt,
                &job.token,
                &progress,
                &target,
                credential,
                request.secret.as_deref(),
                request.fingerprint,
                true,
            )
            .await?
            {
                SessionReply::Connected(session) => session,
                SessionReply::ConfirmHost { fingerprint } => {
                    return Ok(Outcome::Reply(Reply::ConfirmHost { fingerprint }))
                }
                SessionReply::CredentialRequired { message } => {
                    return Ok(Outcome::Reply(Reply::CredentialRequired { message }))
                }
            };
            let backup = download_and_upload(
                &desktop, &attempt, &job.token, &progress, &session, &offer, true,
            )
            .await?;
            attempt.verify_background()?;
            progress.stage(remote_install::Stage::Prepare);
            remote_install::activate_updated_service(
                &offer.asset,
                backup.as_deref(),
                target.executable.as_deref(),
                |command, timeout| exec(&session, command, timeout),
            )
            .await
            .map_err(|error| format!("{error:#}"))?;
            let saved_id = remote_profiles::remember_ssh(
                &desktop,
                target.clone(),
                request.profile_id,
                request.secret,
                request.remember_secret,
                true,
            )
            .await?;
            target.executable = None;
            connection_panel::refresh_records(&app, &desktop);
            attempt.verify_background()?;
            Ok(Outcome::Ready(ReadySsh {
                session: Arc::new(session),
                target,
                profile_id: Some(saved_id),
                secret: None,
                remember_secret: false,
            }))
        }
        .await;
        let reply = match outcome {
            Ok(Outcome::Ready(ready)) => {
                job.finish_ready(remote::ReadyConnection::Ssh(Box::new(ready)));
                Ok(Reply::Ready)
            }
            Ok(Outcome::Reply(reply)) => {
                job.finish_clear();
                Ok(reply)
            }
            Err(error) => {
                job.finish_failed(error.clone(), error == "连接已取消");
                Err(error)
            }
        };
        let _ = reply_tx.send(reply);
    });
    Ok(reply_rx
        .await
        .map_err(|_| ErrorInfo::new("cancelled", "连接已取消"))??)
}

#[tauri::command]
pub(super) async fn connect_ssh(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    request: ConnectRequest,
    instance: Option<String>,
) -> Result<Reply, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    let (target, credential) =
        resolve_target(&desktop, request.target, request.profile_id.as_deref()).await?;
    let installing = request.approved.is_some();
    let operation = if installing {
        remote_install::Operation::Install
    } else {
        remote_install::Operation::Connect
    };
    let (mut attempt, job) = remote::Attempt::transport(
        &webview,
        &desktop,
        remote::TransportKind::Ssh,
        target.display_address(),
        request.profile_id.clone(),
        operation,
        request.approved.as_ref().map(|offer| offer.tag.clone()),
        request.approved.as_ref().map(|offer| offer.asset.clone()),
        request.progress_id,
        instance.as_deref(),
    )?;
    let app = webview.app_handle().clone();
    let desktop = desktop.inner().clone();
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(async move {
        enum Outcome {
            Reply(Reply),
            Ready(ReadySsh),
        }
        let progress = remote_install::Progress::new(app.clone(), desktop.clone(), job.job_id);
        let outcome: Result<Outcome, String> = async {
            let session = match open_session(
                &desktop,
                &attempt,
                &job.token,
                &progress,
                &target,
                credential,
                request.secret.as_deref(),
                request.fingerprint,
                installing,
            )
            .await?
            {
                SessionReply::Connected(session) => session,
                SessionReply::ConfirmHost { fingerprint } => {
                    return Ok(Outcome::Reply(Reply::ConfirmHost { fingerprint }))
                }
                SessionReply::CredentialRequired { message } => {
                    return Ok(Outcome::Reply(Reply::CredentialRequired { message }))
                }
            };
            if let Some(offer) = &request.approved {
                download_and_upload(
                    &desktop, &attempt, &job.token, &progress, &session, offer, false,
                )
                .await?;
                attempt.verify_background()?;
                if instance.is_none() && !connection_panel::is_open(&app) {
                    progress.stage(remote_install::Stage::Prepare);
                    remote::cancellable(
                        &job.token,
                        remote::warm_service(None, |command, timeout| {
                            exec(&session, command, timeout)
                        }),
                    )
                    .await?
                    .map_err(|error| format!("{error:#}"))?;
                    attempt.verify_background()?;
                    if !connection_panel::is_open(&app) {
                        return Ok(Outcome::Ready(ReadySsh {
                            session: Arc::new(session),
                            target,
                            profile_id: request.profile_id,
                            secret: request.secret,
                            remember_secret: request.remember_secret,
                        }));
                    }
                }
                attempt.refresh_for_open()?;
            } else {
                attempt.verify()?;
            }
            progress.stage(remote_install::Stage::Prepare);
            let pairing = remote::cancellable(
                &job.token,
                remote::bootstrap(
                    target.executable.as_deref().filter(|_| !installing),
                    |command, timeout| exec(&session, command, timeout),
                ),
            )
            .await?;
            let pairing = match pairing {
                Ok(pairing) => pairing,
                Err(error) if !installing && error.is::<remote::MissingExecutable>() => {
                    let offer = remote::cancellable(&job.token, async {
                        let platform = platform(&session).await?;
                        remote_install::latest(&platform).await
                    })
                    .await?
                    .map_err(|error| format!("找不到 Wingmate。{error:#}"))?;
                    let cached = remote_install::is_cached(&desktop.home, &offer).await;
                    let downloaded = if cached {
                        0
                    } else {
                        remote_install::partial_downloaded(&desktop.home, &offer)
                    };
                    let path = offer.destination();
                    attempt.verify()?;
                    return Ok(Outcome::Reply(Reply::Install {
                        offer,
                        path,
                        cached,
                        downloaded,
                    }));
                }
                Err(error) => return Err(format!("{error:#}")),
            };
            open_ssh_workbench(
                attempt,
                &progress,
                Arc::new(session),
                pairing,
                target,
                request.profile_id,
                request.secret,
                request.remember_secret,
                installing,
            )
            .await?;
            if installing && instance.is_none() {
                connection_panel::dismiss(&app);
            }
            Ok(Outcome::Reply(Reply::Connected))
        }
        .await;
        let reply = match outcome {
            Ok(Outcome::Ready(ready)) => {
                job.finish_ready(remote::ReadyConnection::Ssh(Box::new(ready)));
                Ok(Reply::Ready)
            }
            Ok(Outcome::Reply(reply)) => {
                job.finish_clear();
                Ok(reply)
            }
            Err(error) => {
                job.finish_failed(error.clone(), error == "连接已取消");
                Err(error)
            }
        };
        let _ = reply_tx.send(reply);
    });
    Ok(reply_rx
        .await
        .map_err(|_| ErrorInfo::new("cancelled", "连接已取消"))??)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_legacy_ipv6_host_key_after_normalizing_the_address() -> Result<()> {
        let home = tempfile::tempdir()?;
        let path = home.path().join("ssh-hosts.json");
        fs::write(&path, br#"{"[0:0:0:0:0:0:0:1]:22":"original"}"#)?;
        let host = VerifyHost {
            path,
            endpoint: "[::1]:22".into(),
            approved: None,
            unknown: Arc::new(Mutex::new(None)),
        };
        assert!(host.check("original")?);
        assert!(host.check("changed").is_err());
        Ok(())
    }
}
