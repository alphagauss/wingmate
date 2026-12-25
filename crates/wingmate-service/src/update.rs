//! State shared by the gateway and the independent release updater.
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const LAUNCHER_ENV: &str = "WINGMATE_SERVICE_LAUNCHER";

fn is_zero(value: &u64) -> bool {
    *value == 0
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Offer {
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset: Option<String>,
    pub size: Option<u64>,
    pub notes_url: String,
    pub unavailable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cached: bool,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub downloaded: u64,
}

impl Offer {
    pub fn same_release(&self, other: &Self) -> bool {
        self.tag == other.tag
            && self.asset == other.asset
            && self.size == other.size
            && self.notes_url == other.notes_url
            && self.unavailable == other.unavailable
            && self.sha256 == other.sha256
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum State {
    #[default]
    Idle,
    Checking,
    Current {
        #[serde(default)]
        latest_tag: Option<String>,
    },
    Available {
        offer: Offer,
    },
    Downloading {
        tag: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        asset: Option<String>,
        completed: u64,
        total: u64,
        bytes_per_second: u64,
    },
    Verifying {
        tag: String,
    },
    Installing {
        tag: String,
    },
    Restarting {
        tag: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        extract_percent: Option<u8>,
    },
    Updated {
        tag: String,
    },
    Failed {
        message: String,
    },
}

impl State {
    fn busy(&self) -> bool {
        matches!(
            self,
            Self::Checking
                | Self::Downloading { .. }
                | Self::Verifying { .. }
                | Self::Installing { .. }
                | Self::Restarting { .. }
        )
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Action {
    Check,
    Install { tag: String },
    Cancel,
}

#[derive(Serialize, Deserialize)]
pub struct Request {
    pub action: Action,
    pub service: String,
    pub business: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Serialize)]
pub struct View {
    pub version: &'static str,
    pub enabled: bool,
    #[serde(flatten)]
    state: State,
}

pub fn directory(home: &Path) -> PathBuf {
    home.join("updates")
}

pub fn cancel_flag(home: &Path) -> PathBuf {
    directory(home).join("cancel")
}

fn launcher() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os(LAUNCHER_ENV)?);
    (path.is_absolute() && path.symlink_metadata().is_ok_and(|info| info.is_file())).then_some(path)
}

pub fn view(home: &Path) -> Result<View> {
    Ok(View {
        version: VERSION,
        enabled: launcher().is_some(),
        state: read(home)?,
    })
}

pub fn read(home: &Path) -> Result<State> {
    let path = directory(home).join("host.json");
    let load = || -> Result<State> {
        match fs::read(&path) {
            Ok(data) => Ok(serde_json::from_slice(&data)?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(State::Idle),
            Err(error) => Err(error.into()),
        }
    };
    let state = load()?;
    if state.busy() && !active(home)? {
        let current = load()?;
        return if current.busy() && !active(home)? {
            Ok(State::Failed {
                message: "上次更新已中断，请检查主机状态后重试。".into(),
            })
        } else {
            Ok(current)
        };
    }
    Ok(state)
}

pub fn switching(home: &Path) -> bool {
    matches!(
        read(home),
        Ok(State::Installing { .. } | State::Restarting { .. })
    )
}

pub fn publish(home: &Path, state: &State) -> Result<()> {
    crate::host::publish(&directory(home).join("host.json"), state)
}

pub fn lock(home: &Path, name: &str) -> Result<File> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory(home).join(name))?;
    fs2::FileExt::try_lock_exclusive(&file).context("主机更新正在进行")?;
    Ok(file)
}

fn lock_active(home: &Path, name: &str) -> Result<bool> {
    let file = match OpenOptions::new()
        .read(true)
        .write(true)
        .open(directory(home).join(name))
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(false),
        Err(error)
            if error.kind() == io::ErrorKind::WouldBlock
                || error.raw_os_error() == fs2::lock_contended_error().raw_os_error() =>
        {
            Ok(true)
        }
        Err(error) => Err(error.into()),
    }
}

fn active(home: &Path) -> Result<bool> {
    for name in ["download.lock", "apply.lock"] {
        if lock_active(home, name)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn cancel(home: &Path) -> Result<()> {
    let root = directory(home);
    ensure!(
        root.exists() && root.symlink_metadata()?.is_dir(),
        "当前没有可暂停的更新任务"
    );
    let _submit = lock(home, "submit.lock")?;
    ensure!(
        matches!(read(home)?, State::Checking | State::Downloading { .. })
            && lock_active(home, "download.lock")?
            && !lock_active(home, "apply.lock")?,
        "当前阶段无法暂停更新"
    );
    fs::write(cancel_flag(home), b"")?;
    Ok(())
}

pub(super) fn submit(home: &Path, request: Request) -> Result<()> {
    let launcher = launcher().context("请用 Wingmate 发行入口启动管理服务后重试")?;
    let root = directory(home);
    fs::create_dir_all(&root)?;
    ensure!(root.symlink_metadata()?.is_dir(), "更新目录无效");
    let _submit = lock(home, "submit.lock")?;
    ensure!(!active(home)?, "主机更新正在进行");
    if let Action::Install { tag } = &request.action {
        ensure!(
            matches!(read(home)?, State::Available { offer } if offer.tag == *tag && offer.unavailable.is_none()),
            "可安装的版本已变化，请重新检查更新"
        );
    }
    let mut command = Command::new(launcher);
    command
        .arg("internal-host-update")
        .env("WINGMATE_HOME", home);
    configure_worker(&mut command);
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("host-update.log"))?;
    spawn_worker(&mut command, &request, log)?;
    Ok(())
}

pub fn configure_worker(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
}

pub fn spawn_worker(command: &mut Command, request: &impl Serialize, log: File) -> Result<()> {
    let data = serde_json::to_vec(request)?;
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(log)
        .spawn()?;
    let written = child.stdin.take().unwrap().write_all(&data);
    let mut reply = String::new();
    let read = BufReader::new(child.stdout.take().unwrap()).read_line(&mut reply);
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    written?;
    read?;
    ensure!(
        reply.trim() == "ready",
        "无法启动主机更新，请检查 host-update.log"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_current_state_written_before_release_tag_was_recorded() -> Result<()> {
        let state = serde_json::from_str::<State>(r#"{"phase":"current"}"#)?;
        assert!(matches!(state, State::Current { latest_tag: None }));
        Ok(())
    }

    #[test]
    fn restart_status_remains_visible_until_the_apply_worker_exits() -> Result<()> {
        let home = tempfile::tempdir()?;
        fs::create_dir(directory(home.path()))?;
        let download = lock(home.path(), "download.lock")?;
        let apply = lock(home.path(), "apply.lock")?;
        publish(
            home.path(),
            &State::Restarting {
                tag: "v1.0.0".into(),
                extract_percent: Some(42),
            },
        )?;
        assert!(matches!(
            read(home.path())?,
            State::Restarting {
                extract_percent: Some(42),
                ..
            }
        ));
        let legacy = serde_json::from_str::<State>(r#"{"phase":"restarting","tag":"v1.0.0"}"#)?;
        assert!(matches!(
            legacy,
            State::Restarting {
                extract_percent: None,
                ..
            }
        ));
        drop(download);
        assert!(switching(home.path()));
        drop(apply);
        assert!(matches!(read(home.path())?, State::Failed { .. }));
        Ok(())
    }

    #[test]
    fn cancel_writes_flag_only_during_cancellable_phases() -> Result<()> {
        let home = tempfile::tempdir()?;
        fs::create_dir(directory(home.path()))?;
        assert!(cancel(home.path()).is_err());

        let download = lock(home.path(), "download.lock")?;
        publish(
            home.path(),
            &State::Downloading {
                tag: "v1.0.0".into(),
                asset: Some("wingmate-windows-x64.exe".into()),
                completed: 10,
                total: 100,
                bytes_per_second: 5,
            },
        )?;
        cancel(home.path())?;
        assert!(cancel_flag(home.path()).exists());
        fs::remove_file(cancel_flag(home.path()))?;

        publish(
            home.path(),
            &State::Installing {
                tag: "v1.0.0".into(),
            },
        )?;
        assert!(cancel(home.path()).is_err());
        assert!(!cancel_flag(home.path()).exists());

        publish(home.path(), &State::Checking)?;
        let apply = lock(home.path(), "apply.lock")?;
        assert!(cancel(home.path()).is_err());
        drop(apply);
        cancel(home.path())?;
        assert!(cancel_flag(home.path()).exists());
        drop(download);
        Ok(())
    }

    #[test]
    fn offer_same_release_ignores_local_cache_state() {
        let base = Offer {
            tag: "v1.0.0".into(),
            asset: Some("wingmate-windows-x64.exe".into()),
            size: Some(1024),
            notes_url: "https://example.com".into(),
            unavailable: None,
            sha256: Some("a".repeat(64)),
            cached: false,
            downloaded: 0,
        };
        let mut cached = base.clone();
        cached.cached = true;
        cached.downloaded = 512;
        assert!(base.same_release(&cached));
        let mut changed = base.clone();
        changed.tag = "v1.0.1".into();
        assert!(!base.same_release(&changed));
    }
}
