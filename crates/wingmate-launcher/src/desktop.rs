use crate::{components, service::bootstrap_lock};
#[cfg(target_os = "linux")]
use anyhow::Context;
use anyhow::Result;
#[cfg(target_os = "macos")]
use std::{io::IsTerminal, path::PathBuf};
use std::{
    io::{self, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
const DESKTOP_READY_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg(not(unix))]
const DESKTOP_READY_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(target_os = "macos")]
fn bundled_desktop_binary() -> Option<PathBuf> {
    let current = std::env::current_exe().ok()?;
    if !components::is_app_bundle_executable(&current) {
        return None;
    }
    let candidate = current.parent()?.join("wingmate-desktop");
    candidate.is_file().then_some(candidate)
}

enum ReopenTarget {
    #[cfg(target_os = "macos")]
    Bundled(PathBuf),
    Prepared(components::PreparedBinary),
}

pub fn open_desktop(home: &Path) -> Result<()> {
    let _bootstrap = bootstrap_lock(home)?;
    if components::desktop_reopen_requested(home)? {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    if let Some(binary) = bundled_desktop_binary() {
        if !io::stdin().is_terminal() {
            let mut command = desktop_command(home, &binary, None)?;
            // 就地替换进程映像前释放引导锁，保持同一 PID 与 .app 归属。
            drop(_bootstrap);
            use std::os::unix::process::CommandExt;
            return Err(command.exec().into());
        }
        return spawn_desktop(home, &binary, None);
    }
    let prepared = components::prepare(home, true)?;
    if !components::desktop_pids(home)?.is_empty() && prepared.replaces_file() {
        return spawn_desktop(home, &prepared.binary, Some("update"));
    }
    spawn_desktop(home, &prepared.publish()?, None)
}

pub fn reopen_desktop(home: &Path) -> Result<()> {
    let bootstrap = bootstrap_lock(home)?;
    anyhow::ensure!(!components::desktop_reopen_requested(home)?, "桌面正在重开");
    #[cfg(target_os = "macos")]
    let target = match bundled_desktop_binary() {
        Some(binary) => ReopenTarget::Bundled(binary),
        None => ReopenTarget::Prepared(components::prepare(home, true)?),
    };
    #[cfg(not(target_os = "macos"))]
    let target = ReopenTarget::Prepared(components::prepare(home, true)?);
    #[cfg(windows)]
    let processes = components::desktop_pids(home)?
        .into_iter()
        .map(crate::process_wait::open)
        .collect::<Result<Vec<_>>>()?;
    let reopen = components::desktop_reopen_lock(home)?;
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "ready")?;
    stdout.flush()?;
    drop(stdout);
    // 已在收尾的窗口仍可调用发行入口，避免持锁等待它们退出。
    drop(bootstrap);

    // 后台 RPC 最长可等待 180 秒，桌面会先等已有操作收尾。
    let deadline = Instant::now() + Duration::from_secs(210);
    #[cfg(windows)]
    for process in processes.iter().flatten() {
        crate::process_wait::wait(process, deadline, "等待桌面窗口退出超时")?;
    }
    #[cfg(not(windows))]
    while !components::desktop_pids(home)?.is_empty() {
        anyhow::ensure!(Instant::now() < deadline, "等待桌面窗口退出超时");
        thread::sleep(Duration::from_millis(50));
    }

    let _bootstrap = bootstrap_lock(home)?;
    let binary = match target {
        #[cfg(target_os = "macos")]
        ReopenTarget::Bundled(binary) => binary,
        ReopenTarget::Prepared(prepared) => prepared.publish()?,
    };
    drop(reopen);
    spawn_desktop(home, &binary, Some("reopen"))
}

fn desktop_command(home: &Path, binary: &Path, action: Option<&str>) -> Result<Command> {
    let mut command = Command::new(binary);
    command
        .env("WINGMATE_LAUNCHER", std::env::current_exe()?)
        .env("WINGMATE_HOME", home)
        .env("WINGMATE_SERVICE_REVISION", components::service_revision()?)
        .env(
            "WINGMATE_TARGET_RUNTIME_REVISION",
            crate::RUNTIME_REVISION.unwrap_or_default(),
        )
        .env_remove("WINGMATE_DESKTOP_ACTION");
    if let Some(action) = action {
        command.env("WINGMATE_DESKTOP_ACTION", action);
    }
    Ok(command)
}

fn spawn_desktop(home: &Path, binary: &Path, action: Option<&str>) -> Result<()> {
    let mut command = desktop_command(home, binary, action)?;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;

        command.stdin(Stdio::null());
        // 脱离拉起它的终端会话，避免关闭终端时 SIGHUP 连带结束桌面窗口。
        unsafe {
            command.pre_exec(|| {
                let _ = libc::setsid();
                Ok(())
            });
        }
    }
    #[cfg(target_os = "linux")]
    let log_path = {
        use std::{fs::OpenOptions, os::unix::fs::OpenOptionsExt};

        let path = home.join("desktop.log");
        let log = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&path)
            .with_context(|| format!("无法打开桌面日志 {}", path.display()))?;
        command.stdout(log.try_clone()?).stderr(log);
        path
    };
    #[cfg(not(target_os = "linux"))]
    if action == Some("reopen") {
        command.stdout(Stdio::null());
    }
    let mut child = command.spawn()?;
    let deadline = Instant::now() + DESKTOP_READY_TIMEOUT;
    let mut poll_ms = 5u64;
    let result = (|| -> Result<()> {
        while !components::desktop_ready(home, child.id())? {
            anyhow::ensure!(child.try_wait()?.is_none(), "桌面进程启动失败");
            anyhow::ensure!(Instant::now() < deadline, "桌面组件登记超时");
            thread::sleep(Duration::from_millis(poll_ms));
            poll_ms = (poll_ms + 5).min(20);
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    #[cfg(target_os = "linux")]
    let result = result.with_context(|| format!("请检查桌面日志 {}", log_path.display()));
    result
}
