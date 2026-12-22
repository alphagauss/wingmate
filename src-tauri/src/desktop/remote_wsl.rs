//! 枚举 WSL 发行版并在所选实例中接入 Wingmate 的回环网关。
use super::{connection_panel, remote, remote_install, remote_relay::BoxStream, Desktop};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    net::SocketAddrV4,
    pin::Pin,
    process::Stdio,
    sync::Arc,
    task::{Context as TaskContext, Poll},
    time::Duration,
};
use tauri::{Manager, State, Url, Webview};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, Join, ReadBuf},
    process::{Child, ChildStdin, ChildStdout, Command},
};
use wingmate_launcher::errors::ErrorInfo;

fn command() -> Command {
    let mut command = Command::new("wsl.exe");
    command.kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

fn distro_command(distro: &str, script: String) -> Command {
    let mut command = command();
    command.args(["--distribution", distro, "--exec", "sh", "-c", &script]);
    command
}

fn decode(output: &[u8]) -> String {
    let utf16 = output.starts_with(&[0xff, 0xfe])
        || (output.len() >= 2
            && output.chunks_exact(2).filter(|pair| pair[1] == 0).count() > output.len() / 4);
    if utf16 {
        let bytes = output.strip_prefix(&[0xff, 0xfe]).unwrap_or(output);
        return String::from_utf16_lossy(
            &bytes
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect::<Vec<_>>(),
        );
    }
    String::from_utf8_lossy(output).into_owned()
}

#[tauri::command]
pub(super) async fn list_wsl(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    instance: Option<String>,
) -> Result<Vec<String>, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    if !cfg!(windows) {
        return Ok(Vec::new());
    }
    let output = tokio::time::timeout(
        Duration::from_secs(8),
        command().args(["--list", "--quiet"]).output(),
    )
    .await
    .map_err(|_| ErrorInfo::new("timeout", "列出 WSL 发行版超时"))?
    .map_err(|error| ErrorInfo::new("desktop_error", &format!("无法运行 WSL：{error}")))?;
    if !output.status.success() {
        let details = decode(&output.stderr);
        return Err(ErrorInfo::new(
            "desktop_error",
            &format!("无法读取 WSL 发行版。{}", details.trim()),
        ));
    }
    Ok(decode(&output.stdout)
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect())
}

struct Stream {
    pipe: Join<ChildStdout, ChildStdin>,
    _process: Child,
}

impl AsyncRead for Stream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut TaskContext<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.pipe).poll_read(context, buffer)
    }
}

impl AsyncWrite for Stream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut TaskContext<'_>,
        buffer: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.pipe).poll_write(context, buffer)
    }
    fn poll_flush(
        mut self: Pin<&mut Self>,
        context: &mut TaskContext<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.pipe).poll_flush(context)
    }
    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        context: &mut TaskContext<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.pipe).poll_shutdown(context)
    }
}

struct GatewayProcess {
    node: String,
    pid: String,
    started: String,
    port: String,
}

impl GatewayProcess {
    async fn dial(&self, distro: &str) -> Result<BoxStream> {
        let mut child = command()
            .args([
                "--distribution",
                distro,
                "--exec",
                "env",
                "-u",
                "NODE_OPTIONS",
                "-u",
                "NODE_PATH",
                &self.node,
                "--input-type=commonjs",
                "--eval",
                include_str!("remote_wsl_relay.cjs"),
                "--",
                &self.port,
                &self.pid,
                &self.started,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("无法在所选 WSL 发行版运行转发程序")?;
        let mut stdout = child.stdout.take().unwrap();
        let state = stdout.read_u8().await.context("WSL 转发未返回就绪状态")?;
        ensure!(state == 0, "无法确认实际网关属于所选 WSL 发行版的 Wingmate");
        let pipe = tokio::io::join(stdout, child.stdin.take().unwrap());
        Ok(Box::new(Stream {
            pipe,
            _process: child,
        }))
    }
}

async fn exec(distro: &str, script: String, timeout: Duration) -> Result<(u32, Vec<u8>, Vec<u8>)> {
    let output = tokio::time::timeout(timeout, distro_command(distro, script).output())
        .await
        .context("WSL 命令执行超时")??;
    Ok((
        output
            .status
            .code()
            .and_then(|code| u32::try_from(code).ok())
            .unwrap_or(1),
        output.stdout,
        decode(&output.stderr).into_bytes(),
    ))
}

async fn platform(distro: &str) -> Result<(String, String)> {
    let (code, stdout, _) =
        exec(distro, "uname -sm && id -un".into(), Duration::from_secs(8)).await?;
    ensure!(code == 0, "无法读取 WSL 发行版信息");
    let output = decode(&stdout);
    let (platform, user) = output.trim().split_once('\n').context("未获得 WSL 用户")?;
    Ok((platform.trim().into(), user.trim().into()))
}

async fn gateway_process(
    distro: &str,
    executable: Option<&str>,
    pairing: &Url,
) -> Result<GatewayProcess> {
    const STATUS: &str = "__wingmate_service_status__";
    const DOCTOR: &str = "__wingmate_doctor__";
    let (code, stdout, _) = exec(distro, format!(
        "{}; printf '\\n{STATUS}\\n'; \"$wm\" service-status || exit; printf '\\n{DOCTOR}\\n'; exec \"$wm\" doctor",
        remote::executable_script(executable)
    ), Duration::from_secs(12)).await?;
    ensure!(code == 0, "无法查询 WSL 中的 Wingmate 管理服务和 Node.js");
    let text = std::str::from_utf8(&stdout)?;
    let (before_doctor, doctor) = text
        .rsplit_once(DOCTOR)
        .context("Wingmate 未返回 Node.js 信息")?;
    let (_, status) = before_doctor
        .rsplit_once(STATUS)
        .context("Wingmate 未返回管理服务状态")?;
    #[derive(Deserialize)]
    struct Status {
        pid: u32,
        web_address: SocketAddrV4,
    }
    let status: Status = serde_json::from_str(status).context("无法识别 Wingmate 管理服务状态")?;
    ensure!(
        status.pid != 0
            && status.web_address.ip().is_loopback()
            && Some(status.web_address.port()) == pairing.port(),
        "WSL 中的 Wingmate 网关已变化，请重新连接"
    );
    let doctor: serde_json::Value =
        serde_json::from_str(doctor).context("无法识别 Wingmate Node.js 诊断")?;
    let node = doctor
        .pointer("/node/info/path")
        .and_then(serde_json::Value::as_str)
        .context("Wingmate 未找到可用于 WSL 转发的 Node.js")?;
    remote::validate_executable(Some(node))?;
    let pid = status.pid.to_string();
    let (code, stat, _) = exec(
        distro,
        format!("exec cat /proc/{pid}/stat"),
        Duration::from_secs(5),
    )
    .await?;
    ensure!(code == 0, "WSL 中的 Wingmate 管理服务已退出");
    let started = std::str::from_utf8(&stat)?
        .rsplit_once(") ")
        .and_then(|(_, fields)| fields.split_whitespace().nth(19))
        .filter(|value| value.parse::<u64>().is_ok())
        .context("无法确认 WSL 中 Wingmate 管理服务的启动时间")?;
    Ok(GatewayProcess {
        node: node.into(),
        pid,
        started: started.into(),
        port: status.web_address.port().to_string(),
    })
}

async fn upload(
    distro: &str,
    download: remote_install::Download,
    offer: &remote_install::Offer,
    progress: &remote_install::Progress,
    cancellation: &tokio_util::sync::CancellationToken,
    keep_backup: bool,
) -> Result<Option<String>> {
    let script = format!(
        r#"
        umask 077
        base="$HOME/.wingmate/downloads"
        mkdir -p -- "$base" || exit
        staged=$(mktemp "$base/.part.XXXXXXXXXX") || exit
        trap 'rm -f -- "$staged"' EXIT
        trap 'exit 1' HUP INT TERM
        head -c {} > "$staged" || exit
        IFS= read -r action && [ "$action" = install ] || exit 1
        {}
    "#,
        offer.size,
        remote_install::publish_script(&offer.asset, &offer.sha256, keep_backup)
    );
    let mut process = distro_command(distro, script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("无法向 WSL 传输 Wingmate")?;
    let mut input = process.stdin.take().context("WSL 未提供写入管道")?;
    let (write, output) = tokio::time::timeout(Duration::from_secs(900), async move {
        tokio::join!(
            async move {
                remote::cancellable(
                    cancellation,
                    remote_install::transfer(download, &mut input, offer.size, progress),
                )
                .await
                .map_err(anyhow::Error::msg)??;
                ensure!(!cancellation.is_cancelled(), "连接已取消");
                progress.stage(remote_install::Stage::Verify);
                input.write_all(b"install\n").await?;
                input.shutdown().await?;
                Ok::<(), anyhow::Error>(())
            },
            process.wait_with_output()
        )
    })
    .await
    .context("WSL 安装超时")?;
    if cancellation.is_cancelled() {
        if let Err(error) = write {
            return Err(error);
        }
    }
    let output = output?;
    ensure!(
        output.status.success(),
        "安装 Wingmate 失败。{}",
        decode(&output.stderr).trim()
    );
    write?;
    if keep_backup {
        let text = String::from_utf8_lossy(&output.stdout);
        remote_install::parse_backup_path(&text)
    } else {
        Ok(None)
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(super) enum Reply {
    Install {
        offer: remote_install::Offer,
        user: String,
        path: String,
        cached: bool,
        downloaded: u64,
    },
    Ready,
    Connected,
}

pub(super) struct ReadyWsl {
    distro: String,
}

async fn open_wsl_workbench(
    attempt: remote::Attempt,
    token: &tokio_util::sync::CancellationToken,
    progress: &remote_install::Progress,
    distro: String,
    executable: Option<String>,
    gateway: Url,
) -> Result<(), String> {
    progress.stage(remote_install::Stage::Connect);
    let process = Arc::new(
        remote::cancellable(
            token,
            gateway_process(&distro, executable.as_deref(), &gateway),
        )
        .await?
        .map_err(|error| format!("{error:#}"))?,
    );
    let profile = super::remote_profiles::WslProfile {
        distro: distro.clone(),
        executable,
    };
    let address = distro.clone();
    let desktop = attempt.desktop.clone();
    let (relay, url, identity) = remote::prepare_tunnel(&attempt, gateway, move || {
        let distro = distro.clone();
        let process = process.clone();
        async move { process.dial(&distro).await }
    })
    .await?;
    remote::check_saved_transport(&desktop.home, &address, &identity)?;
    let executable = profile.executable.clone();
    remote::open_workbench(
        attempt,
        url,
        address.clone(),
        "wsl".into(),
        identity.host_id.clone(),
        Some(relay),
    )
    .await?;
    super::remote_profiles::remember_wsl(&desktop, profile).await;
    remote::remember_host(
        &desktop,
        identity,
        remote::HostRoute::Wsl {
            distro: address,
            executable,
        },
        true,
    )
    .await?;
    Ok(())
}

pub(super) async fn finish_ready(
    attempt: remote::Attempt,
    token: &tokio_util::sync::CancellationToken,
    progress: &remote_install::Progress,
    ready: ReadyWsl,
) -> Result<(), String> {
    progress.stage(remote_install::Stage::Prepare);
    let gateway = remote::cancellable(
        token,
        remote::bootstrap(None, |script, timeout| exec(&ready.distro, script, timeout)),
    )
    .await?
    .map_err(|error| format!("无法进入已安装的 WSL 发行版：{error:#}"))?;
    open_wsl_workbench(attempt, token, progress, ready.distro, None, gateway)
        .await
        .map_err(|error| {
            if error == "连接已取消" {
                error
            } else {
                format!("无法进入已安装的 WSL 发行版：{error}")
            }
        })
}

fn validate_distro(distro: &str, executable: Option<&str>) -> Result<()> {
    ensure!(cfg!(windows), "WSL 连接需要 Windows");
    ensure!(
        !distro.is_empty()
            && distro.len() <= 256
            && !distro.starts_with('-')
            && !distro.chars().any(char::is_control),
        "请选择有效的 WSL 发行版"
    );
    remote::validate_executable(executable)
}

async fn download_and_upload(
    desktop: &Desktop,
    attempt: &remote::Attempt,
    token: &tokio_util::sync::CancellationToken,
    progress: &remote_install::Progress,
    distro: &str,
    offer: &remote_install::Offer,
    keep_backup: bool,
) -> Result<Option<String>, String> {
    async {
        let download = remote::cancellable(token, async {
            let (platform, _) = platform(distro).await?;
            remote_install::download(&desktop.home, &platform, offer, progress).await
        })
        .await
        .map_err(anyhow::Error::msg)??;
        attempt.verify_background().map_err(anyhow::Error::msg)?;
        upload(distro, download, offer, progress, token, keep_backup).await
    }
    .await
    .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub(super) async fn check_wsl_update(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    distro: String,
    executable: Option<String>,
    progress_id: Option<u32>,
    instance: Option<String>,
) -> Result<remote_install::UpdateCheck, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    validate_distro(&distro, executable.as_deref()).map_err(|error| error.to_string())?;
    let (attempt, job) = remote::Attempt::transport(
        &webview,
        &desktop,
        remote::TransportKind::Wsl,
        distro.clone(),
        None,
        remote_install::Operation::Connect,
        None,
        None,
        progress_id,
        instance.as_deref(),
    )?;
    let app = webview.app_handle().clone();
    let desktop = desktop.inner().clone();
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(async move {
        let progress = remote_install::Progress::new(app.clone(), desktop.clone(), job.job_id);
        let outcome: Result<remote_install::UpdateCheck, String> = async {
            progress.stage(remote_install::Stage::Prepare);
            let check = remote_install::check_remote(
                &desktop.home,
                executable.as_deref(),
                true,
                &job.token,
                |script, timeout| exec(&distro, script, timeout),
            )
            .await?;
            attempt.verify()?;
            Ok(check)
        }
        .await;
        let reply = match outcome {
            Ok(check) => {
                job.finish_clear();
                Ok(check)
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
pub(super) async fn update_wsl(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    distro: String,
    executable: Option<String>,
    approved: remote_install::Offer,
    progress_id: Option<u32>,
    instance: Option<String>,
) -> Result<Reply, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    validate_distro(&distro, executable.as_deref()).map_err(|error| error.to_string())?;
    let (attempt, job) = remote::Attempt::transport(
        &webview,
        &desktop,
        remote::TransportKind::Wsl,
        distro.clone(),
        None,
        remote_install::Operation::Update,
        Some(approved.tag.clone()),
        Some(approved.asset.clone()),
        progress_id,
        instance.as_deref(),
    )?;
    let app = webview.app_handle().clone();
    let desktop = desktop.inner().clone();
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(async move {
        let progress = remote_install::Progress::new(app.clone(), desktop.clone(), job.job_id);
        let outcome: Result<ReadyWsl, String> = async {
            progress.stage(remote_install::Stage::Check);
            let backup = download_and_upload(
                &desktop, &attempt, &job.token, &progress, &distro, &approved, true,
            )
            .await?;
            attempt.verify_background()?;
            progress.stage(remote_install::Stage::Prepare);
            remote_install::activate_updated_service(
                &approved.asset,
                backup.as_deref(),
                executable.as_deref(),
                |script, timeout| exec(&distro, script, timeout),
            )
            .await
            .map_err(|error| format!("{error:#}"))?;
            super::remote_profiles::clear_wsl_executable(&desktop, distro.clone()).await;
            connection_panel::refresh_records(&app, &desktop);
            attempt.verify_background()?;
            Ok(ReadyWsl { distro })
        }
        .await;
        let reply = match outcome {
            Ok(ready) => {
                job.finish_ready(remote::ReadyConnection::Wsl(ready));
                Ok(Reply::Ready)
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
pub(super) async fn connect_wsl(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    distro: String,
    mut executable: Option<String>,
    approved: Option<remote_install::Offer>,
    progress_id: Option<u32>,
    instance: Option<String>,
) -> Result<Reply, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    let installing = approved.is_some();
    let operation = if installing {
        remote_install::Operation::Install
    } else {
        remote_install::Operation::Connect
    };
    let (mut attempt, job) = remote::Attempt::transport(
        &webview,
        &desktop,
        remote::TransportKind::Wsl,
        distro.clone(),
        None,
        operation,
        approved.as_ref().map(|offer| offer.tag.clone()),
        approved.as_ref().map(|offer| offer.asset.clone()),
        progress_id,
        instance.as_deref(),
    )?;
    let app = webview.app_handle().clone();
    let desktop = desktop.inner().clone();
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(async move {
        enum Outcome {
            Reply(Reply),
            Ready(ReadyWsl),
        }
        let progress = remote_install::Progress::new(app.clone(), desktop.clone(), job.job_id);
        let outcome: Result<Outcome, String> = async {
            progress.stage(remote_install::Stage::Check);
            validate_distro(&distro, executable.as_deref())
                .map_err(|error| format!("{error:#}"))?;
            if let Some(offer) = &approved {
                download_and_upload(
                    &desktop, &attempt, &job.token, &progress, &distro, offer, false,
                )
                .await?;
                executable = None;
            }
            if installing {
                attempt.verify_background()?;
                if instance.is_none() && !connection_panel::is_open(&app) {
                    progress.stage(remote_install::Stage::Prepare);
                    remote::cancellable(
                        &job.token,
                        remote::warm_service(None, |script, timeout| {
                            exec(&distro, script, timeout)
                        }),
                    )
                    .await?
                    .map_err(|error| format!("{error:#}"))?;
                    attempt.verify_background()?;
                    if !connection_panel::is_open(&app) {
                        return Ok(Outcome::Ready(ReadyWsl { distro }));
                    }
                }
                attempt.refresh_for_open()?;
            } else {
                attempt.verify()?;
            }
            progress.stage(remote_install::Stage::Prepare);
            let gateway = match remote::cancellable(
                &job.token,
                remote::bootstrap(executable.as_deref(), |script, timeout| {
                    exec(&distro, script, timeout)
                }),
            )
            .await?
            {
                Ok(gateway) => gateway,
                Err(error) if !installing && error.is::<remote::MissingExecutable>() => {
                    let (offer, user) = remote::cancellable(&job.token, async {
                        let (platform, user) = platform(&distro).await?;
                        let offer = remote_install::latest(&platform).await?;
                        Ok::<_, anyhow::Error>((offer, user))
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
                        user,
                        path,
                        cached,
                        downloaded,
                    }));
                }
                Err(error) => return Err(format!("{error:#}")),
            };
            open_wsl_workbench(attempt, &job.token, &progress, distro, executable, gateway).await?;
            if installing && instance.is_none() {
                connection_panel::dismiss(&app);
            }
            Ok(Outcome::Reply(Reply::Connected))
        }
        .await;
        let reply = match outcome {
            Ok(Outcome::Ready(ready)) => {
                job.finish_ready(remote::ReadyConnection::Wsl(ready));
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
