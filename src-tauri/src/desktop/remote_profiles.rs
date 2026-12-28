use super::{connection_panel, remote, remote_ssh::Target, Desktop};
use anyhow::{ensure, Context, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    credential: Option<Uuid>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SshSummary {
    id: String,
    label: String,
    target: Target,
    has_credential: bool,
}

fn ssh_profiles(home: &Path) -> Result<Vec<SshProfile>> {
    read(&home.join(SSH))
}

fn credential_entry(home: &Path, id: Uuid) -> Result<keyring::Entry> {
    let account = format!("{:x}", Sha256::digest(format!("{}\n{id}", home.display())));
    Ok(keyring::Entry::new("Wingmate SSH", &account)?)
}

fn remove_credential(home: &Path, id: Uuid) -> Result<()> {
    match credential_entry(home, id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(error).context("无法删除系统凭据库中的 SSH 凭据"),
    }
}

fn clean_credential(home: &Path, id: Uuid) {
    if let Err(error) = remove_credential(home, id) {
        eprintln!("{error:#}");
    }
}

#[derive(Deserialize, Serialize)]
pub(super) struct WslProfile {
    pub distro: String,
    pub executable: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Profiles {
    ssh: Vec<SshSummary>,
    wsl: Option<WslProfile>,
}

impl Profiles {
    pub(super) fn read(home: &Path) -> Result<Self> {
        Ok(Self {
            ssh: ssh_profiles(home)?
                .into_iter()
                .map(|profile| SshSummary {
                    id: profile.id,
                    label: profile.label,
                    target: profile.target,
                    has_credential: profile.credential.is_some(),
                })
                .collect(),
            wsl: read(&home.join(WSL))?,
        })
    }
}

pub(super) async fn ssh_target(
    desktop: &Desktop,
    id: String,
) -> Result<(Target, Option<Uuid>), String> {
    let home = desktop.home.clone();
    blocking(move || {
        let profile = ssh_profiles(&home)?
            .into_iter()
            .find(|profile| profile.id == id)
            .context("此 SSH 主机已删除，请重新选择")?;
        Ok((profile.target, profile.credential))
    })
    .await
}

pub(super) async fn ssh_credential(desktop: &Desktop, id: Uuid) -> Result<Option<String>, String> {
    let home = desktop.home.clone();
    blocking(move || match credential_entry(&home, id)?.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error).context("无法读取系统凭据库中的 SSH 凭据"),
    })
    .await
}

async fn blocking<T: Send + 'static>(
    action: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("无法处理连接记录：{error:#}"))
}

use wingmate_launcher::errors::ErrorInfo;

#[tauri::command]
pub(super) async fn transport_profiles(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    instance: Option<String>,
) -> Result<Profiles, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    let home = desktop.home.clone();
    Ok(blocking(move || Profiles::read(&home)).await?)
}

#[tauri::command]
pub(super) async fn save_ssh_profile(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    id: String,
    label: String,
    mut target: Target,
    instance: Option<String>,
) -> Result<Profiles, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    target
        .validate()
        .map_err(|error| ErrorInfo::new("validation_error", &error.to_string()))?;
    let home = desktop.home.clone();
    let updated = blocking(move || {
        let label = label.trim().to_owned();
        ensure!(
            label.chars().count() <= 60 && !label.chars().any(char::is_control),
            "请输入有效的备注"
        );
        let mut destination_changed = false;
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
            if !record.target.same_auth(&target) {
                if let Some(id) = record.credential.take() {
                    remove_credential(&home, id)?;
                }
            }
            destination_changed = !record.target.same_account(&target)
                || record.target.executable != target.executable;
            record.label = label;
            record.target = target;
            Ok(())
        })?;
        if destination_changed {
            remote::remove_transport(&home, &id)?;
        }
        Profiles::read(&home)
    })
    .await?;
    connection_panel::records_changed(&webview, &desktop);
    Ok(updated)
}

#[tauri::command]
pub(super) async fn delete_ssh_profile(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    id: String,
    instance: Option<String>,
) -> Result<Profiles, ErrorInfo> {
    remote::authorized(&webview, &desktop, instance.as_deref())?;
    let home = desktop.home.clone();
    let updated = blocking(move || {
        update(&home, SSH, |records: &mut Vec<SshProfile>| {
            if let Some(index) = records.iter().position(|record| record.id == id) {
                if let Some(credential) = records[index].credential {
                    remove_credential(&home, credential)?;
                }
                records.remove(index);
            }
            Ok(())
        })?;
        remote::remove_transport(&home, &id)?;
        Profiles::read(&home)
    })
    .await?;
    connection_panel::records_changed(&webview, &desktop);
    Ok(updated)
}

fn record_ssh(
    home: &Path,
    target: Target,
    profile_id: Option<&str>,
    secret: Option<&str>,
    remember_secret: bool,
    installed: bool,
) -> Result<Vec<SshProfile>> {
    let mut created = None;
    let mut obsolete = Vec::new();
    let mut evicted = Vec::new();
    let requested_executable = if installed {
        target.executable.clone()
    } else {
        None
    };
    let result = update(home, SSH, |records: &mut Vec<SshProfile>| {
        let mut record = if let Some(id) = profile_id {
            let index = records
                .iter()
                .position(|record| record.id == id)
                .context("此 SSH 主机已删除，请重新选择")?;
            ensure!(
                records[index].target.same_auth(&target),
                "SSH 主机的认证信息已更改，请重新选择"
            );
            records.remove(index)
        } else if let Some(index) = records
            .iter()
            .position(|record| record.target.same_account(&target))
        {
            let mut record = records.remove(index);
            if !record.target.same_auth(&target) {
                obsolete.extend(record.credential.take());
            }
            record.target = target;
            record
        } else {
            SshProfile {
                id: Uuid::new_v4().to_string(),
                label: String::new(),
                target,
                credential: None,
            }
        };
        if installed && record.target.executable == requested_executable {
            record.target.executable = None;
        }
        if let Some(secret) = secret {
            let credential = if remember_secret && !secret.is_empty() {
                let id = Uuid::new_v4();
                credential_entry(home, id)?
                    .set_password(secret)
                    .context("无法保存 SSH 凭据，可取消勾选保存后重试")?;
                created = Some(id);
                Some(id)
            } else {
                None
            };
            obsolete.extend(record.credential);
            record.credential = credential;
        }
        records.insert(0, record);
        if records.len() > MAX_SSH {
            for record in records.drain(MAX_SSH..) {
                obsolete.extend(record.credential);
                evicted.push(record.id);
            }
        }
        Ok(())
    });
    if result.is_ok() {
        for id in obsolete {
            clean_credential(home, id);
        }
        for id in evicted {
            if let Err(error) = remote::remove_transport(home, &id) {
                eprintln!("无法移除已淘汰的 SSH 入口：{error:#}");
            }
        }
    } else if let Some(id) = created {
        clean_credential(home, id);
    }
    result
}

pub(super) async fn remember_ssh(
    desktop: &Desktop,
    target: Target,
    profile_id: Option<String>,
    secret: Option<String>,
    remember_secret: bool,
    installed: bool,
) -> Result<String, String> {
    let home = desktop.home.clone();
    blocking(move || {
        record_ssh(
            &home,
            target,
            profile_id.as_deref(),
            secret.as_deref(),
            remember_secret,
            installed,
        )
        .map(|profiles| profiles[0].id.clone())
    })
    .await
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

pub(super) async fn clear_wsl_executable(desktop: &Desktop, distro: String) {
    let home = desktop.home.clone();
    if let Err(error) = blocking(move || {
        update(&home, WSL, |stored: &mut Option<WslProfile>| {
            if let Some(profile) = stored.as_mut() {
                if profile.distro == distro {
                    profile.executable = None;
                }
            }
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
                "host": host, "port": port, "username": user, "auth": "password"
            }))?;
            target.validate()?;
            Ok(target)
        };
        let record = |target| record_ssh(home.path(), target, None, None, false, false);
        let first = record(target("[0:0:0:0:0:0:0:1]", "me", 22)?)?;
        record(target("::1", "other", 22)?)?;
        record(target("::1", "me", 2222)?)?;
        let records = record(target("::1", "me", 22)?)?;
        assert_eq!(records.len(), 3);
        assert_eq!(records[0].id, first[0].id);
        assert_eq!(records[0].target.display_address(), "me@[::1]:22");
        Ok(())
    }
}
