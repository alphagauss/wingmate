//! 发行可执行文件的校验和发布。调用方持有 bootstrap.lock。
use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;
use wingmate_service::host;
include!(concat!(env!("OUT_DIR"), "/binaries.rs"));

pub fn service_revision() -> Result<String> {
    if let Some((_, hash)) = SERVICE_ARCHIVE {
        Ok(hash.to_owned())
    } else {
        host::cached_revision(
            &Path::new(BINARY_DIRECTORY)
                .join(format!("wingmate-service{}", std::env::consts::EXE_SUFFIX)),
        )
        .context("管理服务尚未构建，请重新准备 Wingmate")
    }
}

pub(crate) struct PreparedBinary {
    pub revision: String,
    pub binary: PathBuf,
    replacement: Option<NamedTempFile>,
}

impl PreparedBinary {
    #[cfg(feature = "desktop")]
    pub fn replaces_file(&self) -> bool {
        self.replacement.is_some()
    }

    pub fn publish(self) -> Result<PathBuf> {
        if let Some(file) = self.replacement {
            file.persist(&self.binary)
                .map_err(|error| error.error)
                .with_context(|| format!("无法替换 {}", self.binary.display()))?;
            host::write_revision_cache(&self.binary, &self.revision);
        }
        Ok(self.binary)
    }
}

pub(crate) fn prepare(home: &Path, desktop: bool) -> Result<PreparedBinary> {
    let (name, embedded, parent) = if desktop {
        ("wingmate-desktop", DESKTOP_ARCHIVE, "desktops")
    } else {
        ("wingmate-service", SERVICE_ARCHIVE, "services")
    };
    let filename = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    let local_bytes;
    let (bytes, revision) = if let Some((compressed, hash)) = embedded {
        (compressed, hash.to_owned())
    } else {
        local_bytes = fs::read(Path::new(BINARY_DIRECTORY).join(&filename))
            .context("组件尚未构建，请重新准备 Wingmate")?;
        let hash = format!("{:x}", Sha256::digest(&local_bytes));
        (local_bytes.as_slice(), hash)
    };
    let parent = home.join(parent);
    fs::create_dir_all(&parent)?;
    anyhow::ensure!(
        parent.symlink_metadata()?.is_dir(),
        "组件根目录不是普通目录"
    );
    let binary = parent.join(filename);
    let mut prepared = PreparedBinary {
        binary,
        revision,
        replacement: None,
    };
    match prepared.binary.symlink_metadata() {
        Ok(metadata) => {
            anyhow::ensure!(metadata.is_file(), "组件路径不是普通文件");
            if host::cached_revision(&prepared.binary)? == prepared.revision {
                return Ok(prepared);
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }

    let mut stage = NamedTempFile::new_in(&parent)?;
    if embedded.is_some() {
        zstd::stream::copy_decode(bytes, stage.as_file_mut())
            .with_context(|| format!("解压 {name} 失败"))?;
    } else {
        stage.write_all(bytes)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        stage
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o755))?;
    }
    anyhow::ensure!(
        host::revision(stage.path())? == prepared.revision,
        "待安装的 {name} 指纹不匹配"
    );
    prepared.replacement = Some(stage);
    Ok(prepared)
}

fn lease_path(directory: &Path, pid: u32) -> PathBuf {
    directory.join(format!("{pid}.lock"))
}

#[cfg(target_os = "macos")]
pub fn is_app_bundle_executable(binary: &Path) -> bool {
    let Some(macos_dir) = binary
        .parent()
        .filter(|dir| dir.file_name() == Some("MacOS".as_ref()))
    else {
        return false;
    };
    let Some(contents_dir) = macos_dir
        .parent()
        .filter(|dir| dir.file_name() == Some("Contents".as_ref()))
    else {
        return false;
    };
    contents_dir.join("Info.plist").is_file()
        && contents_dir
            .parent()
            .and_then(|app_dir| app_dir.extension())
            .is_some_and(|ext| ext == "app")
}

pub fn desktop_lease(home: &Path) -> Result<Option<File>> {
    let binary = std::env::current_exe()?;
    let Some(directory) = binary.parent() else {
        return Ok(None);
    };
    let desktops = home.join("desktops");
    let in_desktops = desktops
        .canonicalize()
        .ok()
        .zip(directory.canonicalize().ok())
        .is_some_and(|(root, current)| current == root);
    #[cfg(target_os = "macos")]
    let managed = in_desktops || (!crate::IS_DEV && is_app_bundle_executable(&binary));
    #[cfg(not(target_os = "macos"))]
    let managed = in_desktops;
    if !managed {
        return Ok(None);
    }
    fs::create_dir_all(&desktops)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lease_path(&desktops, std::process::id()))?;
    fs2::FileExt::lock_exclusive(&lock)?;
    Ok(Some(lock))
}

#[cfg(feature = "desktop")]
pub(crate) fn desktop_pids(home: &Path) -> Result<Vec<u32>> {
    let mut pids = Vec::new();
    let entries = match fs::read_dir(home.join("desktops")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(pids),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if path.extension().is_none_or(|value| value != "lock") || !entry.file_type()?.is_file() {
            continue;
        }
        if let Some(pid) = path
            .file_stem()
            .and_then(|value| value.to_str())
            .and_then(|value| value.parse::<u32>().ok())
        {
            if locked(&path)? {
                pids.push(pid);
            } else {
                fs::remove_file(path)?;
            }
        }
    }
    Ok(pids)
}

pub fn desktop_reopen_requested(home: &Path) -> Result<bool> {
    locked(&home.join("desktops/reopen.lock"))
}

#[cfg(feature = "desktop")]
pub(crate) fn desktop_reopen_lock(home: &Path) -> Result<File> {
    let desktops = home.join("desktops");
    fs::create_dir_all(&desktops)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(desktops.join("reopen.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).context("桌面正在重开")?;
    Ok(lock)
}

#[cfg(feature = "desktop")]
pub(crate) fn desktop_ready(home: &Path, pid: u32) -> Result<bool> {
    locked(&lease_path(&home.join("desktops"), pid))
}

fn locked(path: &Path) -> Result<bool> {
    let file = match OpenOptions::new().read(true).write(true).open(path) {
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

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::is_app_bundle_executable;
    use std::fs;

    #[test]
    fn recognizes_executables_inside_a_valid_macos_app_bundle() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let macos = dir.path().join("Wingmate.app/Contents/MacOS");
        fs::create_dir_all(&macos)?;
        let binary = macos.join("wingmate-desktop");
        fs::write(&binary, b"")?;

        assert!(!is_app_bundle_executable(&binary));
        fs::write(dir.path().join("Wingmate.app/Contents/Info.plist"), b"")?;
        assert!(is_app_bundle_executable(&binary));

        let standalone = dir.path().join("wingmate-desktop");
        fs::write(&standalone, b"")?;
        assert!(!is_app_bundle_executable(&standalone));
        Ok(())
    }
}
