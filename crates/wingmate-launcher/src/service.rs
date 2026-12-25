//! 管理客户端及发行引导；业务进程只由独立服务操作。
use crate::components;
pub use crate::toolchains::{ToolchainBusy, ToolchainProcess};
use anyhow::{Context, Result};
pub use engine::{operation_lock, Snapshot, StartupStage};
use std::{
    fs::{File, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
pub use wingmate_service::host::{
    desktop_device_id, desktop_device_proof, ShareCommand, ShareStatus, Status as HostStatus,
    TunnelMode, DEV_WEB_PORTS, WEB_PORTS,
};
use wingmate_service::{engine, host, runtime::Runtime};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum BootstrapProgress {
    Stage(StartupStage),
    Extract(u8),
}

#[derive(serde::Serialize, serde::Deserialize)]
pub enum BootstrapEvent {
    Stage(StartupStage),
    ExtractProgress(u8),
    Ready(Box<Snapshot>),
    ToolchainBusy(ToolchainBusy),
}

#[derive(Clone, Copy)]
pub enum ToolchainApproval<'a> {
    None,
    All,
    Listed(&'a [ToolchainProcess]),
}

impl ToolchainApproval<'_> {
    #[cfg(windows)]
    pub(crate) fn allows(self, process: &ToolchainProcess) -> bool {
        match self {
            Self::None => false,
            Self::All => true,
            Self::Listed(list) => list.contains(process),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RestartTarget {
    pub service: String,
    pub business: Option<String>,
}

impl RestartTarget {
    pub fn from_status(status: &HostStatus) -> Self {
        Self {
            service: status.instance.clone(),
            business: status.business.as_ref().map(|state| state.instance.clone()),
        }
    }

    pub fn matches(&self, status: &HostStatus) -> bool {
        self.service == status.instance
            && self.business.as_deref()
                == status
                    .business
                    .as_ref()
                    .map(|state| state.instance.as_str())
    }
}

pub(crate) fn bootstrap_lock(home: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(home.join("bootstrap.lock"))?;
    fs2::FileExt::lock_exclusive(&file)?;
    Ok(file)
}

pub fn status(home: &Path) -> Result<Option<Snapshot>> {
    Ok(connection_status(home)?.and_then(|host| host.business))
}

pub fn share(home: &Path, command: &ShareCommand) -> Result<ShareStatus> {
    let endpoint = host::endpoint(home)?.context("请先启动管理服务")?;
    host::share(&endpoint, command)
}

pub fn desktop_session(home: &Path, service: &str, instance: &str) -> Result<String> {
    let endpoint = host::endpoint(home)?.context("管理服务已退出")?;
    anyhow::ensure!(
        endpoint.instance == service,
        "管理服务实例已更换，请重新连接"
    );
    host::desktop_ticket(&endpoint, instance)
}

pub fn dsh_entry(home: &Path, state: &Snapshot) -> Result<std::path::PathBuf> {
    crate::runtime::installed_dsh_entry(home, state.runtime_revision.as_deref())
}

fn ensure_host(home: &Path) -> Result<host::Endpoint> {
    if let Some(endpoint) = host::endpoint(home)? {
        host::call(&endpoint, "status", None)?;
        return Ok(endpoint);
    }
    start_prepared_host(home, components::prepare(home, false)?)
}

fn start_prepared_host(
    home: &Path,
    prepared: components::PreparedBinary,
) -> Result<host::Endpoint> {
    let revision = prepared.revision.clone();
    let binary = prepared.publish()?;
    let log = File::create(home.join("host.log"))?;
    let mut command = Command::new(&binary);
    crate::runtime::quiet(&mut command);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    wingmate_service::runtime::isolate_standard_pipes()?;
    command.arg("--home").arg(home);
    command.env_remove(wingmate_service::update::LAUNCHER_ENV);
    if cfg!(feature = "bundled-runtime") {
        command.env(
            wingmate_service::update::LAUNCHER_ENV,
            std::env::current_exe()?,
        );
    }
    if crate::IS_DEV {
        command.arg("--dev");
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::from(log.try_clone()?))
        .stderr(Stdio::from(log))
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut poll_ms = 5u64;
    loop {
        anyhow::ensure!(
            child.try_wait()?.is_none(),
            "管理服务启动失败，请检查 host.log"
        );
        if let Ok(Some(endpoint)) = host::endpoint(home) {
            if host::call(&endpoint, "status", None).is_ok() {
                anyhow::ensure!(
                    endpoint.pid == child.id() && endpoint.revision == revision,
                    "启动期间管理服务实例已更换"
                );
                return Ok(endpoint);
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("管理服务启动超时，请检查 host.log");
        }
        std::thread::sleep(Duration::from_millis(poll_ms));
        poll_ms = (poll_ms + 5).min(25);
    }
}

fn prepare(
    home: &Path,
    tools: Option<crate::toolchains::Prepared>,
    approval: ToolchainApproval<'_>,
    report: impl Fn(BootstrapProgress),
    meter: Option<&mut crate::runtime::ExtractMeter<'_>>,
) -> Result<()> {
    let _operation = operation_lock(home)?;
    anyhow::ensure!(
        engine::status(home)?.is_none(),
        "业务后台已启动，请重新连接后再切换运行内容"
    );
    let tools = tools
        .map(|tools| tools.publish(home, approval))
        .transpose()?;
    let has_total = meter
        .as_deref()
        .is_some_and(crate::runtime::ExtractMeter::has_total);
    let directory = crate::runtime::prepare(
        home,
        || {
            if !has_total {
                report(BootstrapProgress::Stage(StartupStage::Extracting));
            }
        },
        meter,
    )?;
    let node = crate::toolchains::node(home)?;
    let runtime = Runtime {
        id: crate::runtime::ID.into(),
        revision: crate::runtime::REVISION.context("缺少运行组件清单")?.into(),
        directory,
        node,
        #[cfg(target_os = "macos")]
        search_path: None,
        dsh_home: if crate::IS_DEV {
            Some(home.parent().unwrap().join("dsh"))
        } else {
            std::env::var_os("DSH_HOME").map(Into::into)
        },
        agents_home: if crate::IS_DEV {
            Some(home.parent().unwrap().join("agents"))
        } else {
            std::env::var_os("DSH_AGENTS_HOME").map(Into::into)
        },
    };
    runtime.validate(home)?;
    host::publish(&home.join("runtime.json"), &runtime)?;
    // Once the runtime is published, a later start failure must leave its tools in place.
    if let Some(tools) = tools {
        tools.commit();
    }
    Ok(())
}

fn pending_extract_bytes(home: &Path) -> u64 {
    let toolchains = crate::toolchains::pending_bytes(home).unwrap_or(0);
    let runtime = crate::runtime::pending_bytes(home).unwrap_or(0);
    toolchains.saturating_add(runtime)
}

fn start_local(
    home: &Path,
    expected: Option<&RestartTarget>,
    restart: bool,
    approval: ToolchainApproval<'_>,
    extract_interval: Duration,
    report: impl Fn(BootstrapProgress),
    ready: impl FnOnce(&Snapshot),
    cleanup: bool,
) -> Result<Snapshot> {
    let _bootstrap = bootstrap_lock(home)?;
    report(BootstrapProgress::Stage(StartupStage::Checking));
    let desired = components::service_revision()?;
    let mut endpoint = if let Some(target) = expected {
        let current = host::endpoint(home)?.context("原管理服务已退出，请重新检查")?;
        anyhow::ensure!(
            current.instance == target.service,
            "管理服务实例已更换，请重新检查"
        );
        current
    } else {
        ensure_host(home)?
    };
    let report_extract = |percent| report(BootstrapProgress::Extract(percent));
    let mut meter = crate::runtime::ExtractMeter::new(
        pending_extract_bytes(home),
        extract_interval,
        &report_extract,
    );
    let has_total = meter.has_total();
    let notify_extract = || {
        if !has_total {
            report(BootstrapProgress::Stage(StartupStage::Extracting));
        }
    };
    if restart {
        let current = host::call(&endpoint, "status", None)?;
        anyhow::ensure!(
            expected.is_none_or(|target| target.matches(&current)),
            "后台实例已更换，请重新检查"
        );
        let tools = crate::toolchains::prepare(home, notify_extract, Some(&mut meter))?;
        let replacement = if endpoint.revision != desired {
            let binary = components::prepare(home, false)?;
            anyhow::ensure!(binary.revision == desired, "服务构建产物已变化，请重试");
            Some(binary)
        } else {
            None
        };
        if let Some(state) = current.business {
            meter.pause();
            report(BootstrapProgress::Stage(StartupStage::Stopping));
            host::call(&endpoint, "stop", Some(&state.instance))?;
        }
        prepare(home, tools, approval, &report, Some(&mut meter))?;
        if meter.started() {
            meter.finish();
        }
        if let Some(binary) = replacement {
            report(BootstrapProgress::Stage(StartupStage::Stopping));
            shutdown_endpoint(home, &endpoint).context("退出旧管理服务失败")?;
            report(BootstrapProgress::Stage(StartupStage::Starting));
            endpoint = start_prepared_host(home, binary).context("启动新版管理服务失败")?;
        }
    }
    let state = if let Some(state) = host::call(&endpoint, "status", None)?.business {
        report(BootstrapProgress::Stage(StartupStage::Connecting));
        let deadline = Instant::now() + Duration::from_secs(150);
        let mut state = state;
        let mut poll_ms = 10u64;
        while state.phase == "starting" {
            anyhow::ensure!(
                Instant::now() < deadline,
                "等待业务后台就绪超时，请检查 service.log"
            );
            std::thread::sleep(Duration::from_millis(poll_ms));
            poll_ms = (poll_ms + 5).min(25);
            state = host::call(&endpoint, "status", None)?
                .business
                .context("业务后台已退出")?;
        }
        anyhow::ensure!(state.phase == "running", "业务后台正在停止，请稍后重试");
        state
    } else {
        if !restart {
            let tools = crate::toolchains::prepare(home, notify_extract, Some(&mut meter))?;
            prepare(home, tools, approval, &report, Some(&mut meter))?;
            if meter.started() {
                meter.finish();
            }
        }
        report(BootstrapProgress::Stage(StartupStage::Starting));
        host::call(&endpoint, "start", None)
            .context("启动 DSH 失败，请检查 service.log")?
            .business
            .context("业务后台未就绪")?
    };
    anyhow::ensure!(
        !restart
            || (endpoint.revision == desired
                && state.runtime_revision.as_deref() == crate::RUNTIME_REVISION),
        "启动的后台与目标组件不一致，请重新连接"
    );
    ready(&state);
    if cleanup && endpoint.revision == desired {
        let cleanup = (|| -> Result<()> {
            let _operation = operation_lock(home)?;
            if let Some(current) = engine::status(home)?.filter(|current| {
                current.instance == state.instance
                    && current.phase == "running"
                    && current.runtime_revision.as_deref() == crate::RUNTIME_REVISION
            }) {
                crate::toolchains::cleanup(home)?;
                crate::runtime::cleanup_after_ready(home, &current);
            }
            Ok(())
        })();
        if let Err(error) = cleanup {
            log_cleanup_error(home, error);
        }
    }
    Ok(state)
}

fn start_client(
    home: &Path,
    expected: Option<&RestartTarget>,
    restart: bool,
    approval: ToolchainApproval<'_>,
    report: impl Fn(BootstrapProgress),
    ready: impl FnOnce(&Snapshot),
) -> Result<Snapshot> {
    if let Some(executable) = std::env::var_os("WINGMATE_LAUNCHER") {
        report(BootstrapProgress::Stage(if restart {
            StartupStage::Stopping
        } else {
            StartupStage::Checking
        }));
        let mut command = Command::new(executable);
        crate::runtime::quiet(&mut command);
        command.arg(if restart {
            "internal-restart"
        } else {
            "internal-start"
        });
        if let Some(target) = expected {
            command.arg(serde_json::to_string(target)?);
        } else if !matches!(approval, ToolchainApproval::None) {
            command.arg("null");
        }
        match approval {
            ToolchainApproval::None => {}
            ToolchainApproval::All => {
                command.arg("--force-toolchain");
            }
            ToolchainApproval::Listed(list) => {
                command.arg(serde_json::to_string(list)?);
            }
        }
        let mut child = command
            .env("WINGMATE_HOME", home)
            .env_remove("WINGMATE_LAUNCHER")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let mut ready = Some(ready);
        let mut state = None;
        let mut busy = None;
        for line in BufReader::new(child.stdout.take().unwrap()).lines() {
            match serde_json::from_str::<BootstrapEvent>(&line?)? {
                BootstrapEvent::Stage(stage) => report(BootstrapProgress::Stage(stage)),
                BootstrapEvent::ExtractProgress(percent) => {
                    report(BootstrapProgress::Extract(percent))
                }
                BootstrapEvent::Ready(value) => {
                    if let Some(ready) = ready.take() {
                        ready(&value);
                    }
                    state = Some(*value);
                }
                BootstrapEvent::ToolchainBusy(error) => busy = Some(error),
            }
        }
        let output = child.wait_with_output()?;
        if let Some(error) = busy {
            return Err(error.into());
        }
        anyhow::ensure!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        state.context("发行入口未返回业务状态")
    } else {
        start_local(
            home,
            expected,
            restart,
            approval,
            Duration::from_millis(100),
            report,
            ready,
            true,
        )
    }
}

// Keep the prior components available until the updater has confirmed the gateway.
pub(crate) fn activate_host_update(
    home: &Path,
    expected: &RestartTarget,
    on_extract: impl Fn(Option<u8>),
) -> Result<()> {
    if expected.business.is_some() {
        start_local(
            home,
            Some(expected),
            true,
            ToolchainApproval::None,
            Duration::from_millis(250),
            |progress| match progress {
                BootstrapProgress::Extract(percent) => on_extract(Some(percent)),
                BootstrapProgress::Stage(
                    StartupStage::Stopping | StartupStage::Starting | StartupStage::Connecting,
                ) => on_extract(None),
                BootstrapProgress::Stage(_) => {}
            },
            |_| {},
            false,
        )?;
    } else {
        let _bootstrap = bootstrap_lock(home)?;
        let endpoint = host::endpoint(home)?.context("原管理服务已退出，请重新检查")?;
        anyhow::ensure!(
            expected.matches(&host::call(&endpoint, "status", None)?),
            "后台实例已更换，请重新检查"
        );
        let report_extract = |percent| on_extract(Some(percent));
        let mut meter = crate::runtime::ExtractMeter::new(
            pending_extract_bytes(home),
            Duration::from_millis(250),
            &report_extract,
        );
        let tools = crate::toolchains::prepare(home, || {}, Some(&mut meter))?;
        let binary = components::prepare(home, false)?;
        prepare(
            home,
            tools,
            ToolchainApproval::None,
            |_| {},
            Some(&mut meter),
        )?;
        if meter.started() {
            meter.finish();
            on_extract(None);
        }
        if endpoint.revision != binary.revision {
            shutdown_endpoint(home, &endpoint)?;
            start_prepared_host(home, binary)?;
        }
    }
    anyhow::ensure!(
        host_status(home)?.is_some_and(|status| status.web_address.is_some()),
        "更新后的 Web 网关未就绪"
    );
    Ok(())
}

pub fn start(home: &Path) -> Result<Snapshot> {
    start_with_progress(home, |_| {}, |_| {})
}
pub fn start_with_progress(
    home: &Path,
    report: impl Fn(BootstrapProgress),
    ready: impl FnOnce(&Snapshot),
) -> Result<Snapshot> {
    start_client(home, None, false, ToolchainApproval::None, report, ready)
}
pub fn restart(home: &Path) -> Result<Snapshot> {
    restart_with_progress(home, None, |_| {}, |_| {})
}
pub fn restart_with_progress(
    home: &Path,
    target: Option<&RestartTarget>,
    report: impl Fn(BootstrapProgress),
    ready: impl FnOnce(&Snapshot),
) -> Result<Snapshot> {
    restart_with_toolchain_approval(home, target, ToolchainApproval::None, report, ready)
}

pub fn restart_with_toolchain_approval(
    home: &Path,
    target: Option<&RestartTarget>,
    approval: ToolchainApproval<'_>,
    report: impl Fn(BootstrapProgress),
    ready: impl FnOnce(&Snapshot),
) -> Result<Snapshot> {
    start_client(home, target, true, approval, report, ready)
}

pub fn request_desktop_reopen(home: &Path) -> Result<()> {
    let executable = std::env::var_os("WINGMATE_LAUNCHER").context("缺少 Wingmate 发行入口")?;
    let log = home.join("desktop-update.log");
    let mut command = Command::new(executable);
    crate::runtime::quiet(&mut command);
    let mut child = command
        .arg("internal-reopen-desktop")
        .env("WINGMATE_HOME", home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(File::create(&log)?))
        .spawn()?;
    let mut reply = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut reply)?;
    if reply.trim() != "ready" {
        child.wait()?;
        let detail = std::fs::read_to_string(&log).unwrap_or_default();
        anyhow::bail!("无法重开窗口。{}", detail.trim());
    }
    Ok(())
}

pub fn stop(home: &Path) -> Result<()> {
    stop_request(home, None)
}
pub fn stop_instance(home: &Path, instance: &str) -> Result<()> {
    stop_request(home, Some(instance))
}
pub fn restart_instance(home: &Path, instance: &str) -> Result<HostStatus> {
    let endpoint = host::endpoint(home)?.context("管理服务未运行，请先恢复连接")?;
    host::call(&endpoint, "restart", Some(instance))
}
fn stop_request(home: &Path, instance: Option<&str>) -> Result<()> {
    match host::endpoint(home)? {
        Some(endpoint) => {
            host::call(&endpoint, "stop", instance)?;
        }
        None => {
            anyhow::ensure!(
                instance.is_none() && engine::status(home)?.is_none(),
                "管理服务未运行，请先使用 wingmate start 恢复连接"
            );
        }
    }
    Ok(())
}

pub fn host_status(home: &Path) -> Result<Option<HostStatus>> {
    host::endpoint(home)?
        .map(|endpoint| host::call(&endpoint, "status", None))
        .transpose()
}

pub fn connection_status(home: &Path) -> Result<Option<HostStatus>> {
    let host = host_status(home)?;
    anyhow::ensure!(
        host.is_some() || engine::status(home)?.is_none(),
        "管理服务已退出，请使用 wingmate start 恢复连接"
    );
    Ok(host)
}
fn shutdown_endpoint(_home: &Path, endpoint: &host::Endpoint) -> Result<()> {
    #[cfg(windows)]
    let process = crate::process_wait::open(endpoint.pid)?.context("管理服务已退出")?;
    host::call(endpoint, "shutdown", None)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    #[cfg(windows)]
    {
        crate::process_wait::wait(&process, deadline, "管理服务尚未退出")
    }
    #[cfg(not(windows))]
    {
        while host::try_lock(_home)?.is_none() {
            anyhow::ensure!(Instant::now() < deadline, "管理服务尚未退出");
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(())
    }
}
pub fn shutdown(home: &Path) -> Result<()> {
    let _bootstrap = bootstrap_lock(home)?;
    if let Some(endpoint) = host::endpoint(home)? {
        shutdown_endpoint(home, &endpoint)?;
    }
    Ok(())
}
pub fn restart_host(home: &Path) -> Result<()> {
    let _bootstrap = bootstrap_lock(home)?;
    let binary = components::prepare(home, false)?;
    if let Some(endpoint) = host::endpoint(home)? {
        shutdown_endpoint(home, &endpoint)?;
    }
    start_prepared_host(home, binary)?;
    Ok(())
}

fn log_cleanup_error(home: &Path, error: anyhow::Error) {
    let message = format!("组件清理失败，下次启动重试: {error:#}");
    eprintln!("{message}");
    if let Ok(mut log) = OpenOptions::new()
        .append(true)
        .open(home.join("service.log"))
    {
        let _ = writeln!(log, "{message}");
    }
}

pub fn start_host(home: &Path) -> Result<()> {
    let _bootstrap = bootstrap_lock(home)?;
    let endpoint = ensure_host(home)?;
    if host::call(&endpoint, "status", None)?.business.is_none() {
        let tools = crate::toolchains::prepare(home, || {}, None)?;
        prepare(home, tools, ToolchainApproval::None, |_| {}, None)?;
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn bootstrap_event_round_trips_extract_progress() -> Result<()> {
    let encoded = serde_json::to_string(&BootstrapEvent::ExtractProgress(42))?;
    assert!(matches!(
        serde_json::from_str::<BootstrapEvent>(&encoded)?,
        BootstrapEvent::ExtractProgress(42)
    ));
    Ok(())
}
