//! 按组件清单安装开发或内嵌运行包。
use anyhow::{bail, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

pub const ID: &str = env!("WINGMATE_RUNTIME_ID");
pub const REVISION: Option<&str> = option_env!("WINGMATE_RUNTIME_REVISION");
pub const DSH_ENTRY: &str = "node_modules/@deepseek-ai/dsh/lib/bin.js";
pub const WEB_PATCH: &str = "plugins/cordis.patch.yml";
pub const TOOLCHAINS: &str = "toolchains";
#[cfg(feature = "bundled-runtime")]
type Archive = &'static [u8];
#[cfg(not(feature = "bundled-runtime"))]
type Archive = &'static str;
include!(concat!(env!("OUT_DIR"), "/components.rs"));

const BASE_MARKER: &str = ".wingmate-base";
const INSTALLED: &str = "installed.json";
const OBSOLETE: &str = ".wingmate-obsolete";
const SHORT_HASH: usize = 6;

#[derive(serde::Deserialize)]
struct Manifest {
    format: u32,
    components: std::collections::BTreeMap<String, Component>,
}

#[derive(serde::Deserialize, PartialEq, Eq)]
struct Component {
    sha256: String,
    paths: Vec<String>,
}

impl Manifest {
    fn parse(source: &str) -> Result<Self> {
        let manifest: Self = serde_json::from_str(source)?;
        anyhow::ensure!(
            manifest.format == 1
                && manifest.components.contains_key("base")
                && manifest
                    .components
                    .values()
                    .all(|part| is_fingerprint(&part.sha256)),
            "运行组件清单无效"
        );
        Ok(manifest)
    }

    fn base(&self) -> &str {
        &self.components["base"].sha256
    }

    fn directory(&self) -> String {
        format!("{ID}-{}", &self.base()[..SHORT_HASH])
    }
}

#[cfg(not(any(feature = "bundled-runtime", feature = "release-client")))]
pub fn dev_root() -> &'static Path {
    Path::new(env!("WINGMATE_DEV_ROOT"))
}

pub fn directory() -> Result<PathBuf> {
    #[cfg(not(any(feature = "bundled-runtime", feature = "release-client")))]
    let path = dev_root().join("wingmate");
    #[cfg(any(feature = "bundled-runtime", feature = "release-client"))]
    let path = match std::env::var_os("WINGMATE_HOME") {
        Some(path) => PathBuf::from(path),
        None => dirs::home_dir()
            .context("无法确定用户目录")?
            .join(".wingmate"),
    };
    if !path.is_absolute() {
        bail!("WINGMATE_HOME 必须是绝对路径");
    }
    fs::create_dir_all(&path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(path)
}

// Caller holds operation.lock, also held by the development preparation helper.
pub(crate) fn cleanup_after_ready(home: &Path, state: &crate::service::Snapshot) {
    if state.phase != "running"
        || state.runtime != ID
        || state.runtime_revision.as_deref() != REVISION
        || REVISION.is_none()
        || state.url.is_none()
    {
        return;
    }
    if let Err(error) = cleanup(home) {
        use std::io::Write;
        let message = format!("旧运行目录清理未完成，下次启动重试: {error:#}");
        eprintln!("{message}");
        if let Ok(mut log) = fs::OpenOptions::new()
            .append(true)
            .open(home.join("service.log"))
        {
            let _ = writeln!(log, "{message}");
        }
    }
}

fn is_fingerprint(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_runtime_directory(parent: &Path, name: &str) -> bool {
    name.strip_prefix("dsh-")
        .and_then(|name| name.rsplit_once('-'))
        .is_some_and(|(version, hash)| {
            !version.is_empty()
                && version
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
                && hash.len() == SHORT_HASH
                && fs::read_to_string(parent.join(name).join(BASE_MARKER))
                    .is_ok_and(|revision| is_fingerprint(&revision) && revision.starts_with(hash))
        })
}

pub(crate) fn installed_dsh_entry(home: &Path, revision: Option<&str>) -> Result<PathBuf> {
    let revision = revision.context("后台未提供运行包指纹")?;
    let parent = home.join("runtimes");
    for directory in fs::read_dir(&parent)? {
        let directory = directory?;
        if !directory.file_type()?.is_dir()
            || !is_runtime_directory(&parent, &directory.file_name().to_string_lossy())
        {
            continue;
        }
        let path = directory.path();
        let Ok(installed) = fs::read_to_string(path.join(INSTALLED)) else {
            continue;
        };
        if format!("{:x}", Sha256::digest(installed.as_bytes())) == revision
            && directory.file_name()
                == std::ffi::OsStr::new(&Manifest::parse(&installed)?.directory())
        {
            let entry = path.join(DSH_ENTRY);
            anyhow::ensure!(entry.is_file(), "后台的 DSH 命令入口不存在");
            return Ok(entry);
        }
    }
    bail!("无法找到当前后台的 DSH 运行目录")
}

fn prune(parent: &Path, keep: &[String], managed: impl Fn(&str) -> bool) -> Result<()> {
    if !parent.exists() {
        return Ok(());
    }
    anyhow::ensure!(
        !fs::symlink_metadata(parent)?.file_type().is_symlink(),
        "拒绝清理链接目录 {}",
        parent.display()
    );
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type()?.is_dir() && managed(&name) && !keep.contains(&name) {
            // Only immediate, recognized directories are eligible; never follow directory links.
            fs::remove_dir_all(entry.path())
                .with_context(|| format!("删除 {}", entry.path().display()))?;
        }
    }
    Ok(())
}

fn cleanup(home: &Path) -> Result<()> {
    let parent = home.join("runtimes");
    let manifest = Manifest::parse(MANIFEST)?;
    let active = manifest.directory();
    let directory = parent.join(&active);
    anyhow::ensure!(
        parent.symlink_metadata()?.is_dir()
            && directory.symlink_metadata()?.is_dir()
            && fs::read_to_string(directory.join(BASE_MARKER))? == manifest.base(),
        "无法确认当前运行目录归属，跳过清理"
    );
    prune(&parent, std::slice::from_ref(&active), |name| {
        is_runtime_directory(&parent, name)
    })?;
    remove_directory(&directory.join(OBSOLETE))?;
    Ok(())
}

fn remove_directory(path: &Path) -> Result<()> {
    match path.symlink_metadata() {
        Ok(metadata) if metadata.is_dir() => fs::remove_dir_all(path)?,
        Ok(_) => bail!("拒绝删除非普通目录 {}", path.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

pub(crate) struct ExtractMeter<'a> {
    total: u64,
    completed: u64,
    started: bool,
    active: bool,
    last_percent: Option<u8>,
    last_emit: Option<Instant>,
    interval: Duration,
    report: &'a dyn Fn(u8),
}

impl<'a> ExtractMeter<'a> {
    pub(crate) fn new(total: u64, interval: Duration, report: &'a dyn Fn(u8)) -> Self {
        Self {
            total,
            completed: 0,
            started: false,
            active: false,
            last_percent: None,
            last_emit: None,
            interval,
            report,
        }
    }

    pub(crate) fn has_total(&self) -> bool {
        self.total > 0
    }

    pub(crate) fn started(&self) -> bool {
        self.started
    }

    pub(crate) fn pause(&mut self) {
        self.active = false;
    }

    fn begin_archive(&mut self) {
        self.started = true;
        if self.total == 0 || self.active {
            return;
        }
        self.active = true;
        let percent = self.current_percent();
        self.last_percent = Some(percent);
        self.last_emit = Some(Instant::now());
        (self.report)(percent);
    }

    fn current_percent(&self) -> u8 {
        if self.total == 0 {
            return 0;
        }
        ((u128::from(self.completed.min(self.total)) * 100) / u128::from(self.total)).min(100) as u8
    }

    fn advance(&mut self, bytes: u64, cap: u64) {
        if self.total == 0 || bytes == 0 {
            return;
        }
        self.started = true;
        self.completed = self
            .completed
            .saturating_add(bytes)
            .min(cap)
            .min(self.total);
        self.emit(false);
    }

    fn complete_to(&mut self, target: u64) {
        if self.total == 0 {
            return;
        }
        self.started = true;
        self.completed = self.completed.max(target).min(self.total);
        self.emit(self.completed >= self.total);
    }

    pub(crate) fn finish(&mut self) {
        if self.total == 0 || !self.started {
            return;
        }
        self.completed = self.total;
        self.emit(true);
    }

    fn emit(&mut self, force: bool) {
        let percent = self.current_percent();
        if self.last_percent == Some(percent) {
            return;
        }
        let now = Instant::now();
        if force
            || percent == 100
            || self
                .last_emit
                .is_none_or(|last| now.duration_since(last) >= self.interval)
        {
            self.last_percent = Some(percent);
            self.last_emit = Some(now);
            (self.report)(percent);
        }
    }
}

struct ProgressReader<'a, 'b, R> {
    inner: R,
    meter: &'a mut ExtractMeter<'b>,
    cap: u64,
}

impl<'a, 'b, R> ProgressReader<'a, 'b, R> {
    fn new(inner: R, meter: &'a mut ExtractMeter<'b>, cap: u64) -> Self {
        Self { inner, meter, cap }
    }
}

impl<R: Read> Read for ProgressReader<'_, '_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = self.inner.read(buf)?;
        if count > 0 {
            self.meter.advance(count as u64, self.cap);
        }
        Ok(count)
    }
}

pub(crate) fn archive_size(name: &str) -> Result<u64> {
    let archive = ARCHIVES
        .iter()
        .find(|(key, _)| *key == name)
        .with_context(|| format!("缺少运行组件 {name}"))?
        .1;
    #[cfg(feature = "bundled-runtime")]
    {
        Ok(archive.len() as u64)
    }
    #[cfg(not(feature = "bundled-runtime"))]
    {
        Ok(fs::metadata(archive)
            .with_context(|| format!("缺少运行组件归档 {name}"))?
            .len())
    }
}

fn pending_components<'a>(parent: &Path, source: &str, target: &'a Manifest) -> Vec<&'a str> {
    let destination = parent.join(target.directory());
    let installed = match destination.symlink_metadata() {
        Ok(metadata)
            if metadata.is_dir()
                && fs::read_to_string(destination.join(BASE_MARKER))
                    .is_ok_and(|hash| hash == target.base()) =>
        {
            match fs::read_to_string(destination.join(INSTALLED)) {
                Ok(current) if current == source => return Vec::new(),
                Ok(current) => Manifest::parse(&current)
                    .ok()
                    .filter(|manifest| manifest.base() == target.base()),
                Err(_) => None,
            }
        }
        _ => None,
    };
    target
        .components
        .iter()
        .filter(|(name, part)| {
            name.as_str() != TOOLCHAINS
                && installed
                    .as_ref()
                    .and_then(|current| current.components.get(*name))
                    != Some(*part)
        })
        .map(|(name, _)| name.as_str())
        .collect()
}

pub(crate) fn pending_bytes(home: &Path) -> Result<u64> {
    let target = Manifest::parse(MANIFEST)?;
    let mut total = 0u64;
    for name in pending_components(&home.join("runtimes"), MANIFEST, &target) {
        total = total.saturating_add(archive_size(name)?);
    }
    Ok(total)
}

pub fn prepare(
    home: &Path,
    on_extract: impl FnOnce(),
    mut meter: Option<&mut ExtractMeter<'_>>,
) -> Result<PathBuf> {
    let target = Manifest::parse(MANIFEST).context("运行组件尚未准备，请检查构建产物")?;
    install_components(
        &home.join("runtimes"),
        MANIFEST,
        &target,
        on_extract,
        |name, stage| {
            unpack_with_progress(name, stage, meter.as_deref_mut())?;
            #[cfg(not(feature = "bundled-runtime"))]
            if name == "base" {
                let package: serde_json::Value =
                    serde_json::from_slice(&fs::read(stage.join("package.json"))?)?;
                anyhow::ensure!(
                    package["dependencies"]["@deepseek-ai/dsh"]
                        .as_str()
                        .is_some_and(|version| ID.strip_prefix("dsh-") == Some(version)),
                    "开发依赖版本已变化，请重新运行 pnpm dev"
                );
            }
            Ok(())
        },
    )
}

pub(crate) fn toolchain_revision() -> Result<Option<String>> {
    Ok(Some(
        Manifest::parse(MANIFEST)?
            .components
            .remove(TOOLCHAINS)
            .context("运行包缺少 Node 工具组件")?
            .sha256,
    ))
}

pub(crate) fn unpack_with_progress(
    name: &str,
    stage: &Path,
    meter: Option<&mut ExtractMeter<'_>>,
) -> Result<()> {
    let archive = ARCHIVES
        .iter()
        .find(|(key, _)| *key == name)
        .with_context(|| format!("缺少运行组件 {name}"))?
        .1;
    #[cfg(not(feature = "bundled-runtime"))]
    let archive = fs::File::open(archive).context("缺少运行组件归档")?;
    if let Some(meter) = meter {
        meter.begin_archive();
        let size = archive_size(name)?;
        let target = meter.completed.saturating_add(size);
        let reader = ProgressReader::new(archive, meter, target);
        tar::Archive::new(zstd::stream::read::Decoder::new(reader)?).unpack(stage)?;
        meter.complete_to(target);
    } else {
        tar::Archive::new(zstd::stream::read::Decoder::new(archive)?).unpack(stage)?;
    }
    Ok(())
}

fn install_components(
    parent: &Path,
    source: &str,
    target: &Manifest,
    on_extract: impl FnOnce(),
    mut unpack: impl FnMut(&str, &Path) -> Result<()>,
) -> Result<PathBuf> {
    fs::create_dir_all(parent)?;
    anyhow::ensure!(
        parent.symlink_metadata()?.is_dir(),
        "运行根目录不是普通目录"
    );
    let destination = parent.join(target.directory());
    let installed_file = destination.join(INSTALLED);
    let installed = match destination.symlink_metadata() {
        Ok(metadata) => {
            anyhow::ensure!(
                metadata.is_dir()
                    && fs::read_to_string(destination.join(BASE_MARKER))
                        .is_ok_and(|hash| hash == target.base()),
                "运行目录 {} 已被占用且无法确认基础包指纹，请检查后手动移走",
                destination.display()
            );
            match fs::read_to_string(&installed_file) {
                Ok(current) if current == source => {
                    ensure_entry(&destination, &destination, &[])?;
                    return Ok(destination);
                }
                Ok(current) => {
                    let current = Manifest::parse(&current).with_context(|| {
                        format!("安装清单无效，请移走 {} 后重试", destination.display())
                    })?;
                    anyhow::ensure!(current.base() == target.base(), "安装清单与基础包不匹配");
                    Some(current)
                }
                // The manifest is removed before any in-place changes. Rebuild interrupted installs.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    remove_directory(&destination)?;
                    None
                }
                Err(error) => return Err(error.into()),
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let changed: Vec<_> = target
        .components
        .iter()
        .filter(|(name, part)| {
            name.as_str() != TOOLCHAINS
                && installed
                    .as_ref()
                    .and_then(|current| current.components.get(*name))
                    != Some(*part)
        })
        .collect();
    if !changed.is_empty() {
        on_extract();
    }
    let stage = tempfile::tempdir_in(parent)?;
    for (name, _) in &changed {
        unpack(name, stage.path()).with_context(|| format!("释放运行组件 {name}"))?;
    }
    ensure_entry(stage.path(), &destination, &changed)?;
    fs::write(stage.path().join(INSTALLED), source)?;
    if let Some(current) = installed {
        let mut paths: Vec<_> = changed
            .iter()
            .flat_map(|(_, part)| part.paths.iter().cloned())
            .collect();
        // Only removed, managed plugin roots are eligible. Patch file ownership is tied to the base.
        for (name, part) in &current.components {
            let plugin = format!("plugins/{name}");
            if !target.components.contains_key(name)
                && name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && part.paths == [plugin.as_str()]
            {
                paths.push(plugin);
            }
        }
        if paths.is_empty() {
            fs::rename(stage.path().join(INSTALLED), installed_file)?;
            return Ok(destination);
        }
        let obsolete = destination.join(OBSOLETE);
        fs::create_dir_all(&obsolete)?;
        anyhow::ensure!(
            obsolete.symlink_metadata()?.is_dir(),
            "待清理路径不是普通目录"
        );
        let retired = tempfile::tempdir_in(obsolete)?.keep();
        fs::remove_file(&installed_file)?;
        for (index, path) in paths.iter().enumerate() {
            let live = destination.join(path);
            match live.symlink_metadata() {
                Ok(_) => fs::rename(&live, retired.join(index.to_string()))?,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            let replacement = stage.path().join(path);
            if replacement.exists() {
                fs::create_dir_all(live.parent().unwrap())?;
                fs::rename(replacement, live)?;
            }
        }
        fs::rename(stage.path().join(INSTALLED), installed_file)?;
    } else {
        fs::write(stage.path().join(BASE_MARKER), target.base())?;
        fs::rename(stage.path(), &destination).context("无法提交运行目录")?;
    }
    Ok(destination)
}

fn ensure_entry(stage: &Path, destination: &Path, changed: &[(&String, &Component)]) -> Result<()> {
    for (_, part) in changed {
        for path in &part.paths {
            anyhow::ensure!(stage.join(path).exists(), "运行组件缺少 {path}");
        }
    }
    for path in [DSH_ENTRY, WEB_PATCH] {
        anyhow::ensure!(
            stage.join(path).is_file() || destination.join(path).is_file(),
            "运行目录缺少 {path}"
        );
    }
    Ok(())
}

#[cfg(test)]
mod cleanup_tests {
    use super::*;

    #[test]
    fn plugin_update_reuses_base_and_replaces_whole_plugin_directory() -> Result<()> {
        let root = tempfile::tempdir()?;
        let components = |plugin_hash: char| {
            serde_json::json!({
                "format": 1,
                "components": {
                    "base": { "sha256": "a".repeat(64), "paths": ["node_modules"] },
                    "config": { "sha256": "b".repeat(64), "paths": [WEB_PATCH] },
                    "wingmate-web": {
                        "sha256": plugin_hash.to_string().repeat(64),
                        "paths": ["plugins/wingmate-web"]
                    }
                }
            })
            .to_string()
        };
        let first = components('c');
        let second = components('d');
        let unpack = |name: &str, stage: &Path| {
            let path = match name {
                "base" => DSH_ENTRY,
                "config" => WEB_PATCH,
                "wingmate-web" => "plugins/wingmate-web/host.mjs",
                _ => unreachable!(),
            };
            let path = stage.join(path);
            fs::create_dir_all(path.parent().unwrap())?;
            fs::write(path, name)?;
            Ok(())
        };
        let path = install_components(
            root.path(),
            &first,
            &Manifest::parse(&first)?,
            || {},
            unpack,
        )?;
        fs::write(path.join("plugins/wingmate-web/old.js"), "obsolete")?;
        fs::write(path.join(DSH_ENTRY), "base probe")?;

        let target = Manifest::parse(&second)?;
        let updated = install_components(
            root.path(),
            &second,
            &target,
            || {},
            |name, stage| {
                assert_eq!(name, "wingmate-web");
                unpack(name, stage)
            },
        )?;
        assert_eq!(updated, path);
        assert_eq!(fs::read_to_string(path.join(DSH_ENTRY))?, "base probe");
        assert!(!path.join("plugins/wingmate-web/old.js").exists());
        assert_eq!(fs::read_to_string(path.join(INSTALLED))?, second);

        let reformatted = format!("{second}\n");
        install_components(
            root.path(),
            &reformatted,
            &target,
            || panic!("清单格式变化不应解包"),
            |_, _| panic!("清单格式变化不应解包"),
        )?;
        assert_eq!(fs::read_to_string(path.join(INSTALLED))?, reformatted);

        fs::remove_file(path.join(INSTALLED))?;
        install_components(root.path(), &second, &target, || {}, unpack)?;
        assert_eq!(fs::read_to_string(path.join(DSH_ENTRY))?, "base");
        Ok(())
    }

    #[test]
    fn collection_preserves_active_and_unmanaged_directories() -> Result<()> {
        let root = tempfile::tempdir()?;
        let active = "dsh-0.1.0-aaaaaa";
        let old = "dsh-0.1.0-bbbbbb";
        let unmanaged = "dsh-0.1.0-cccccc";
        let mismatched = "dsh-0.1.0-dddddd";
        for name in [active, old, unmanaged, mismatched] {
            fs::create_dir(root.path().join(name))?;
        }
        for (name, hash) in [(active, 'a'), (old, 'b'), (mismatched, 'e')] {
            fs::write(
                root.path().join(name).join(BASE_MARKER),
                hash.to_string().repeat(64),
            )?;
        }
        prune(root.path(), &[active.to_owned()], |name| {
            is_runtime_directory(root.path(), name)
        })?;
        assert!(!root.path().join(old).exists());
        for name in [active, unmanaged, mismatched] {
            assert!(root.path().join(name).is_dir());
        }
        Ok(())
    }

    #[test]
    fn dsh_entry_uses_the_connected_manifest_revision() -> Result<()> {
        let home = tempfile::tempdir()?;
        let runtimes = home.path().join("runtimes");
        for (base, config) in [('a', 'b'), ('c', 'd')] {
            let manifest = serde_json::json!({
                "format": 1, "components": {
                    "base": { "sha256": base.to_string().repeat(64), "paths": [] },
                    "config": { "sha256": config.to_string().repeat(64), "paths": [] },
                }
            })
            .to_string();
            let runtime = runtimes.join(Manifest::parse(&manifest)?.directory());
            let entry = runtime.join(DSH_ENTRY);
            fs::create_dir_all(entry.parent().unwrap())?;
            fs::write(&entry, "")?;
            fs::write(runtime.join(BASE_MARKER), base.to_string().repeat(64))?;
            fs::write(runtime.join(INSTALLED), &manifest)?;
            let revision = format!("{:x}", Sha256::digest(manifest.as_bytes()));
            assert_eq!(installed_dsh_entry(home.path(), Some(&revision))?, entry);
        }
        assert!(installed_dsh_entry(home.path(), Some(&"f".repeat(64))).is_err());
        Ok(())
    }

    #[test]
    fn failed_or_different_backend_cannot_trigger_collection() -> Result<()> {
        let home = tempfile::tempdir()?;
        let old = home
            .path()
            .join("runtimes")
            .join(format!("dsh-0.1.0-{}", "a".repeat(64)));
        fs::create_dir_all(&old)?;
        let mut state = crate::service::Snapshot {
            product: "wingmate".into(),
            protocol: 2,
            instance: "test".into(),
            runtime: ID.into(),
            runtime_revision: REVISION.map(str::to_owned),
            dsh_home: None,
            agents_home: None,
            pid: 1,
            engine_pid: Some(1),
            phase: "failed".into(),
            url: Some("http://127.0.0.1:1234".into()),
            error: None,
        };
        cleanup_after_ready(home.path(), &state);
        assert!(old.exists());
        state.phase = "running".into();
        state.runtime_revision = Some("different".into());
        cleanup_after_ready(home.path(), &state);
        assert!(old.exists());
        Ok(())
    }

    #[test]
    fn extract_meter_reports_clamped_monotonic_percentages_and_resumes_after_pause() -> Result<()> {
        let seen = std::cell::RefCell::new(Vec::<u8>::new());
        let record = |percent| seen.borrow_mut().push(percent);
        let mut meter = ExtractMeter::new(100, Duration::ZERO, &record);
        meter.begin_archive();
        let data = vec![0u8; 40];
        let mut reader = ProgressReader::new(io::Cursor::new(&data), &mut meter, 50);
        let mut buf = [0u8; 15];
        while reader.read(&mut buf)? > 0 {}
        drop(reader);
        // Simulate unread zstd trailer bytes accounted for at archive completion.
        meter.complete_to(50);
        // Pause during Stopping, then resume for the next archive without resetting to 0.
        meter.pause();
        meter.begin_archive();
        let tail = vec![0u8; 60];
        let mut reader = ProgressReader::new(io::Cursor::new(&tail), &mut meter, 100);
        let mut sink = Vec::new();
        reader.read_to_end(&mut sink)?;
        drop(reader);
        meter.finish();
        let seen = seen.into_inner();
        assert_eq!(seen.first(), Some(&0));
        assert_eq!(seen.last(), Some(&100));
        assert!(seen.windows(2).all(|pair| pair[0] <= pair[1]));
        // Resuming after pause re-emits the current percentage (50) immediately.
        assert_eq!(seen.iter().filter(|&&p| p == 50).count(), 2);

        // Throttled meter still guarantees 0% on start and 100% on finish.
        let throttled = std::cell::RefCell::new(Vec::<u8>::new());
        let record_throttled = |percent| throttled.borrow_mut().push(percent);
        let mut slow = ExtractMeter::new(100, Duration::from_secs(60), &record_throttled);
        slow.begin_archive();
        slow.advance(50, 100);
        slow.finish();
        assert_eq!(throttled.into_inner(), vec![0, 100]);

        // Zero-total meter is a safe no-op.
        let empty = std::cell::RefCell::new(Vec::<u8>::new());
        let record_empty = |percent| empty.borrow_mut().push(percent);
        let mut zero = ExtractMeter::new(0, Duration::ZERO, &record_empty);
        zero.begin_archive();
        zero.advance(10, 10);
        zero.finish();
        assert!(empty.into_inner().is_empty());
        Ok(())
    }

    #[test]
    fn pending_components_tracks_fresh_incremental_and_reformatted_manifests() -> Result<()> {
        let root = tempfile::tempdir()?;
        let make = |plugin_hash: char| {
            serde_json::json!({
                "format": 1,
                "components": {
                    "toolchains": { "sha256": "e".repeat(64), "paths": ["toolchains"] },
                    "base": { "sha256": "a".repeat(64), "paths": ["node_modules"] },
                    "config": { "sha256": "b".repeat(64), "paths": [WEB_PATCH] },
                    "wingmate-web": {
                        "sha256": plugin_hash.to_string().repeat(64),
                        "paths": ["plugins/wingmate-web"]
                    }
                }
            })
            .to_string()
        };
        let first = make('c');
        let second = make('d');
        let first_manifest = Manifest::parse(&first)?;
        assert_eq!(
            pending_components(root.path(), &first, &first_manifest),
            vec!["base", "config", "wingmate-web"]
        );

        let destination = root.path().join(first_manifest.directory());
        fs::create_dir_all(&destination)?;
        fs::write(destination.join(BASE_MARKER), first_manifest.base())?;
        fs::write(destination.join(INSTALLED), &first)?;
        assert!(pending_components(root.path(), &first, &first_manifest).is_empty());
        assert!(pending_components(root.path(), &format!("{first}\n"), &first_manifest).is_empty());

        let second_manifest = Manifest::parse(&second)?;
        assert_eq!(
            pending_components(root.path(), &second, &second_manifest),
            vec!["wingmate-web"]
        );
        Ok(())
    }
}

pub fn quiet(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    command
}

#[cfg(not(any(feature = "bundled-runtime", feature = "release-client")))]
pub fn node() -> Result<PathBuf> {
    Ok(probe_node(Path::new("node"), false)?.path)
}

#[derive(serde::Serialize)]
pub(crate) struct NodeInfo {
    pub(crate) path: PathBuf,
    version: String,
    arch: String,
}

pub(crate) fn check_node(program: &Path) -> Result<NodeInfo> {
    probe_node(program, true)
}

fn probe_node(program: &Path, enforce_dsh_version: bool) -> Result<NodeInfo> {
    let mut command = Command::new(program);
    quiet(&mut command);
    let output = command
        .args([
            "-p",
            "JSON.stringify({version:process.versions.node,path:process.execPath,arch:process.arch})",
        ])
        .env_remove("NODE_OPTIONS")
        .output()
        .with_context(|| format!("无法运行 Node.js：{}", program.display()))?;
    anyhow::ensure!(
        output.status.success(),
        "Node.js 检查失败：{}",
        program.display()
    );
    let value: serde_json::Value = serde_json::from_slice(&output.stdout)?;
    #[cfg(any(feature = "bundled-runtime", feature = "release-client"))]
    anyhow::ensure!(
        value["arch"].as_str() == Some(env!("WINGMATE_NODE_ARCH")),
        "需要与发行包匹配的 Node.js {} 架构，当前为 {}",
        env!("WINGMATE_NODE_ARCH"),
        value["arch"]
    );
    let version = value["version"].as_str().context("Node 未返回版本")?;
    if enforce_dsh_version {
        let parsed = semver::Version::parse(version)?;
        anyhow::ensure!(
            supports_node(&parsed),
            "需要 Node.js ^24.22.3 或 >=26.13.1，当前 {version}"
        );
    }
    Ok(NodeInfo {
        path: PathBuf::from(value["path"].as_str().context("Node 未返回路径")?),
        version: version.to_owned(),
        arch: value["arch"]
            .as_str()
            .context("Node 未返回架构")?
            .to_owned(),
    })
}

fn supports_node(version: &semver::Version) -> bool {
    semver::VersionReq::parse("^24.22.3")
        .unwrap()
        .matches(version)
        || semver::VersionReq::parse(">=26.13.1")
            .unwrap()
            .matches(version)
}

#[test]
fn node_versions_follow_dsh_engines() {
    for (version, expected) in [
        ("24.22.2", false),
        ("24.22.3", true),
        ("24.24.0", true),
        ("25.0.0", false),
        ("26.13.0", false),
        ("26.13.1", true),
        ("27.0.0", true),
    ] {
        assert_eq!(
            supports_node(&version.parse().unwrap()),
            expected,
            "{version}"
        );
    }
}
