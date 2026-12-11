use crate::{host, runtime};
use anyhow::{ensure, Context, Result};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs,
    io::{BufRead, BufReader, Write},
    net::SocketAddrV4,
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

const BINARY: &str = if cfg!(windows) {
    "cloudflared.exe"
} else {
    "cloudflared"
};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Quick,
    Named,
}

#[derive(Serialize, Deserialize)]
struct Named {
    hostname: String,
    token: String,
}

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct Config {
    pub(crate) enabled: Option<Mode>,
    named: Option<Named>,
}

fn hostname(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 253
        || !value.contains('.')
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        || value.split('.').any(|part| {
            part.is_empty() || part.len() > 63 || part.starts_with('-') || part.ends_with('-')
        })
    {
        return None;
    }
    let url = Url::parse(&format!("https://{value}")).ok()?;
    url.domain().map(str::to_owned)
}

impl Config {
    pub(crate) fn hostname(&self) -> Option<&str> {
        self.named.as_ref().map(|named| named.hostname.as_str())
    }

    fn path(home: &Path) -> PathBuf {
        home.join("tunnel/config.json")
    }

    pub(crate) fn load(home: &Path) -> Result<Self> {
        match fs::read(Self::path(home)) {
            Ok(bytes) => serde_json::from_slice(&bytes).context("公网隧道配置无法读取"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error).context("公网隧道配置无法读取"),
        }
    }

    pub(crate) fn save(&self, home: &Path) -> Result<()> {
        fs::create_dir_all(home.join("tunnel"))?;
        host::publish(&Self::path(home), self)
    }

    pub(crate) fn configure(&mut self, host: &str, token: Option<String>) -> Result<()> {
        let hostname = hostname(host).context("请输入公开域名，不含协议、端口或路径")?;
        let token = token
            .map(|token| token.trim().to_owned())
            .or_else(|| self.named.as_ref().map(|named| named.token.clone()))
            .filter(|token| !token.is_empty() && !token.chars().any(char::is_whitespace))
            .context("请输入 Cloudflare Tunnel Token")?;
        self.named = Some(Named { hostname, token });
        Ok(())
    }

    pub(crate) fn check(&self, mode: Mode) -> Result<()> {
        if mode == Mode::Named {
            let named = self.named.as_ref().context("请先配置具名隧道")?;
            ensure!(
                hostname(&named.hostname).as_deref() == Some(named.hostname.as_str()),
                "公开域名无效"
            );
            ensure!(!named.token.is_empty(), "请先配置 Tunnel Token");
        }
        Ok(())
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Status {
    pub mode: Option<Mode>,
    pub hostname: Option<String>,
    pub url: Option<String>,
    pub error: Option<String>,
    pub progress: Option<Progress>,
    pub named_service: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Progress {
    stage: String,
    received: Option<u64>,
    total: Option<u64>,
}

impl Progress {
    fn stage(stage: &str) -> Self {
        Self {
            stage: stage.into(),
            received: None,
            total: None,
        }
    }
}

pub(crate) type State = Arc<Mutex<Status>>;

#[derive(Default)]
pub(crate) struct Tunnel {
    active: Option<Active>,
    error: Option<String>,
}

struct Active {
    state: State,
    closed: CancellationToken,
    worker: Option<JoinHandle<()>>,
}

impl Drop for Active {
    fn drop(&mut self) {
        self.closed.cancel();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Tunnel {
    pub(crate) fn status(&self, home: &Path, address: Option<SocketAddrV4>) -> Status {
        let mut status = self
            .active
            .as_ref()
            .map(|run| run.state.lock().unwrap().clone())
            .unwrap_or_default();
        status.error = status.error.or_else(|| self.error.clone());
        status.named_service = address.map(|address| format!("http://{address}"));
        match Config::load(home) {
            Ok(config) => {
                status.mode = config.enabled;
                status.hostname = config.named.map(|named| named.hostname);
            }
            Err(_) => status.error = Some("公网隧道配置无法读取".into()),
        }
        status
    }

    pub(crate) fn stop(&mut self) {
        self.active = None;
        self.error = None;
    }

    pub(crate) fn failed(&mut self, error: anyhow::Error) {
        self.error = Some(format!("{error:#}"));
    }

    pub(crate) fn start(
        home: PathBuf,
        config: Config,
        mode: Mode,
        state: State,
        address: SocketAddrV4,
        closed: CancellationToken,
        publish: impl Fn(Option<String>) + Send + 'static,
    ) -> Self {
        let worker_state = state.clone();
        let worker_closed = closed.clone();
        let worker = thread::spawn(move || {
            let result = run(
                &home,
                config,
                mode,
                &worker_state,
                &worker_closed,
                address,
                &publish,
            );
            worker_closed.cancel();
            {
                let mut status = worker_state.lock().unwrap();
                status.url = None;
                status.progress = None;
                status.error = result.err().map(|error| format!("{error:#}"));
            }
            publish(None);
        });
        Self {
            active: Some(Active {
                state,
                closed,
                worker: Some(worker),
            }),
            error: None,
        }
    }
}

struct Process {
    child: Child,
    lines: mpsc::Receiver<String>,
    #[cfg(windows)]
    _job: Option<std::os::windows::io::OwnedHandle>,
}

impl Process {
    fn spawn(command: &mut Command) -> Result<Self> {
        runtime::quiet(command);
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            let parent = std::process::id();
            unsafe {
                command.pre_exec(move || {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::getppid() as u32 != parent {
                        libc::_exit(1);
                    }
                    Ok(())
                });
            }
        }
        let mut child = command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        #[cfg(windows)]
        let job = match crate::process::job_for_child(&child) {
            Ok(job) => Some(job),
            Err(_) if child.try_wait()?.is_some() => None,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let (send, lines) = mpsc::channel();
        read_lines(child.stdout.take().unwrap(), send.clone());
        read_lines(child.stderr.take().unwrap(), send);
        Ok(Self {
            child,
            lines,
            #[cfg(windows)]
            _job: job,
        })
    }

    fn monitor(
        &mut self,
        closed: &CancellationToken,
        mut poll: impl FnMut(Option<&str>) -> Result<()>,
    ) -> Result<ExitStatus> {
        loop {
            ensure!(!closed.is_cancelled(), "公网隧道已停止");
            match self.lines.recv_timeout(Duration::from_millis(100)) {
                Ok(line) => poll(Some(&line))?,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    thread::sleep(Duration::from_millis(100));
                    poll(None)?;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => poll(None)?,
            }
            if let Some(status) = self.child.try_wait()? {
                // All output from the exited child precedes EOF.
                while let Ok(line) = self.lines.recv_timeout(Duration::from_millis(100)) {
                    ensure!(!closed.is_cancelled(), "公网隧道已停止");
                    poll(Some(&line))?;
                }
                return Ok(status);
            }
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn read_lines(pipe: impl std::io::Read + Send + 'static, send: mpsc::Sender<String>) {
    thread::spawn(move || {
        for line in BufReader::new(pipe).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
}

fn available(binary: &std::ffi::OsStr, closed: &CancellationToken) -> bool {
    let mut version = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    Process::spawn(Command::new(binary).arg("--version").stdin(Stdio::null()))
        .and_then(|mut process| {
            process.monitor(closed, |line| {
                ensure!(Instant::now() < deadline, "cloudflared 版本检查超时");
                version |= line.is_some_and(|line| line.starts_with("cloudflared version "));
                Ok(())
            })
        })
        .is_ok_and(|status| status.success() && version)
}

fn resolve(home: &Path, state: &State, closed: &CancellationToken) -> Result<OsString> {
    if let Some(path) = std::env::var_os("CLOUDFLARED_PATH").filter(|path| !path.is_empty()) {
        ensure!(
            available(&path, closed),
            "CLOUDFLARED_PATH 指向的程序不可用"
        );
        return Ok(path);
    }
    let binary = OsString::from(BINARY);
    if available(&binary, closed) {
        return Ok(binary);
    }
    let directory = home.join("tunnel/bin");
    let installed = directory.join(BINARY);
    if installed.is_file() && available(installed.as_os_str(), closed) {
        return Ok(installed.into_os_string());
    }
    ensure!(!closed.is_cancelled(), "公网隧道已停止");
    let node = runtime::Runtime::load(home)
        .ok()
        .map(|runtime| runtime.node)
        .filter(|node| node.is_absolute() && node.is_file())
        .unwrap_or_else(|| "node".into());
    fs::create_dir_all(&directory)?;
    let staging = tempfile::tempdir_in(&directory)?;
    let mut download = Process::spawn(
        Command::new(node)
            .args(["--input-type=module", "-"])
            .arg(staging.path())
            .arg(&directory)
            .env_remove("NODE_OPTIONS")
            .env("NODE_USE_ENV_PROXY", "1")
            .stdin(Stdio::piped()),
    )
    .context("无法启动 Node 下载 cloudflared；也可安装 cloudflared 或设置 CLOUDFLARED_PATH")?;
    download
        .child
        .stdin
        .take()
        .unwrap()
        .write_all(include_bytes!("tunnel/download.mjs"))?;
    let mut error = None;
    let result = download.monitor(closed, |line| {
        if let Some(line) = line {
            if let Ok(progress) = serde_json::from_str::<Progress>(line) {
                state.lock().unwrap().progress = Some(progress);
            } else {
                error = Some(line.chars().take(1500).collect::<String>());
            }
        }
        Ok(())
    })?;
    let downloaded = staging.path().join(BINARY);
    ensure!(
        result.success() && downloaded.is_file(),
        "{}",
        error.as_deref().unwrap_or("cloudflared 下载失败")
    );
    state.lock().unwrap().progress = Some(Progress::stage("verify"));
    ensure!(
        available(downloaded.as_os_str(), closed),
        "cloudflared --version 自检失败"
    );
    ensure!(!closed.is_cancelled(), "公网隧道已停止");
    fs::rename(downloaded, &installed)?;
    Ok(installed.into_os_string())
}

fn quick_url(line: &str) -> Option<String> {
    line.split_whitespace()
        .filter_map(|part| Url::parse(part).ok())
        .find_map(|url| {
            (url.scheme() == "https"
                && url.domain().is_some_and(|domain| {
                    domain
                        .strip_suffix(".trycloudflare.com")
                        .is_some_and(|name| !name.is_empty() && !name.contains('.'))
                })
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none())
            .then(|| url.origin().ascii_serialization())
        })
}

// Status is also visible to paired devices. Return only known causes and HTTP codes.
fn startup_error(mode: Mode, line: &str) -> Option<String> {
    if mode == Mode::Quick {
        if let Some(details) = line
            .trim()
            .strip_prefix("quick tunnel provisioning failed with status ")
        {
            let code = details.split([':', ' ']).next()?.parse::<u16>().ok()?;
            return match code {
                429 => Some("Cloudflare 临时隧道地址申请被限流（HTTP 429），请稍后重试".into()),
                400..=599 => Some(format!("Cloudflare 临时隧道地址申请失败（HTTP {code}）")),
                _ => None,
            };
        }
    }
    let reason = if line.contains("no such host") {
        "DNS 域名解析失败"
    } else if line.contains("i/o timeout") || line.contains("context deadline exceeded") {
        "连接 Cloudflare 超时"
    } else if line.contains("x509:") {
        "TLS 证书验证失败"
    } else if mode == Mode::Named && line.contains("Provided Tunnel token is not valid") {
        "具名隧道的 Tunnel Token 无效"
    } else {
        return None;
    };
    Some(reason.into())
}

fn run(
    home: &Path,
    config: Config,
    mode: Mode,
    state: &State,
    closed: &CancellationToken,
    address: SocketAddrV4,
    publish: impl Fn(Option<String>),
) -> Result<()> {
    let binary = resolve(home, state, closed)?;
    ensure!(!closed.is_cancelled(), "公网隧道已停止");
    state.lock().unwrap().progress = Some(Progress::stage("connect"));
    let readiness = tempfile::tempdir()?;
    let pidfile = readiness.path().join("cloudflared.pid");
    let mut command = Command::new(binary);
    command
        .args(["tunnel", "--no-autoupdate", "--pidfile"])
        .arg(&pidfile)
        .stdin(Stdio::null())
        .env_remove("TUNNEL_TOKEN")
        .env_remove("TUNNEL_TOKEN_FILE");
    let mut url = match mode {
        Mode::Quick => {
            command.args(["--url", &format!("http://{address}")]);
            None
        }
        Mode::Named => {
            let named = config.named.context("请先配置具名隧道")?;
            command.arg("run").env("TUNNEL_TOKEN", named.token);
            Some(format!("https://{}", named.hostname))
        }
    };
    let mut published = false;
    let mut reason = None;
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut process = Process::spawn(&mut command).context("无法启动 cloudflared")?;
    let result = process.monitor(closed, |line| {
        if published {
            return Ok(());
        }
        if let Some(error) = line.and_then(|line| startup_error(mode, line)) {
            reason = Some(error);
        }
        ensure!(
            Instant::now() < deadline,
            "cloudflared 未能连接 Cloudflare，请检查网络和隧道配置"
        );
        if mode == Mode::Quick && url.is_none() {
            url = line.and_then(quick_url);
        }
        if let Some(url) = url.take_if(|_| pidfile.is_file()) {
            {
                let mut status = state.lock().unwrap();
                status.url = Some(url.clone());
                status.progress = None;
            }
            publish(Some(url));
            published = true;
        }
        Ok(())
    })?;
    let reason = if published {
        "公网隧道连接已中断"
    } else {
        reason.as_deref().unwrap_or("请检查网络和隧道配置")
    };
    anyhow::bail!("cloudflared 已退出（{result}），{reason}")
}

pub(crate) fn starting() -> State {
    Arc::new(Mutex::new(Status {
        progress: Some(Progress::stage("check")),
        ..Status::default()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_errors_only_publish_known_details() {
        let unavailable = "quick tunnel provisioning failed with status 503: token=secret";
        assert_eq!(
            startup_error(Mode::Quick, unavailable).as_deref(),
            Some("Cloudflare 临时隧道地址申请失败（HTTP 503）")
        );
        assert!(startup_error(Mode::Named, unavailable).is_none());
        assert_eq!(
            startup_error(Mode::Named, "Provided Tunnel token is not valid: secret").as_deref(),
            Some("具名隧道的 Tunnel Token 无效")
        );
        assert_eq!(
            startup_error(
                Mode::Quick,
                "Post https://example.org/?auth=secret: i/o timeout"
            )
            .as_deref(),
            Some("连接 Cloudflare 超时")
        );
        assert!(startup_error(Mode::Quick, "unknown error: token=secret status 429").is_none());
    }

    #[test]
    fn only_accepts_expected_tunnel_addresses() {
        assert_eq!(
            hostname(" public.Example.org "),
            Some("public.example.org".into())
        );
        assert!(hostname("https://public.example.org").is_none());
        assert!(hostname("127.0.0.1").is_none());
        assert!(hostname("public.example.org/path").is_none());
        assert!(hostname("public..example.org").is_none());
        assert_eq!(
            quick_url("| https://abc.trycloudflare.com |"),
            Some("https://abc.trycloudflare.com".into())
        );
        assert!(quick_url("https://abc.trycloudflare.com.invalid").is_none());
        assert!(quick_url("https://abc.trycloudflare.com/?secret=1").is_none());
    }
}
