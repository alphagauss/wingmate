#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) mod unix;
#[cfg(windows)]
mod windows;

pub const SUPPORTED: bool =
    cfg!(any(windows, target_os = "macos", target_os = "linux")) && !crate::IS_DEV;

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
use super::optional;
pub use super::Status;

pub fn configure(enabled: Option<bool>) -> anyhow::Result<Status> {
    anyhow::ensure!(SUPPORTED, "登录启动仅适用于支持此功能的发行版");
    #[cfg(windows)]
    return windows::configure(&super::executable()?, enabled);
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    return unix::configure(&super::executable()?, enabled);
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = enabled;
        anyhow::bail!("此平台不支持登录启动")
    }
}
