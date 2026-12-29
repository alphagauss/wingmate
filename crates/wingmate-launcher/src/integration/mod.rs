//! 本机发行入口的命令与登录启动集成，与 GUI 无关。
pub mod dsh_command;
pub mod login_startup;
pub mod protocol;
pub fn executable() -> anyhow::Result<std::path::PathBuf> {
    Ok(match std::env::var_os("WINGMATE_LAUNCHER") {
        Some(path) => path.into(),
        None => std::env::current_exe()?,
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    registered: bool,
    enabled: bool,
    needs_update: bool,
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn optional<T>(result: std::io::Result<T>) -> std::io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}
