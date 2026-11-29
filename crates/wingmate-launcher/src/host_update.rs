use crate::{
    release_assets as release, runtime,
    service::{self, RestartTarget},
};
use anyhow::{ensure, Context, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use tempfile::{NamedTempFile, TempPath};
use wingmate_service::{
    runtime::Runtime,
    update::{self, Action, Offer, Request, State},
};

const HEADLESS_LINUX: &str = "wingmate-linux-x64-headless";

fn asset_name() -> Option<&'static str> {
    if cfg!(all(
        target_os = "linux",
        target_arch = "x86_64",
        not(feature = "desktop")
    )) {
        Some(HEADLESS_LINUX)
    } else {
        release::ASSET
    }
}

fn input<T: DeserializeOwned>() -> Result<T> {
    Ok(serde_json::from_reader(
        io::stdin().lock().take(release::MANIFEST_LIMIT * 3),
    )?)
}

fn ready() -> Result<()> {
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "ready")?;
    stdout.flush()?;
    Ok(())
}

fn record_failure(home: &Path, result: Result<()>) -> Result<()> {
    if let Err(error) = &result {
        let _ = update::publish(
            home,
            &State::Failed {
                message: format!("{error:#}"),
            },
        );
    }
    result
}

pub fn run_host_update(home: &Path) -> Result<()> {
    ensure!(cfg!(feature = "bundled-runtime"), "开发版不能更新发行入口");
    let request: Request = input()?;
    let _worker = update::lock(home, "download.lock")?;
    let selected = match request.action {
        Action::Check => None,
        Action::Install { ref tag } => match update::read(home)? {
            State::Available { offer } if &offer.tag == tag && offer.unavailable.is_none() => {
                Some(offer)
            }
            _ => anyhow::bail!("可安装的版本已变化，请重新检查更新"),
        },
    };
    let initial = match &selected {
        Some(offer) => State::Downloading {
            tag: offer.tag.clone(),
            completed: 0,
            total: offer.size.unwrap_or_default(),
            bytes_per_second: 0,
        },
        None => State::Checking,
    };
    update::publish(home, &initial)?;
    ready()?;
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(run(home, request, selected));
    record_failure(home, result)
}

async fn inspect() -> Result<Option<(Offer, Option<(release::Asset, String)>)>> {
    let latest = release::latest().await.context("无法从 GitHub 检查更新")?;
    let tag = latest.tag_name;
    if !release::tag_version(&tag)?
        .cmp_precedence(&release::VERSION.parse()?)
        .is_gt()
    {
        return Ok(None);
    }
    let asset = asset_name().and_then(|name| latest.assets.iter().find(|asset| asset.name == name));
    let package = async {
        let asset = asset
            .context("此版本没有适用于当前主机的发行包")?
            .verified_metadata()?;
        ensure!(
            cfg!(any(windows, target_os = "linux")),
            "此平台请从发行页下载安装包"
        );
        ensure!(release::has_public_key(), "此构建未配置主机更新签名公钥");
        let metadata = latest
            .assets
            .iter()
            .find(|asset| asset.name == release::MANIFEST_NAME)
            .context("此 Release 没有签名更新清单")?
            .verified_metadata()?;
        ensure!(metadata.size <= release::MANIFEST_LIMIT, "更新清单过大");
        let mut bytes = Vec::with_capacity(metadata.size as usize);
        release::download(&tag, &metadata, &mut bytes, |_| {})
            .await
            .context("无法获取签名更新清单")?;
        let envelope = String::from_utf8(bytes)?;
        ensure!(
            release::verify_manifest(&envelope, &tag, &asset.name)? == asset,
            "签名清单与 Release 资产不一致"
        );
        Ok::<_, anyhow::Error>((asset, envelope))
    }
    .await;
    let offer = Offer {
        notes_url: release::notes_url(&tag),
        tag,
        size: asset.map(|asset| asset.size),
        unavailable: package.as_ref().err().map(|error| error.to_string()),
        sha256: package.as_ref().ok().map(|(asset, _)| asset.sha256.clone()),
    };
    Ok(Some((offer, package.ok())))
}

async fn run(home: &Path, request: Request, selected: Option<Offer>) -> Result<()> {
    let latest = inspect().await?;
    let Some(selected) = selected else {
        let state = latest.map_or(State::Current, |(offer, _)| State::Available { offer });
        return update::publish(home, &state);
    };
    let (offer, package) = latest.context("发行版本已变化，请重新检查更新")?;
    ensure!(offer == selected, "发行版本或安装包已变化，请重新检查更新");
    let (asset, envelope) = package.context("无法验证更新安装包")?;
    let launcher = std::env::current_exe()?;
    let directory = launcher.parent().context("找不到发行入口目录")?;
    drop(NamedTempFile::new_in(directory).context("发行目录不可写，请通过主机手动更新")?);
    let root = update::directory(home);
    let candidate = root.join(&asset.name);
    let temp = NamedTempFile::new_in(&root)?;
    let mut file = tokio::fs::File::from_std(temp.reopen()?);
    let mut last = Instant::now();
    let mut previous = 0;
    release::download(&offer.tag, &asset, &mut file, |completed| {
        let elapsed = last.elapsed();
        if completed == asset.size {
            let _ = update::publish(
                home,
                &State::Verifying {
                    tag: offer.tag.clone(),
                },
            );
        } else if elapsed >= Duration::from_millis(250) {
            let _ = update::publish(
                home,
                &State::Downloading {
                    tag: offer.tag.clone(),
                    completed,
                    total: asset.size,
                    bytes_per_second: ((completed - previous) as f64 / elapsed.as_secs_f64())
                        as u64,
                },
            );
            previous = completed;
            last = Instant::now();
        }
    })
    .await
    .context("更新包下载失败")?;
    file.sync_all().await?;
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o700))?;
    }
    temp.persist(&candidate).map_err(|error| error.error)?;
    let mut command = Command::new(&candidate);
    command
        .arg("internal-apply-host-update")
        .env("WINGMATE_HOME", home);
    update::configure_worker(&mut command);
    update::spawn_worker(
        &mut command,
        &Plan {
            launcher,
            previous: release::VERSION.to_owned(),
            tag: offer.tag,
            envelope,
            parent: std::process::id(),
            expected: RestartTarget {
                service: request.service,
                business: request.business,
            },
        },
        log(home)?,
    )?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct Plan {
    launcher: PathBuf,
    previous: String,
    tag: String,
    envelope: String,
    #[cfg_attr(not(windows), allow(dead_code))]
    parent: u32,
    expected: RestartTarget,
}

pub fn apply_host_update(home: &Path) -> Result<()> {
    let plan: Plan = input()?;
    let _worker = update::lock(home, "apply.lock")?;
    let result = (|| {
        #[cfg(windows)]
        let parent = crate::process_wait::open(plan.parent)?;
        ready()?;
        #[cfg(windows)]
        if let Some(parent) = parent {
            crate::process_wait::wait(
                &parent,
                Instant::now() + Duration::from_secs(15),
                "等待下载进程退出超时",
            )?;
        }
        install(home, &plan)
    })();
    record_failure(home, result)
}

fn install(home: &Path, plan: &Plan) -> Result<()> {
    let name = asset_name()
        .filter(|_| cfg!(any(windows, target_os = "linux")))
        .context("此平台需要手动安装更新")?;
    let version = release::tag_version(&plan.tag)?;
    ensure!(
        version.to_string() == release::VERSION
            && version.cmp_precedence(&plan.previous.parse()?).is_gt(),
        "更新版本已变化，请重新检查"
    );
    let asset = release::verify_manifest(&plan.envelope, &plan.tag, name)?;
    let launcher = &plan.launcher;
    let source = std::env::current_exe()?;
    ensure!(
        launcher.symlink_metadata()?.is_file()
            && source.canonicalize()? != launcher.canonicalize()?,
        "发行入口路径无效"
    );
    let directory = launcher.parent().context("找不到发行入口目录")?;
    let mut lock_name = std::ffi::OsString::from(".");
    lock_name.push(launcher.file_name().context("找不到发行入口文件名")?);
    lock_name.push(".update.lock");
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join(lock_name))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("发行入口正在更新")?;
    let output = runtime::quiet(&mut Command::new(launcher))
        .arg("--version")
        .output()?;
    ensure!(
        output.status.success()
            && String::from_utf8_lossy(&output.stdout).trim()
                == format!("wingmate {}", plan.previous),
        "发行入口版本已变化，请重新启动管理服务后重试"
    );
    let before = service::host_status(home)?.context("原管理服务已退出，请重新检查")?;
    ensure!(plan.expected.matches(&before), "后台实例已更换，请重新检查");
    let old_runtime = Runtime::load(home).ok();
    let candidate = copy_to_temporary(&source, directory)
        .context("无法在发行目录暂存更新，请检查目录权限和可用空间")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            &candidate,
            fs::Permissions::from_mode(launcher.metadata()?.permissions().mode() & 0o777),
        )?;
    }
    ensure!(
        candidate.metadata()?.len() == asset.size && file_hash(&candidate)? == asset.sha256,
        "待安装文件的大小或 SHA-256 校验失败"
    );
    let backup = copy_to_temporary(launcher, directory).context("无法备份旧版发行入口")?;
    update::publish(
        home,
        &State::Installing {
            tag: plan.tag.clone(),
        },
    )?;
    ensure!(
        file_hash(launcher)? == file_hash(&backup)?,
        "发行入口在更新期间已被替换"
    );
    candidate
        .persist(launcher)
        .map_err(|error| error.error)
        .context("无法替换发行入口")?;
    let result = (|| {
        update::publish(
            home,
            &State::Restarting {
                tag: plan.tag.clone(),
            },
        )?;
        call_launcher(
            home,
            launcher,
            "internal-activate-host-update",
            Some(&plan.expected),
            old_runtime.as_ref(),
        )
    })();
    if let Err(error) = result {
        if let Err(restore) = backup.persist(launcher) {
            let saved = restore.path.keep().context("无法保留旧版发行入口")?;
            anyhow::bail!(
                "新版启动失败，恢复原路径失败：{}。旧版发行入口保存在 {}",
                restore.error,
                saved.display()
            );
        }
        let old_state = service::host_status(home)
            .ok()
            .flatten()
            .is_some_and(|host| {
                host.revision == before.revision
                    && host.business.is_some() == before.business.is_some()
                    && Runtime::load(home)
                        .ok()
                        .as_ref()
                        .map(|runtime| &runtime.revision)
                        == old_runtime.as_ref().map(|runtime| &runtime.revision)
            });
        if !old_state {
            let restored = if before.business.is_some() {
                call_launcher(home, launcher, "restart", None, old_runtime.as_ref())
            } else {
                call_launcher(
                    home,
                    launcher,
                    "service-restart",
                    None,
                    old_runtime.as_ref(),
                )
                .and_then(|()| {
                    call_launcher(home, launcher, "service-start", None, old_runtime.as_ref())
                })
            };
            restored.context("新版启动失败，已恢复旧版发行入口，请在主机上检查后台状态")?;
        }
        return Err(error.context("新版启动失败，已恢复旧版"));
    }
    update::publish(
        home,
        &State::Updated {
            tag: plan.tag.clone(),
        },
    )
}

pub fn activate_host_update(home: &Path) -> Result<()> {
    service::activate_host_update(home, &input()?)
}

fn call_launcher(
    home: &Path,
    launcher: &Path,
    action: &str,
    expected: Option<&RestartTarget>,
    runtime: Option<&Runtime>,
) -> Result<()> {
    let data = expected.map(serde_json::to_vec).transpose()?;
    let log = log(home)?;
    let mut command = Command::new(launcher);
    update::configure_worker(&mut command);
    if let Some(runtime) = runtime {
        for (key, value) in [
            ("DSH_HOME", &runtime.dsh_home),
            ("DSH_AGENTS_HOME", &runtime.agents_home),
        ] {
            if let Some(value) = value {
                command.env(key, value);
            } else {
                command.env_remove(key);
            }
        }
    }
    let mut child = command
        .arg(action)
        .env("WINGMATE_HOME", home)
        .stdin(if data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::null())
        .stderr(log)
        .spawn()?;
    if let Some(data) = data {
        child.stdin.take().unwrap().write_all(&data)?;
    }
    ensure!(
        child.wait()?.success(),
        "主机组件切换未完成，请检查更新日志"
    );
    Ok(())
}

fn log(home: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .create(true)
        .append(true)
        .open(update::directory(home).join("host-update.log"))?)
}

fn copy_to_temporary(source: &Path, parent: &Path) -> Result<TempPath> {
    let temp = NamedTempFile::new_in(parent)?;
    fs::copy(source, temp.path())?;
    temp.as_file().sync_all()?;
    Ok(temp.into_temp_path())
}

fn file_hash(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}
