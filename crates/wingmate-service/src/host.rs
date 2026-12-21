//! 同一用户的本机管理端点；运行资源由发行入口准备。
use crate::engine::{self, Snapshot};
use crate::gateway;
pub use crate::gateway::{Command as ShareCommand, ShareStatus};
pub use crate::tunnel::Mode as TunnelMode;
use anyhow::{Context, Result};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::Read,
    net::SocketAddrV4,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, UNIX_EPOCH},
};

const PRODUCT: &str = "wingmate-service";
const PROTOCOL: u32 = 1;
pub const WEB_PORTS: &[u16] = &[8746, 8747, 8748];
pub const DEV_WEB_PORTS: &[u16] = &[8749];

#[derive(Clone, Serialize, Deserialize)]
pub struct Endpoint {
    pub product: String,
    pub protocol: u32,
    pub instance: String,
    pub pid: u32,
    pub revision: String,
    pub port: u16,
    pub token: String,
}

#[derive(Serialize, Deserialize)]
pub struct Status {
    pub product: String,
    pub protocol: u32,
    pub instance: String,
    pub pid: u32,
    pub revision: String,
    pub business: Option<Snapshot>,
    pub web_address: Option<SocketAddrV4>,
}

#[derive(Serialize, Deserialize)]
pub struct Request {
    pub action: String,
    pub expected_instance: Option<String>,
}

pub fn try_lock(home: &Path) -> Result<Option<File>> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(home.join("host.lock"))?;
    match file.try_lock_exclusive() {
        Ok(()) => Ok(Some(file)),
        Err(error)
            if error.kind() == std::io::ErrorKind::WouldBlock
                || error.raw_os_error() == fs2::lock_contended_error().raw_os_error() =>
        {
            Ok(None)
        }
        Err(error) => Err(error.into()),
    }
}

pub fn endpoint(home: &Path) -> Result<Option<Endpoint>> {
    if try_lock(home)?.is_some() {
        return Ok(None);
    }
    let endpoint: Endpoint =
        serde_json::from_slice(&fs::read(home.join("host.json")).context("管理服务尚未就绪")?)?;
    anyhow::ensure!(
        endpoint.product == PRODUCT
            && endpoint.protocol == PROTOCOL
            && endpoint.port != 0
            && !endpoint.token.is_empty()
            && !endpoint.instance.is_empty(),
        "管理服务身份或协议不匹配"
    );
    Ok(Some(endpoint))
}

pub fn call(endpoint: &Endpoint, action: &str, expected_instance: Option<&str>) -> Result<Status> {
    let state: Status = call_local(
        endpoint,
        "/rpc",
        &Request {
            action: action.into(),
            expected_instance: expected_instance.map(str::to_owned),
        },
    )?;
    anyhow::ensure!(
        state.product == endpoint.product
            && state.protocol == endpoint.protocol
            && state.instance == endpoint.instance
            && state.pid == endpoint.pid
            && state.revision == endpoint.revision,
        "管理服务身份检查失败"
    );
    Ok(state)
}

pub fn share(endpoint: &Endpoint, command: &ShareCommand) -> Result<ShareStatus> {
    call_local(endpoint, "/share", command)
}

pub fn desktop_ticket(endpoint: &Endpoint, instance: &str) -> Result<String> {
    #[derive(serde::Deserialize)]
    struct Ticket {
        pairing_url: Option<String>,
    }
    let reply: Ticket = call_local(
        endpoint,
        "/share",
        &ShareCommand::DesktopSession {
            instance: instance.into(),
        },
    )?;
    reply.pairing_url.context("管理服务未提供桌面连接凭据")
}

fn call_local<T: serde::de::DeserializeOwned>(
    endpoint: &Endpoint,
    path: &str,
    body: &impl Serialize,
) -> Result<T> {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    let client = match CLIENT.get() {
        Some(client) => client,
        None => {
            let client = reqwest::blocking::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(180))
                .build()?;
            CLIENT.get_or_init(|| client)
        }
    };
    let response = client
        .post(format!("http://127.0.0.1:{}{path}", endpoint.port))
        .bearer_auth(&endpoint.token)
        .header("X-Wingmate-Instance", &endpoint.instance)
        .json(body)
        .send()?;
    let status = response.status();
    if !status.is_success() {
        let message = response.text()?;
        anyhow::ensure!(
            !message.trim().is_empty(),
            "管理服务请求失败（HTTP {status}）"
        );
        anyhow::bail!("{message}");
    }
    Ok(response.json()?)
}

pub fn revision(executable: &Path) -> Result<String> {
    let mut digest = Sha256::new();
    std::io::copy(&mut File::open(executable)?, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}

#[derive(Serialize, Deserialize)]
struct RevisionCache {
    len: u64,
    modified_secs: u64,
    modified_nanos: u32,
    revision: String,
}

fn revision_cache_path(executable: &Path) -> Option<PathBuf> {
    let stem = executable.file_stem()?.to_string_lossy();
    Some(executable.parent()?.join(format!("{stem}.meta")))
}

fn file_stamp(metadata: &fs::Metadata) -> Option<(u64, u64, u32)> {
    let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some((metadata.len(), modified.as_secs(), modified.subsec_nanos()))
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn write_revision_cache(executable: &Path, digest: &str) {
    if !is_sha256_hex(digest) {
        return;
    }
    let Some(cache_path) = revision_cache_path(executable) else {
        return;
    };
    let Ok(metadata) = fs::metadata(executable) else {
        return;
    };
    let Some((len, modified_secs, modified_nanos)) = file_stamp(&metadata) else {
        return;
    };
    let _ = publish(
        &cache_path,
        &RevisionCache {
            len,
            modified_secs,
            modified_nanos,
            revision: digest.to_owned(),
        },
    );
}

pub fn cached_revision(executable: &Path) -> Result<String> {
    let metadata = fs::metadata(executable)?;
    if let (Some(cache_path), Some((len, modified_secs, modified_nanos))) =
        (revision_cache_path(executable), file_stamp(&metadata))
    {
        if let Ok(bytes) = fs::read(&cache_path) {
            if let Ok(cached) = serde_json::from_slice::<RevisionCache>(&bytes) {
                if cached.len == len
                    && cached.modified_secs == modified_secs
                    && cached.modified_nanos == modified_nanos
                    && is_sha256_hex(&cached.revision)
                {
                    return Ok(cached.revision);
                }
            }
        }
    }
    let digest = revision(executable)?;
    write_revision_cache(executable, &digest);
    Ok(digest)
}

pub fn publish(path: &Path, value: &impl Serialize) -> Result<()> {
    use std::io::Write;
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    file.write_all(&serde_json::to_vec(value)?)?;
    file.persist(path)?;
    Ok(())
}

fn persistent_id(home: &Path, name: &str) -> Result<uuid::Uuid> {
    use std::io::{ErrorKind, Write};
    let path = home.join(name);
    match fs::read(&path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let id = uuid::Uuid::new_v4();
            let mut file = tempfile::NamedTempFile::new_in(home)?;
            file.write_all(&serde_json::to_vec(&id)?)?;
            match file.persist_noclobber(&path) {
                Ok(_) => Ok(id),
                Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
                    Ok(serde_json::from_slice(&fs::read(&path)?)?)
                }
                Err(error) => Err(error.into()),
            }
        }
        Err(error) => Err(error.into()),
    }
}

/// A desktop installation presents a different proof to each managed host.
pub fn desktop_device_proof(home: &Path, host_id: uuid::Uuid) -> Result<uuid::Uuid> {
    let secret = persistent_id(home, "desktop-identity.json").context("无法读取桌面客户端身份")?;
    let digest = Sha256::digest(format!("{secret}\n{host_id}"));
    Ok(uuid::Builder::from_random_bytes(digest[..16].try_into().unwrap()).into_uuid())
}

pub(super) fn paired_device_id(host_id: uuid::Uuid, proof: uuid::Uuid) -> uuid::Uuid {
    let mut hash = Sha256::new();
    hash.update(host_id.as_bytes());
    hash.update(proof.as_bytes());
    let hash = hash.finalize();
    uuid::Builder::from_random_bytes(hash[..16].try_into().unwrap()).into_uuid()
}

pub fn desktop_device_id(home: &Path, host_id: uuid::Uuid) -> Result<uuid::Uuid> {
    Ok(paired_device_id(
        host_id,
        desktop_device_proof(home, host_id)?,
    ))
}

pub(super) struct Manager {
    pub(super) home: PathBuf,
    pub(super) host_id: uuid::Uuid,
    endpoint: Endpoint,
    stopping: AtomicBool,
    mutations: Mutex<()>,
    #[cfg(target_os = "android")]
    android: Option<crate::android::Host>,
}

impl Manager {
    pub(super) fn host_name(&self) -> String {
        #[cfg(target_os = "android")]
        if let Some(host) = &self.android {
            return host.name.clone();
        }
        hostname::get()
            .ok()
            .map(|name| {
                name.to_string_lossy()
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(72)
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(super) fn network_interfaces(&self) -> std::io::Result<Vec<crate::network::Interface>> {
        #[cfg(target_os = "android")]
        return Ok(self
            .android
            .as_ref()
            .map_or_else(Vec::new, |host| host.interfaces.lock().unwrap().clone()));
        #[cfg(not(target_os = "android"))]
        return crate::network::interfaces();
    }

    pub(super) fn business_status(&self) -> Result<Option<engine::Snapshot>> {
        #[cfg(target_os = "android")]
        if let Some(host) = &self.android {
            return Ok(Some(host.business.clone()));
        }
        engine::status(&self.home)
    }

    #[cfg(target_os = "android")]
    pub(super) fn for_android(home: PathBuf, android: crate::android::Host) -> Result<Self> {
        fs::create_dir_all(&home)?;
        Ok(Self {
            host_id: persistent_id(&home, "host-id.json").context("无法读取主机 ID")?,
            home,
            endpoint: Endpoint {
                product: PRODUCT.into(),
                protocol: PROTOCOL,
                instance: uuid::Uuid::new_v4().to_string(),
                pid: std::process::id(),
                revision: env!("CARGO_PKG_VERSION").into(),
                port: 0,
                token: String::new(),
            },
            stopping: AtomicBool::new(false),
            mutations: Mutex::new(()),
            android: Some(android),
        })
    }

    #[cfg(target_os = "android")]
    pub(super) fn update_networks(&self, interfaces: Vec<crate::network::Interface>) {
        if let Some(host) = &self.android {
            *host.interfaces.lock().unwrap() = interfaces;
        }
    }

    pub(super) fn execute(&self, command: Request) -> Result<Status> {
        #[cfg(target_os = "android")]
        anyhow::ensure!(
            self.android.is_none() || command.action == "status",
            "请在手机上管理本机引擎"
        );
        let home = &self.home;
        if command.action != "status" {
            let _mutation = self
                .mutations
                .try_lock()
                .map_err(|_| anyhow::anyhow!("后台操作正在进行，请稍后重试"))?;
            anyhow::ensure!(!self.stopping.load(Ordering::Acquire), "管理服务正在退出");
            match command.action.as_str() {
                "start" => {
                    engine::start(home)?;
                }
                "stop" => match command.expected_instance.as_deref() {
                    Some(instance) => engine::stop_instance(home, instance)?,
                    None => engine::stop(home)?,
                },
                "restart" => match command.expected_instance.as_deref() {
                    Some(instance) => {
                        engine::restart_instance_with_progress(home, instance, |_| {}, |_| {})?;
                    }
                    None => {
                        engine::restart(home)?;
                    }
                },
                "shutdown" => {
                    let _operation = engine::operation_lock(home)?;
                    anyhow::ensure!(
                        engine::status(home)?.is_none(),
                        "请先停止业务后台，再退出管理服务"
                    );
                    self.stopping.store(true, Ordering::Release);
                }
                _ => anyhow::bail!("未知管理操作"),
            }
        }
        Ok(Status {
            product: self.endpoint.product.clone(),
            protocol: PROTOCOL,
            instance: self.endpoint.instance.clone(),
            pid: self.endpoint.pid,
            revision: self.endpoint.revision.clone(),
            business: self.business_status()?,
            web_address: None,
        })
    }
}

pub fn run(home: &Path, ports: &'static [u16]) -> Result<()> {
    fs::create_dir_all(home)?;
    let _owner = try_lock(home)?.context("管理服务已经运行")?;
    let host_id = persistent_id(home, "host-id.json").context("无法读取主机 ID")?;
    let server =
        Arc::new(tiny_http::Server::http("127.0.0.1:0").map_err(|e| anyhow::anyhow!("{e}"))?);
    let endpoint = Endpoint {
        product: PRODUCT.into(),
        protocol: PROTOCOL,
        instance: uuid::Uuid::new_v4().to_string(),
        pid: std::process::id(),
        revision: cached_revision(&std::env::current_exe()?)?,
        port: server.server_addr().to_ip().unwrap().port(),
        token: uuid::Uuid::new_v4().to_string(),
    };
    let manager = Arc::new(Manager {
        home: home.to_owned(),
        host_id,
        endpoint,
        stopping: AtomicBool::new(false),
        mutations: Mutex::new(()),
        #[cfg(target_os = "android")]
        android: None,
    });
    let (gateway, _web_runtime) = gateway::Control::new(manager.clone(), ports)?;
    let mut workers = Vec::new();
    for _ in 0..4 {
        let (server, manager, gateway) = (server.clone(), manager.clone(), gateway.clone());
        workers.push(std::thread::spawn(move || -> Result<()> {
            let endpoint = &manager.endpoint;
            while !manager.stopping.load(Ordering::Acquire) {
                let Some(mut request) = server.recv_timeout(Duration::from_millis(200))? else {
                    continue;
                };
                let authorized = |name: &'static str, value: &str| {
                    request
                        .headers()
                        .iter()
                        .any(|header| header.field.equiv(name) && header.value.as_str() == value)
                };
                let share = request.url() == "/share";
                let code = if request.method() != &tiny_http::Method::Post
                    || (!share && request.url() != "/rpc")
                {
                    404
                } else if !authorized("Authorization", &format!("Bearer {}", endpoint.token))
                    || !authorized("X-Wingmate-Instance", &endpoint.instance)
                {
                    401
                } else if !request
                    .body_length()
                    .is_some_and(|length| length > 0 && length <= 4096)
                {
                    400
                } else {
                    200
                };
                if code != 200 {
                    let _ = request.respond(tiny_http::Response::empty(code));
                    continue;
                }
                let result = (|| -> Result<String> {
                    let mut body = String::new();
                    request.as_reader().take(4097).read_to_string(&mut body)?;
                    if share {
                        let state = gateway.call(serde_json::from_str(&body)?)?;
                        return Ok(serde_json::to_string(&state)?);
                    }
                    let mut state = manager.execute(serde_json::from_str(&body)?)?;
                    state.web_address = gateway.local_address();
                    Ok(serde_json::to_string(&state)?)
                })();
                let (code, body) = match result {
                    Ok(body) => (200, body),
                    Err(error) => (409, format!("{error:#}")),
                };
                let _ = request.respond(
                    tiny_http::Response::from_string(body)
                        .with_status_code(code)
                        .with_header(
                            tiny_http::Header::from_bytes("Content-Type", "application/json")
                                .unwrap(),
                        ),
                );
            }
            Ok(())
        }));
    }
    publish(&home.join("host.json"), &manager.endpoint)?;
    for worker in workers {
        worker
            .join()
            .map_err(|_| anyhow::anyhow!("管理服务工作线程退出"))??;
    }
    fs::remove_file(home.join("host.json"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_revision_reuses_sidecar_and_invalidates_on_change() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let binary = dir.path().join("wingmate-desktop.exe");
        fs::write(&binary, b"first-version")?;
        let first = cached_revision(&binary)?;
        assert_eq!(first, revision(&binary)?);

        let meta = revision_cache_path(&binary).unwrap();
        assert!(meta.is_file());
        assert_eq!(cached_revision(&binary)?, first);

        // 损坏侧车文件时应自动回退全量哈希并修复缓存。
        fs::write(&meta, b"{not-json")?;
        assert_eq!(cached_revision(&binary)?, first);

        // 文件内容和长度变化时必须失效缓存并重新计算。
        fs::write(&binary, b"second-version-longer")?;
        let second = cached_revision(&binary)?;
        assert_eq!(second, revision(&binary)?);
        assert_ne!(second, first);
        Ok(())
    }
}
