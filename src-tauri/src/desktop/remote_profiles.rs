use super::{connection_panel, remote_ssh::Target, Desktop};
use anyhow::{ensure, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{fs, io::Write, path::Path, sync::Arc};
use tauri::{State, Webview};
use uuid::Uuid;

const SSH: &str = "recent-ssh.json";
const WSL: &str = "recent-wsl.json";
const MAX_SSH: usize = 20;

pub(super) fn read<T: Default + DeserializeOwned>(path: &Path) -> Result<T> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn update<T>(
    home: &Path,
    name: &str,
    change: impl FnOnce(&mut T) -> Result<()>,
) -> Result<T>
where
    T: Default + DeserializeOwned + Serialize,
{
    fs::create_dir_all(home)?;
    let path = home.join(name);
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))?;
    fs2::FileExt::lock_exclusive(&lock)?;
    let mut records = read(&path)?;
    change(&mut records)?;
    let mut file = tempfile::NamedTempFile::new_in(home)?;
    file.write_all(&serde_json::to_vec(&records)?)?;
    file.persist(path)?;
    Ok(records)
}

#[derive(Deserialize, Serialize)]
struct SshProfile {
    id: String,
    label: String,
    target: Target,
}

#[derive(Deserialize, Serialize)]
pub(super) struct WslProfile {
    pub distro: String,
    pub executable: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Profiles {
    ssh: Vec<SshProfile>,
    wsl: Option<WslProfile>,
}

impl Profiles {
    fn read(home: &Path) -> Result<Self> {
        Ok(Self {
            ssh: read(&home.join(SSH))?,
            wsl: read(&home.join(WSL))?,
        })
    }
}

async fn blocking<T: Send + 'static>(
    action: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("无法处理连接记录：{error:#}"))
}

#[tauri::command]
pub(super) async fn transport_profiles(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
) -> Result<Profiles, String> {
    connection_panel::local_panel(&webview, &desktop)?;
    let home = desktop.home.clone();
    blocking(move || Profiles::read(&home)).await
}

#[tauri::command]
pub(super) async fn save_ssh_profile(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    id: String,
    label: String,
    mut target: Target,
) -> Result<Profiles, String> {
    connection_panel::local_panel(&webview, &desktop)?;
    target.validate().map_err(|error| error.to_string())?;
    let home = desktop.home.clone();
    blocking(move || {
        let label = label.trim().to_owned();
        ensure!(
            label.chars().count() <= 60 && !label.chars().any(char::is_control),
            "请输入有效的备注"
        );
        update(&home, SSH, |records: &mut Vec<SshProfile>| {
            ensure!(
                !records
                    .iter()
                    .any(|record| record.id != id && record.target.same_account(&target)),
                "该 SSH 账户已有连接记录"
            );
            let record = records
                .iter_mut()
                .find(|record| record.id == id)
                .ok_or_else(|| anyhow::anyhow!("此记录已删除，请重新选择"))?;
            record.label = label;
            record.target = target;
            Ok(())
        })?;
        Profiles::read(&home)
    })
    .await
}

#[tauri::command]
pub(super) async fn delete_ssh_profile(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    id: String,
) -> Result<Profiles, String> {
    connection_panel::local_panel(&webview, &desktop)?;
    let home = desktop.home.clone();
    blocking(move || {
        update(&home, SSH, |records: &mut Vec<SshProfile>| {
            records.retain(|record| record.id != id);
            Ok(())
        })?;
        Profiles::read(&home)
    })
    .await
}

fn record_ssh(home: &Path, target: Target) -> Result<Vec<SshProfile>> {
    update(home, SSH, |records: &mut Vec<SshProfile>| {
        let record = records
            .iter()
            .position(|record| record.target.same_account(&target))
            .map(|index| records.remove(index));
        let record = match record {
            Some(record) => SshProfile { target, ..record },
            None => SshProfile {
                id: Uuid::new_v4().to_string(),
                label: String::new(),
                target,
            },
        };
        records.insert(0, record);
        records.truncate(MAX_SSH);
        Ok(())
    })
}

pub(super) async fn remember_ssh(desktop: &Desktop, target: Target) {
    let home = desktop.home.clone();
    if let Err(error) = blocking(move || record_ssh(&home, target).map(drop)).await {
        eprintln!("{error}");
    }
}

pub(super) async fn remember_wsl(desktop: &Desktop, profile: WslProfile) {
    let home = desktop.home.clone();
    if let Err(error) = blocking(move || {
        update(&home, WSL, |stored| {
            *stored = Some(profile);
            Ok(())
        })
        .map(drop)
    })
    .await
    {
        eprintln!("{error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_ssh_uses_normalized_accounts_and_preserves_ids() -> Result<()> {
        let home = tempfile::tempdir()?;
        let target = |host: &str, user: &str, port: u16| -> Result<Target> {
            let mut target: Target = serde_json::from_value(serde_json::json!({
                "host": host, "port": port, "username": user, "auth": "agent"
            }))?;
            target.validate()?;
            Ok(target)
        };
        let first = record_ssh(home.path(), target("[0:0:0:0:0:0:0:1]", "me", 22)?)?;
        record_ssh(home.path(), target("::1", "other", 22)?)?;
        record_ssh(home.path(), target("::1", "me", 2222)?)?;
        let records = record_ssh(home.path(), target("::1", "me", 22)?)?;
        assert_eq!(records.len(), 3);
        assert_eq!(records[0].id, first[0].id);
        assert_eq!(records[0].target.display_address(), "me@[::1]:22");
        Ok(())
    }
}
