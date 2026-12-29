//! 已安装业务运行时的管理与本机管理协议；不携带或释放发行资源。
#[cfg(target_os = "android")]
mod android;
pub mod engine;
pub mod errors;
mod gateway;
pub mod host;
mod network;
pub mod oauth;
mod process;
pub mod runtime;
mod tunnel;
pub mod update;
