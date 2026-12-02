//! 官方 Linux 发行包的选择、版本探测、校验、本机缓存和远端更新。
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    fs::{self, OpenOptions},
    future::Future,
    io::SeekFrom,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::AppHandle;
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt},
};
use wingmate_launcher::release_assets::{self, Asset, Release};

pub(super) fn platform_asset(platform: &str) -> Result<&'static str> {
    match platform.trim() {
        "Linux x86_64" => Ok("wingmate-linux-x64"),
        "Linux aarch64" => Ok("wingmate-linux-arm64"),
        other => bail!("当前自动安装和更新支持 Linux x64 和 Linux ARM64（目标为 {other}）"),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Operation {
    Connect,
    Install,
    Update,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Stage {
    Check,
    Login,
    Prepare,
    Download,
    Transfer,
    Verify,
    Connect,
    Ready,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum RuntimeState {
    Stopped,
    ServiceRunning,
    BusinessRunning,
    Unknown,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ProbeInfo {
    pub(super) platform: String,
    pub(super) user: String,
    pub(super) executable_found: bool,
    pub(super) current_version: Option<String>,
    pub(super) version_unrecognized: bool,
    pub(super) runtime_state: RuntimeState,
}

#[derive(Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub(super) enum UpdateCheck {
    #[serde(rename_all = "camelCase")]
    Missing {
        offer: Offer,
        path: String,
        cached: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        user: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    UpdateAvailable {
        current_version: Option<String>,
        version_unrecognized: bool,
        offer: Offer,
        path: String,
        cached: bool,
        runtime_state: RuntimeState,
        clears_custom_path: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        user: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    UpToDate {
        current_version: String,
        latest_tag: String,
        runtime_state: RuntimeState,
        #[serde(skip_serializing_if = "Option::is_none")]
        user: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    NewerThanLatest {
        current_version: String,
        latest_tag: String,
        runtime_state: RuntimeState,
        #[serde(skip_serializing_if = "Option::is_none")]
        user: Option<String>,
    },
}

pub(super) struct Progress {
    app: AppHandle,
    desktop: Arc<super::Desktop>,
    job_id: u64,
}

impl Progress {
    pub(super) fn new(app: AppHandle, desktop: Arc<super::Desktop>, job_id: u64) -> Self {
        Self {
            app,
            desktop,
            job_id,
        }
    }

    pub(super) fn stage(&self, stage: Stage) {
        self.publish(stage, 0, None, None);
    }

    fn publish(
        &self,
        stage: Stage,
        completed: u64,
        total: Option<u64>,
        bytes_per_second: Option<u64>,
    ) {
        super::remote::update_transport_progress(
            &self.app,
            &self.desktop,
            self.job_id,
            stage,
            completed,
            total,
            bytes_per_second,
        );
    }

    fn meter(&self, stage: Stage, total: u64) -> impl FnMut(u64) + '_ {
        let mut last = Instant::now();
        let mut last_bytes = 0u64;
        let mut smoothed_speed: Option<f64> = None;
        self.publish(stage, 0, Some(total), None);
        move |completed| {
            let now = Instant::now();
            let elapsed = now.duration_since(last);
            if completed == total || elapsed >= Duration::from_millis(200) {
                let secs = elapsed.as_secs_f64();
                let speed = if secs >= 0.05 && completed >= last_bytes {
                    let instant = (completed - last_bytes) as f64 / secs;
                    let next = match smoothed_speed {
                        Some(prev) => prev * 0.65 + instant * 0.35,
                        None => instant,
                    };
                    smoothed_speed = Some(next);
                    Some(next.round() as u64)
                } else {
                    smoothed_speed.map(|value| value.round() as u64)
                };
                self.publish(stage, completed, Some(total), speed);
                last = now;
                last_bytes = completed;
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Offer {
    pub(super) tag: String,
    pub(super) asset: String,
    pub(super) size: u64,
    pub(super) sha256: String,
}

impl Offer {
    fn from_release(release: Release, asset_name: &str) -> Result<Self> {
        let tag = release.tag_name;
        release_assets::tag_version(&tag).context("官方发行版本号无效")?;
        let asset = release
            .assets
            .into_iter()
            .find(|asset| asset.name == asset_name)
            .with_context(|| format!("最新的官方发行尚未提供 {asset_name} 安装包"))?;
        let asset = asset.verified_metadata()?;
        Ok(Self {
            tag,
            asset: asset.name,
            size: asset.size,
            sha256: asset.sha256,
        })
    }

    pub(super) fn destination(&self) -> String {
        format!("~/.wingmate/downloads/{}", self.asset)
    }

    fn to_asset(&self) -> Asset {
        Asset {
            name: self.asset.clone(),
            size: self.size,
            sha256: self.sha256.clone(),
        }
    }
}

pub(super) fn latest_from_release(platform: &str, release: Release) -> Result<Offer> {
    Offer::from_release(release, platform_asset(platform)?)
}

pub(super) async fn latest(platform: &str) -> Result<Offer> {
    Offer::from_release(release_assets::latest().await?, platform_asset(platform)?)
}

pub(super) async fn is_cached(home: &Path, offer: &Offer) -> bool {
    let path = home.join("downloads").join(&offer.asset);
    matches!(
        release_assets::open_verified(&path, &offer.to_asset()).await,
        Ok(Some(_))
    )
}

pub(super) fn parse_cli_version(raw: &str) -> Option<release_assets::Version> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let token = trimmed
        .strip_prefix("wingmate ")
        .or_else(|| trimmed.split_whitespace().last())
        .unwrap_or(trimmed)
        .trim()
        .trim_start_matches('v');
    release_assets::Version::parse(token).ok()
}

pub(super) fn parse_runtime_state(raw: &str) -> RuntimeState {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw.trim()) else {
        return RuntimeState::Unknown;
    };
    if value.get("phase").and_then(serde_json::Value::as_str) == Some("stopped") {
        RuntimeState::Stopped
    } else if value
        .get("business")
        .is_some_and(|business| !business.is_null())
    {
        RuntimeState::BusinessRunning
    } else if value.get("pid").is_some() {
        RuntimeState::ServiceRunning
    } else {
        RuntimeState::Unknown
    }
}

pub(super) fn probe_script(executable: Option<&str>) -> String {
    let lookup = super::remote::executable_lookup_script(executable);
    format!(
        r#"
        printf '__WM_PROBE_START__\n'
        printf '__WM_PLATFORM__=%s\n' "$(uname -sm 2>/dev/null || true)"
        printf '__WM_USER__=%s\n' "$(id -un 2>/dev/null || true)"
        {lookup}
        if [ -n "$wm" ] && [ -x "$wm" ]; then
            printf '__WM_FOUND__=1\n'
            ver=$("$wm" --version 2>/dev/null | head -n 1 || true)
            printf '__WM_VERSION__=%s\n' "$ver"
            printf '__WM_SERVICE_START__\n'
            "$wm" service-status 2>/dev/null || true
            printf '\n__WM_SERVICE_END__\n'
        else
            printf '__WM_FOUND__=0\n'
        fi
        "#
    )
}

pub(super) fn parse_probe(stdout: &[u8]) -> Result<ProbeInfo> {
    let text = String::from_utf8_lossy(stdout);
    let (_, body) = text
        .rsplit_once("__WM_PROBE_START__")
        .context("未能读取远端 Wingmate 版本信息")?;
    let (mut platform, mut user, mut raw_version) = (String::new(), String::new(), String::new());
    let (mut executable_found, mut in_service) = (false, false);
    let mut service_lines = Vec::new();
    for line in body.lines().map(|line| line.trim_end_matches('\r')) {
        match line {
            "__WM_SERVICE_START__" => {
                in_service = true;
                service_lines.clear();
            }
            "__WM_SERVICE_END__" => in_service = false,
            _ if in_service => service_lines.push(line),
            _ => {
                if let Some(value) = line.strip_prefix("__WM_PLATFORM__=") {
                    platform = value.trim().to_owned();
                } else if let Some(value) = line.strip_prefix("__WM_USER__=") {
                    user = value.trim().to_owned();
                } else if let Some(value) = line.strip_prefix("__WM_FOUND__=") {
                    executable_found = value.trim() == "1";
                } else if let Some(value) = line.strip_prefix("__WM_VERSION__=") {
                    raw_version = value.trim().to_owned();
                }
            }
        }
    }
    ensure!(!platform.is_empty(), "远端主机未返回系统架构信息");
    let (current_version, version_unrecognized, runtime_state) = if executable_found {
        let runtime_state = parse_runtime_state(&service_lines.join("\n"));
        match parse_cli_version(&raw_version) {
            Some(version) => (Some(version.to_string()), false, runtime_state),
            None => (None, true, runtime_state),
        }
    } else {
        (None, false, RuntimeState::Stopped)
    };
    Ok(ProbeInfo {
        platform,
        user,
        executable_found,
        current_version,
        version_unrecognized,
        runtime_state,
    })
}

pub(super) fn evaluate_update(
    probe: ProbeInfo,
    offer: Offer,
    cached: bool,
    has_custom_path: bool,
    include_user: bool,
) -> Result<UpdateCheck> {
    let user = include_user
        .then(|| probe.user.clone())
        .filter(|u| !u.is_empty());
    let path = offer.destination();
    if !probe.executable_found {
        return Ok(UpdateCheck::Missing {
            offer,
            path,
            cached,
            user,
        });
    }
    if probe.version_unrecognized {
        return Ok(UpdateCheck::UpdateAvailable {
            current_version: None,
            version_unrecognized: true,
            offer,
            path,
            cached,
            runtime_state: probe.runtime_state,
            clears_custom_path: has_custom_path,
            user,
        });
    }
    let current_text = probe
        .current_version
        .context("未能读取远端 Wingmate 版本")?;
    let current =
        release_assets::Version::parse(&current_text).context("远端 Wingmate 版本号格式无效")?;
    let latest = release_assets::tag_version(&offer.tag).context("官方发行版本号无效")?;
    match current.cmp_precedence(&latest) {
        Ordering::Less => Ok(UpdateCheck::UpdateAvailable {
            current_version: Some(current_text),
            version_unrecognized: false,
            offer,
            path,
            cached,
            runtime_state: probe.runtime_state,
            clears_custom_path: has_custom_path,
            user,
        }),
        Ordering::Equal => Ok(UpdateCheck::UpToDate {
            current_version: current_text,
            latest_tag: offer.tag,
            runtime_state: probe.runtime_state,
            user,
        }),
        Ordering::Greater => Ok(UpdateCheck::NewerThanLatest {
            current_version: current_text,
            latest_tag: offer.tag,
            runtime_state: probe.runtime_state,
            user,
        }),
    }
}

pub(super) async fn check_remote<F, S>(
    home: &Path,
    executable: Option<&str>,
    include_user: bool,
    token: &tokio_util::sync::CancellationToken,
    exec: F,
) -> Result<UpdateCheck, String>
where
    F: Fn(String, Duration) -> S,
    S: Future<Output = Result<(u32, Vec<u8>, Vec<u8>)>>,
{
    let script = probe_script(executable);
    let (probe_res, release_res) = super::remote::cancellable(token, async {
        tokio::join!(
            exec(script, Duration::from_secs(20)),
            release_assets::latest(),
        )
    })
    .await?;
    let (code, stdout, stderr) =
        probe_res.map_err(|error| format!("检查远端版本失败：{error:#}"))?;
    if code != 0 {
        let detail = String::from_utf8_lossy(&stderr);
        return Err(format!(
            "检查远端版本失败（退出码 {code}）。{}",
            detail.trim()
        ));
    }
    let probe = parse_probe(&stdout).map_err(|error| format!("无法解析远端版本信息：{error:#}"))?;
    let release = release_res.map_err(|error| format!("无法获取 GitHub 最新版本：{error:#}"))?;
    let offer =
        latest_from_release(&probe.platform, release).map_err(|error| format!("{error:#}"))?;
    let cached = is_cached(home, &offer).await;
    evaluate_update(probe, offer, cached, executable.is_some(), include_user)
        .map_err(|error| format!("{error:#}"))
}

fn clean_old_downloads(cache: &Path) {
    let previous = cache.join("remote");
    if !previous
        .symlink_metadata()
        .is_ok_and(|metadata| metadata.is_dir())
    {
        return;
    }
    if let Ok(entries) = previous.read_dir() {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_str().is_some_and(|name| {
                name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
            }) && entry.file_type().is_ok_and(|kind| kind.is_file())
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let _ = fs::remove_dir(previous);
}

pub(super) struct Download {
    file: File,
    // Windows 不能原子替换仍打开的发行文件，传输结束后再释放缓存锁。
    _lock: fs::File,
}

pub(super) async fn download(
    home: &Path,
    platform: &str,
    approved: &Offer,
    progress: &Progress,
) -> Result<Download> {
    let cache = home.join("downloads");
    tokio::fs::create_dir_all(&cache).await?;
    let lock = cache.join(".wingmate-download.lock");
    let lock = tokio::task::spawn_blocking(move || -> Result<_> {
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock)?;
        fs2::FileExt::lock_exclusive(&file)?;
        Ok(file)
    })
    .await??;
    // 复核桌面呈现给用户的版本，禁止从前端输入下载地址或更换确认过的资产。
    let offer = latest(platform).await?;
    ensure!(&offer == approved, "官方发行已更新，请重新检查版本后确认");
    let path = cache.join(&offer.asset);
    let asset = offer.to_asset();
    if let Some(file) = release_assets::open_verified(&path, &asset).await? {
        clean_old_downloads(&cache);
        return Ok(Download { file, _lock: lock });
    }
    let temp = tempfile::NamedTempFile::new_in(&cache)?;
    let mut file = File::from_std(temp.reopen()?);
    let mut report = progress.meter(Stage::Download, offer.size);
    release_assets::download(&offer.tag, &asset, &mut file, &mut report).await?;
    file.sync_all().await?;
    drop(file);
    let mut file = File::from_std(temp.persist(&path)?);
    file.seek(SeekFrom::Start(0)).await?;
    clean_old_downloads(&cache);
    Ok(Download { file, _lock: lock })
}

pub(super) async fn transfer(
    mut download: Download,
    output: &mut (impl AsyncWrite + Unpin),
    total: u64,
    progress: &Progress,
) -> Result<()> {
    let mut buffer = vec![0; 128 * 1024];
    let mut sent = 0;
    let mut report = progress.meter(Stage::Transfer, total);
    loop {
        let count = download.file.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        let next = sent + count as u64;
        ensure!(next <= total, "本机发行包大小已变化");
        output.write_all(&buffer[..count]).await?;
        sent = next;
        report(sent);
    }
    ensure!(sent == total, "本机发行包大小已变化");
    output.flush().await?;
    Ok(())
}

pub(super) fn parse_backup_path(stdout: &str) -> Result<Option<String>> {
    let Some(value) = stdout
        .lines()
        .rev()
        .find_map(|line| line.trim_end_matches('\r').strip_prefix("__WM_BACKUP__="))
    else {
        return Ok(None);
    };
    let path = value.trim();
    if path.is_empty() {
        return Ok(None);
    }
    let (base, name) = path
        .rsplit_once('/')
        .context("服务器返回的备份文件路径无效")?;
    ensure!(
        base.starts_with('/')
            && base.ends_with("/.wingmate/downloads")
            && !path.chars().any(char::is_control)
            && name
                .strip_prefix(".backup.")
                .is_some_and(|suffix| suffix.len() == 10
                    && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())),
        "服务器返回的备份文件路径无效"
    );
    Ok(Some(path.to_owned()))
}

// 临时文件与正式文件在同一个目录，校验通过后原子替换；更新模式保留旧版备份用于失败回滚。
pub(super) fn publish_script(asset_name: &str, hash: &str, keep_backup: bool) -> String {
    let asset = super::remote::shell_quote(asset_name);
    let hash = super::remote::shell_quote(hash);
    let swap_and_install = if keep_backup {
        r#"
                backup=""
                if [ -f "$launcher" ] && [ ! -L "$launcher" ]; then
                    backup=$(mktemp "$base/.backup.XXXXXXXXXX") || exit
                    if ! cp -p -- "$launcher" "$backup"; then
                        rm -f -- "$backup"
                        exit 1
                    fi
                fi
                if ! mv -fT -- "$staged" "$launcher"; then
                    [ -n "$backup" ] && rm -f -- "$backup"
                    exit 1
                fi
                if ! "$launcher" install >/dev/null; then
                    if [ -n "$backup" ]; then
                        mv -fT -- "$backup" "$launcher" 2>/dev/null || true
                        "$launcher" install >/dev/null 2>&1 || true
                    fi
                    exit 1
                fi"#
    } else {
        r#"
                mv -fT -- "$staged" "$launcher" || exit
                "$launcher" install >/dev/null || exit"#
    };
    let report_backup = if keep_backup {
        r#"printf '\n__WM_BACKUP__=%s\n' "$backup""#
    } else {
        ""
    };
    format!(
        r#"
        expected={hash}
        actual=$(sha256sum < "$staged") || exit
        case "$actual" in
            "$expected "*) ;;
            *) echo '发行包 SHA-256 校验失败' >&2; exit 45 ;;
        esac
        chmod 700 "$staged" || exit
        (
            flock -x 9 || exit
            launcher="$base/"{asset}
            {swap_and_install}
            legacy="$HOME/.wingmate/remote-install"
            if [ -d "$legacy" ] && [ ! -L "$legacy" ] &&
                [ -f "$legacy/wingmate" ] && [ -x "$legacy/wingmate" ] &&
                [ ! -L "$legacy/wingmate" ]; then
                rm -f -- "$legacy/wingmate" && rmdir -- "$legacy" 2>/dev/null || :
            fi
            {report_backup}
        ) 9>"$base/.wingmate-install.lock"
    "#
    )
}

pub(super) async fn activate_updated_service<F, S>(
    asset_name: &str,
    backup: Option<&str>,
    previous_executable: Option<&str>,
    exec: F,
) -> Result<()>
where
    F: Fn(String, Duration) -> S,
    S: Future<Output = Result<(u32, Vec<u8>, Vec<u8>)>>,
{
    let asset = super::remote::shell_quote(asset_name);
    let launcher = format!(r#"launcher="$HOME/.wingmate/downloads/"{asset}"#);
    let (status_code, status_stdout, _) = exec(
        format!(r#"{launcher}; "$launcher" service-status 2>/dev/null || true"#),
        Duration::from_secs(15),
    )
    .await?;
    let runtime_state = if status_code == 0 {
        parse_runtime_state(&String::from_utf8_lossy(&status_stdout))
    } else {
        RuntimeState::Unknown
    };
    let action = match runtime_state {
        RuntimeState::BusinessRunning => r#""$launcher" restart >/dev/null"#,
        RuntimeState::ServiceRunning => {
            r#""$launcher" service-restart >/dev/null && "$launcher" service-start >/dev/null"#
        }
        RuntimeState::Stopped | RuntimeState::Unknown => r#""$launcher" service-start >/dev/null"#,
    };
    let (code, _, stderr) = exec(format!("{launcher}; {action}"), Duration::from_secs(180)).await?;
    if code == 0 {
        if let Some(path) = backup {
            let _ = exec(
                format!("rm -f -- {}", super::remote::shell_quote(path)),
                Duration::from_secs(10),
            )
            .await;
        }
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&stderr)
        .trim()
        .chars()
        .take(500)
        .collect::<String>();
    let suffix = if detail.is_empty() {
        String::new()
    } else {
        format!("：{detail}")
    };
    if let Some(path) = backup {
        let quoted_backup = super::remote::shell_quote(path);
        let rollback = exec(
            format!(
                r#"
                base="$HOME/.wingmate/downloads"
                (
                    flock -x 9 || exit
                    launcher="$base/"{asset}
                    mv -fT -- {quoted_backup} "$launcher" || exit
                    "$launcher" install >/dev/null 2>&1 || true
                ) 9>"$base/.wingmate-install.lock"
                "#
            ),
            Duration::from_secs(20),
        )
        .await;
        match rollback {
            Ok((0, _, _)) => bail!("新版启动失败，已恢复旧版{suffix}"),
            _ => bail!("新版启动失败且自动恢复旧版失败，旧版备份位于 {path}{suffix}"),
        }
    }
    if let Some(prev) = previous_executable {
        let quoted_prev = super::remote::shell_quote(prev);
        let _ = exec(
            format!(r#"[ -x {quoted_prev} ] && {quoted_prev} install >/dev/null 2>&1 || true"#),
            Duration::from_secs(15),
        )
        .await;
    }
    bail!("新版启动失败（退出码 {code}）{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn verified_cache_is_rewound_and_revalidates_replaced_content() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let name = "wingmate-linux-x64";
        let path = directory.path().join(name);
        let contents = b"previous verified package";
        fs::write(&path, contents)?;
        let asset = Asset {
            name: name.into(),
            size: contents.len() as u64,
            sha256: format!("{:x}", Sha256::digest(contents)),
        };
        let mut previous = release_assets::open_verified(&path, &asset).await?.unwrap();
        let mut read = Vec::new();
        previous.read_to_end(&mut read).await?;
        assert_eq!(read, contents);
        drop(previous);
        let replacement = tempfile::NamedTempFile::new_in(directory.path())?;
        fs::write(replacement.path(), b"new package")?;
        drop(replacement.persist(&path)?);
        assert!(release_assets::open_verified(&path, &asset)
            .await?
            .is_none());
        Ok(())
    }

    #[test]
    fn old_cache_cleanup_only_removes_completed_downloads() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let legacy = directory.path().join("remote");
        fs::create_dir(&legacy)?;
        let completed = legacy.join("a".repeat(64));
        let unrelated = legacy.join("notes");
        fs::write(&completed, [])?;
        fs::write(&unrelated, [])?;
        clean_old_downloads(directory.path());
        assert!(!completed.exists());
        assert!(unrelated.is_file());
        Ok(())
    }

    #[test]
    fn resolves_official_linux_x64_and_arm64_assets() {
        let release = |name: &str, digest: Option<String>| Release {
            tag_name: "v0.5.0".into(),
            assets: vec![release_assets::ReleaseAsset {
                name: name.into(),
                size: 100,
                digest,
            }],
        };
        let digest = || Some(format!("sha256:{}", "B".repeat(64)));
        let x64 =
            latest_from_release("Linux x86_64", release("wingmate-linux-x64", digest())).unwrap();
        assert_eq!(x64.asset, "wingmate-linux-x64");
        assert_eq!(x64.sha256, "b".repeat(64));
        let arm64 = latest_from_release("Linux aarch64", release("wingmate-linux-arm64", digest()))
            .unwrap();
        assert_eq!(
            arm64.destination(),
            "~/.wingmate/downloads/wingmate-linux-arm64"
        );
        assert!(latest_from_release("Linux x86_64", release("wingmate-linux-x64", None)).is_err());
        assert!(platform_asset("Darwin arm64").is_err());
    }

    #[test]
    fn parses_probe_and_evaluates_update_states() -> Result<()> {
        let raw = b"Welcome banner\n__WM_PROBE_START__\n__WM_PLATFORM__=Linux aarch64\n__WM_USER__=alice\n__WM_FOUND__=1\n__WM_VERSION__=wingmate 0.4.2\n__WM_SERVICE_START__\n{\"pid\":123,\"business\":{\"phase\":\"running\"}}\n__WM_SERVICE_END__\n";
        let probe = parse_probe(raw)?;
        assert_eq!(probe.platform, "Linux aarch64");
        assert_eq!(probe.runtime_state, RuntimeState::BusinessRunning);

        let offer = Offer {
            tag: "v0.5.0".into(),
            asset: "wingmate-linux-arm64".into(),
            size: 1024,
            sha256: "a".repeat(64),
        };
        assert!(matches!(
            evaluate_update(probe, offer.clone(), true, false, true)?,
            UpdateCheck::UpdateAvailable {
                current_version: Some(ref v),
                cached: true,
                runtime_state: RuntimeState::BusinessRunning,
                ..
            } if v == "0.4.2"
        ));
        let make = |version: &str, runtime_state| ProbeInfo {
            platform: "Linux x86_64".into(),
            user: "alice".into(),
            executable_found: true,
            current_version: Some(version.into()),
            version_unrecognized: false,
            runtime_state,
        };
        assert!(matches!(
            evaluate_update(
                make("0.5.0", RuntimeState::Stopped),
                offer.clone(),
                false,
                false,
                false
            )?,
            UpdateCheck::UpToDate { .. }
        ));
        assert!(matches!(
            evaluate_update(
                make("0.6.0", RuntimeState::ServiceRunning),
                offer,
                false,
                false,
                false
            )?,
            UpdateCheck::NewerThanLatest { .. }
        ));
        assert_eq!(
            parse_backup_path("__WM_BACKUP__=/home/u/.wingmate/downloads/.backup.aB12345678\n")?
                .as_deref(),
            Some("/home/u/.wingmate/downloads/.backup.aB12345678")
        );
        assert!(parse_backup_path("__WM_BACKUP__=/tmp/evil\n").is_err());
        Ok(())
    }

    #[tokio::test]
    async fn activates_by_runtime_state_and_rolls_back_on_failure() -> Result<()> {
        use std::sync::Mutex;

        async fn run_case(
            status_json: &'static [u8],
            backup: Option<&str>,
            fail_activate: bool,
        ) -> (Result<()>, Vec<String>) {
            let calls = Arc::new(Mutex::new(Vec::<String>::new()));
            let recorded = calls.clone();
            let result =
                activate_updated_service("wingmate-linux-x64", backup, None, move |cmd, _| {
                    let recorded = recorded.clone();
                    async move {
                        recorded.lock().unwrap().push(cmd.clone());
                        if cmd.contains("service-status") {
                            Ok((0, status_json.to_vec(), Vec::new()))
                        } else if fail_activate && !cmd.contains("mv -fT") {
                            Ok((1, Vec::new(), b"boom".to_vec()))
                        } else {
                            Ok((0, Vec::new(), Vec::new()))
                        }
                    }
                })
                .await;
            let log = calls.lock().unwrap().clone();
            (result, log)
        }

        let (res, log) = run_case(
            br#"{"pid":42,"business":{"phase":"running"}}"#,
            Some("/home/u/.wingmate/downloads/.backup.1234567890"),
            false,
        )
        .await;
        res?;
        assert!(log[1].contains(" restart ") && log[2].contains("rm -f --"));

        let (res, log) = run_case(br#"{"pid":42,"business":null}"#, None, false).await;
        res?;
        assert!(log[1].contains("service-restart") && log[1].contains("service-start"));

        let (res, log) = run_case(
            br#"{"phase":"stopped"}"#,
            Some("/home/u/.wingmate/downloads/.backup.abcdefghij"),
            true,
        )
        .await;
        assert!(res.unwrap_err().to_string().contains("已恢复旧版"));
        assert!(log[1].contains("service-start") && log[2].contains("mv -fT"));
        Ok(())
    }
}
