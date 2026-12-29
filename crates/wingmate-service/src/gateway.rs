//! Serve the managed DSH Web through local, LAN and public listeners.
mod oauth;
mod password;
mod proxy;
mod routes;

use crate::{engine, errors::ErrorInfo, host, network, tunnel};
use anyhow::{Context, Result};
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header,
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    convert::Infallible,
    fs, io,
    net::{IpAddr, Ipv4Addr, SocketAddrV4},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

type Body = UnsyncBoxBody<Bytes, anyhow::Error>;
const SESSION_AGE: u64 = 30 * 24 * 60 * 60;
const PAIR_AGE: Duration = Duration::from_secs(300);
const EXCHANGE_CHALLENGE_AGE: Duration = Duration::from_secs(30);
const LONG_INVITE_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const SHORT_CODE_MAX_FAILURES: u8 = 5;
const PAIR_PAGE: &str = include_str!("gateway/pair.html");

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Command {
    Status,
    Enable {
        address: Option<Ipv4Addr>,
    },
    Disable,
    Pair,
    PairLocal,
    LanPasswordSet {
        password: String,
        recoverable: bool,
    },
    LanPasswordReveal,
    LanPasswordDisable,
    DesktopSession {
        instance: String,
    },
    Revoke {
        device_id: Uuid,
    },
    TunnelConfigure {
        hostname: String,
        token: Option<String>,
    },
    TunnelStart {
        mode: tunnel::Mode,
    },
    TunnelStop,
    TunnelPair {
        #[serde(default)]
        long_lived: bool,
    },
    TunnelRevoke,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum WebShareCommand {
    Status,
    Enable {
        #[serde(default)]
        address: Option<Ipv4Addr>,
    },
    Disable,
    Pair,
    LanPasswordSet {
        password: String,
    },
    LanPasswordDisable,
    TunnelConfigure {
        hostname: String,
        token: Option<String>,
    },
    TunnelStart {
        mode: tunnel::Mode,
    },
    TunnelStop,
    TunnelPair {
        #[serde(default)]
        long_lived: bool,
    },
    TunnelRevoke,
    Revoke {
        device_id: Uuid,
    },
    LinkDevice {
        code: Option<Uuid>,
    },
}

#[derive(Serialize, Deserialize)]
pub struct ShareStatus {
    pub host_id: Uuid,
    pub host_name: String,
    pub address: Option<SocketAddrV4>,
    pub local_address: Option<SocketAddrV4>,
    pub web_error: Option<String>,
    pub suggested_address: Option<Ipv4Addr>,
    #[serde(default)]
    pub lan_addresses: Vec<SocketAddrV4>,
    #[serde(default)]
    pub lan_endpoints: Vec<LanEndpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_enabled: Option<bool>,
    pub pairing_url: Option<String>,
    #[serde(default)]
    pub pairing_urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pairings: Vec<Pairing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    pub pairing_expires_at: Option<u64>,
    pub tunnel_invite_expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_pairing_id: Option<String>,
    pub lan_pairing_id: Option<String>,
    pub tunnel_pairing_id: Option<String>,
    #[serde(default)]
    pub lan_password_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lan_password: Option<String>,
    pub devices: Vec<Device>,
    #[serde(default)]
    pub tunnel: Option<tunnel::Status>,
}

#[derive(Serialize, Deserialize)]
pub struct LanEndpoint {
    address: SocketAddrV4,
    name: String,
    kind: network::Kind,
}

#[derive(Serialize, Deserialize)]
pub struct Pairing {
    url: String,
    qr: String,
}

impl ShareStatus {
    pub fn fill_pairing_qr(&mut self) -> Result<()> {
        if self.pairings.is_empty() {
            let urls = if self.pairing_urls.is_empty() {
                self.pairing_url.as_slice()
            } else {
                &self.pairing_urls
            };
            self.pairings = urls
                .iter()
                .map(|url| {
                    let qr = qrcode::QrCode::new(url.as_bytes())?
                        .render::<qrcode::render::svg::Color>()
                        .min_dimensions(192, 192)
                        .build();
                    Ok(Pairing {
                        url: url.clone(),
                        qr,
                    })
                })
                .collect::<Result<_>>()?;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    Local,
    #[default]
    Lan,
    Public,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Device {
    pub device_id: Uuid,
    pub paired_at: u64,
    pub expires_at: u64,
    pub access: Vec<Access>,
    pub kind: DeviceKind,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceKind {
    #[default]
    Browser,
    Desktop,
    Android,
}

#[derive(Clone, Serialize, Deserialize)]
struct Grant {
    #[serde(alias = "id")]
    device_id: Uuid,
    paired_at: u64,
    expires_at: u64,
    #[serde(default)]
    access: Access,
    #[serde(default)]
    kind: DeviceKind,
}

#[derive(Clone, Copy)]
struct Binding {
    proof: Uuid,
    kind: DeviceKind,
}

impl Binding {
    fn id(self, host_id: Uuid) -> Uuid {
        host::paired_device_id(host_id, self.proof)
    }
}

#[derive(Clone)]
struct Session {
    key: String,
    grant: Grant,
    revoked: CancellationToken,
}

impl Session {
    fn active(&self) -> bool {
        self.grant.expires_at > now() && !self.revoked.is_cancelled()
    }

    async fn ended(&self) {
        if !self.active() {
            return;
        }
        tokio::select! {
            _ = self.revoked.cancelled() => {},
            _ = tokio::time::sleep(Duration::from_secs(self.grant.expires_at.saturating_sub(now()))) => {},
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn digest(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn generate_device_secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn hmac_sha256_hex(key: &str, message: &str) -> String {
    let mut block = [0u8; 64];
    let key_bytes = key.as_bytes();
    if key_bytes.len() > 64 {
        let hashed = Sha256::digest(key_bytes);
        block[..32].copy_from_slice(&hashed);
    } else {
        block[..key_bytes.len()].copy_from_slice(key_bytes);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for index in 0..64 {
        ipad[index] ^= block[index];
        opad[index] ^= block[index];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message.as_bytes());
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    format!("{:x}", outer.finalize())
}

fn session_key(token: Uuid, public_origin: Option<&str>) -> String {
    match public_origin {
        Some(origin) => digest(&format!("{origin}\n{token}")),
        None => digest(&token.to_string()),
    }
}

fn request_cookie(headers: &header::HeaderMap, name: &str) -> Option<Uuid> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .find(|(key, _)| *key == name)
        .and_then(|(_, value)| Uuid::parse_str(value).ok())
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

#[derive(Default)]
struct Auth {
    pairing: HashMap<Access, PendingPairing>,
    desktop_tickets: HashMap<Uuid, DesktopTicket>,
    sessions: HashMap<String, Session>,
    device_keys: HashMap<Uuid, DeviceKey>,
    exchange_challenges: HashMap<Uuid, ExchangeChallenge>,
    named_invite: Option<NamedInvite>,
    password: Option<password::Password>,
    attempts: HashMap<IpAddr, (Instant, u8)>,
    pair_attempts: HashMap<(Access, IpAddr), (Instant, u8)>,
    challenge_attempts: HashMap<(Access, IpAddr), (Instant, u8)>,
    exchange_attempts: HashMap<(Access, IpAddr), (Instant, u8)>,
    device_links: HashMap<Uuid, DeviceLink>,
}

#[derive(Clone, Serialize, Deserialize)]
struct DeviceKey {
    secret: String,
    kind: DeviceKind,
    paired_at: u64,
    expires_at: u64,
}

impl DeviceKey {
    fn active(&self) -> bool {
        self.expires_at > now()
    }
}

struct ExchangeChallenge {
    device_id: Uuid,
    kind: DeviceKind,
    access: Access,
    origin: String,
    deadline: Instant,
}

struct PendingPairing {
    code: Uuid,
    short_code: Option<String>,
    short_code_failures: u8,
    deadline: Instant,
}

enum PairingSecret {
    Token(Uuid),
    ShortCode(String),
}

enum ExchangeResult {
    Issued(Uuid, Option<String>),
    Invalid,
    RateLimited,
}

fn generate_short_code() -> String {
    loop {
        let bytes = Uuid::new_v4().into_bytes();
        let value = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        if value < 4_294_000_000 {
            return format!("{:06}", value % 1_000_000);
        }
    }
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    left.len() == right.len()
        && left
            .bytes()
            .zip(right.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

fn is_rate_limited<K: Eq + std::hash::Hash>(
    attempts: &mut HashMap<K, (Instant, u8)>,
    key: &K,
    now: Instant,
    limit: u8,
) -> bool {
    attempts.retain(|_, (started, _)| now.duration_since(*started) < Duration::from_secs(60));
    attempts.get(key).is_some_and(|(_, count)| *count >= limit)
}

fn record_attempt_with_limit<K: Eq + std::hash::Hash>(
    attempts: &mut HashMap<K, (Instant, u8)>,
    key: K,
    now: Instant,
    limit: u8,
) -> bool {
    attempts.retain(|_, (started, _)| now.duration_since(*started) < Duration::from_secs(60));
    if attempts.len() >= 512 && !attempts.contains_key(&key) {
        return false;
    }
    let (_, count) = attempts.entry(key).or_insert((now, 0));
    if *count >= limit {
        return false;
    }
    *count += 1;
    true
}

fn record_attempt<K: Eq + std::hash::Hash>(
    attempts: &mut HashMap<K, (Instant, u8)>,
    key: K,
    now: Instant,
) -> bool {
    record_attempt_with_limit(attempts, key, now, 5)
}

fn parse_pairing_secret(text: &str, allow_short_code: bool) -> Option<PairingSecret> {
    let trimmed = text.trim();
    if let Ok(code) = Uuid::parse_str(trimmed) {
        return Some(PairingSecret::Token(code));
    }
    if !allow_short_code {
        return None;
    }
    let compact: String = trimmed
        .chars()
        .filter(|ch| !ch.is_ascii_whitespace() && *ch != '-')
        .collect();
    (compact.len() == 6 && compact.bytes().all(|byte| byte.is_ascii_digit()))
        .then_some(PairingSecret::ShortCode(compact))
}

struct DeviceLink {
    binding: Binding,
    source: String,
    deadline: Instant,
}

#[derive(Serialize, Deserialize)]
struct NamedInvite {
    origin: String,
    hash: String,
    expires_at: u64,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SavedAuth {
    Current {
        devices: HashMap<String, Grant>,
        named_invite: Option<NamedInvite>,
        #[serde(default)]
        device_keys: HashMap<Uuid, DeviceKey>,
    },
    Legacy(HashMap<String, Grant>),
}

struct DesktopTicket {
    instance: String,
    deadline: Instant,
}

impl Auth {
    fn load(home: &Path) -> Result<Self> {
        let (devices, named_invite, device_keys) =
            match read::<SavedAuth>(&home.join("share-devices.json"))? {
                Some(SavedAuth::Current {
                    devices,
                    named_invite,
                    device_keys,
                }) => (devices, named_invite, device_keys),
                Some(SavedAuth::Legacy(devices)) => (devices, None, HashMap::new()),
                None => (HashMap::new(), None, HashMap::new()),
            };
        Ok(Self {
            named_invite: named_invite.filter(|invite| invite.expires_at > now()),
            device_keys: device_keys
                .into_iter()
                .filter(|(_, key)| key.active())
                .collect(),
            sessions: devices
                .into_iter()
                .filter(|(_, grant)| grant.expires_at > now())
                .map(|(key, grant)| {
                    (
                        key.clone(),
                        Session {
                            key,
                            grant,
                            revoked: CancellationToken::new(),
                        },
                    )
                })
                .collect(),
            ..Self::default()
        })
    }

    fn devices(&self, include_local: bool) -> Vec<Device> {
        let mut devices = HashMap::new();
        for session in self.sessions.values().filter(|session| session.active()) {
            let grant = &session.grant;
            if !include_local && grant.access == Access::Local {
                continue;
            }
            let device = devices.entry(grant.device_id).or_insert_with(|| Device {
                device_id: grant.device_id,
                paired_at: grant.paired_at,
                expires_at: grant.expires_at,
                access: Vec::new(),
                kind: grant.kind,
            });
            device.paired_at = device.paired_at.min(grant.paired_at);
            device.expires_at = device.expires_at.max(grant.expires_at);
            if !device.access.contains(&grant.access) {
                device.access.push(grant.access);
                device.access.sort_unstable();
            }
        }
        for (&device_id, key) in self.device_keys.iter().filter(|(_, key)| key.active()) {
            let device = devices.entry(device_id).or_insert_with(|| Device {
                device_id,
                paired_at: key.paired_at,
                expires_at: key.expires_at,
                access: vec![Access::Lan, Access::Public],
                kind: key.kind,
            });
            device.paired_at = device.paired_at.min(key.paired_at);
            device.expires_at = device.expires_at.max(key.expires_at);
        }
        let mut devices: Vec<_> = devices.into_values().collect();
        devices.sort_by_key(|device| (device.paired_at, device.device_id));
        devices
    }

    fn persist(
        home: &Path,
        sessions: &HashMap<String, Session>,
        device_keys: &HashMap<Uuid, DeviceKey>,
        invite: Option<&NamedInvite>,
    ) -> Result<()> {
        let devices: HashMap<_, _> = sessions
            .iter()
            .filter(|(_, session)| session.active())
            .map(|(key, session)| (key.as_str(), &session.grant))
            .collect();
        let active_keys: HashMap<_, _> = device_keys
            .iter()
            .filter(|(_, key)| key.active())
            .map(|(id, key)| (*id, key))
            .collect();
        host::publish(
            &home.join("share-devices.json"),
            &serde_json::json!({
                "devices": devices,
                "device_keys": active_keys,
                "named_invite": invite,
            }),
        )
    }

    fn update_auth(
        &mut self,
        home: &Path,
        consume_invite: bool,
        update: impl FnOnce(&mut HashMap<String, Session>, &mut HashMap<Uuid, DeviceKey>),
    ) -> Result<()> {
        let mut sessions = self.sessions.clone();
        sessions.retain(|_, session| session.active());
        let mut device_keys = self.device_keys.clone();
        device_keys.retain(|_, key| key.active());
        update(&mut sessions, &mut device_keys);
        Self::persist(
            home,
            &sessions,
            &device_keys,
            self.named_invite.as_ref().filter(|_| !consume_invite),
        )?;
        for (key, session) in &self.sessions {
            if !sessions.contains_key(key) {
                session.revoked.cancel();
            }
        }
        self.sessions = sessions;
        self.device_keys = device_keys;
        if consume_invite {
            self.named_invite = None;
        }
        Ok(())
    }

    fn revoke(&mut self, home: &Path, remove: impl Fn(&Session) -> bool) -> Result<()> {
        self.update_auth(home, false, |sessions, _| {
            sessions.retain(|_, session| !remove(session));
        })
    }

    fn revoke_device(&mut self, home: &Path, device_id: Uuid, include_local: bool) -> Result<()> {
        self.update_auth(home, false, |sessions, device_keys| {
            sessions.retain(|_, session| {
                !(session.grant.device_id == device_id
                    && (include_local || session.grant.access != Access::Local))
            });
            device_keys.remove(&device_id);
        })?;
        self.exchange_challenges
            .retain(|_, challenge| challenge.device_id != device_id);
        Ok(())
    }

    fn bind(&mut self, home: &Path, session: &Session, id: Uuid, kind: DeviceKind) -> Result<bool> {
        let Some(current) = self
            .sessions
            .get(&session.key)
            .filter(|session| session.active())
        else {
            return Ok(false);
        };
        if current.grant.device_id != id {
            self.update_auth(home, false, |sessions, _| {
                if let Some(current) = sessions.get_mut(&session.key) {
                    current.grant.device_id = id;
                    current.grant.kind = kind;
                }
            })?;
        }
        Ok(true)
    }

    fn publish_invite(&mut self, home: &Path, invite: Option<NamedInvite>) -> Result<()> {
        Self::persist(home, &self.sessions, &self.device_keys, invite.as_ref())?;
        self.named_invite = invite;
        Ok(())
    }

    fn ensure_device_key(
        &mut self,
        home: &Path,
        device_id: Uuid,
        kind: DeviceKind,
        paired_at: u64,
        expires_at: u64,
    ) -> Result<(String, u64)> {
        if let Some(existing) = self
            .device_keys
            .get(&device_id)
            .filter(|key| key.active() && key.kind == kind)
        {
            let secret = existing.secret.clone();
            let target_expiry = existing.expires_at.max(expires_at);
            if target_expiry > existing.expires_at {
                self.update_auth(home, false, |_, device_keys| {
                    if let Some(key) = device_keys.get_mut(&device_id) {
                        key.expires_at = target_expiry;
                    }
                })?;
            }
            return Ok((secret, target_expiry));
        }
        let secret = generate_device_secret();
        let entry = DeviceKey {
            secret: secret.clone(),
            kind,
            paired_at,
            expires_at,
        };
        self.update_auth(home, false, |_, device_keys| {
            device_keys.insert(device_id, entry);
        })?;
        Ok((secret, expires_at))
    }

    fn exchange(
        &mut self,
        home: &Path,
        access: Access,
        provided: &PairingSecret,
        peer: IpAddr,
        public_origin: Option<&str>,
        device: (Uuid, DeviceKind),
    ) -> Result<ExchangeResult> {
        let now_instant = Instant::now();
        match provided {
            PairingSecret::Token(provided) => {
                if access == Access::Public
                    && self.named_invite.as_ref().is_some_and(|invite| {
                        public_origin == Some(invite.origin.as_str())
                            && invite.expires_at > now()
                            && invite.hash == digest(&provided.to_string())
                    })
                {
                    let (token, device_key) =
                        self.issue_session(home, access, public_origin, device, true)?;
                    return Ok(ExchangeResult::Issued(token, device_key));
                }
                if !self.pairing.get(&access).is_some_and(|pending| {
                    pending.code == *provided && now_instant < pending.deadline
                }) {
                    return Ok(ExchangeResult::Invalid);
                }
            }
            PairingSecret::ShortCode(provided) => {
                if !matches!(access, Access::Local | Access::Lan) {
                    return Ok(ExchangeResult::Invalid);
                }
                if !record_attempt(&mut self.pair_attempts, (access, peer), now_instant) {
                    return Ok(ExchangeResult::RateLimited);
                }
                let matched = match self.pairing.get_mut(&access) {
                    Some(pending) if now_instant < pending.deadline => {
                        if pending
                            .short_code
                            .as_deref()
                            .is_some_and(|code| constant_time_eq(code, provided))
                        {
                            true
                        } else {
                            pending.short_code_failures =
                                pending.short_code_failures.saturating_add(1);
                            if pending.short_code_failures >= SHORT_CODE_MAX_FAILURES {
                                self.pairing.remove(&access);
                            }
                            false
                        }
                    }
                    Some(_) => {
                        self.pairing.remove(&access);
                        false
                    }
                    None => false,
                };
                if !matched {
                    return Ok(ExchangeResult::Invalid);
                }
            }
        }
        let (token, device_key) = self.issue_session(home, access, public_origin, device, false)?;
        self.pairing.remove(&access);
        if matches!(access, Access::Local | Access::Lan) {
            self.pair_attempts.remove(&(access, peer));
        }
        Ok(ExchangeResult::Issued(token, device_key))
    }

    fn issue_session(
        &mut self,
        home: &Path,
        access: Access,
        public_origin: Option<&str>,
        (device_id, kind): (Uuid, DeviceKind),
        consume_invite: bool,
    ) -> Result<(Uuid, Option<String>)> {
        let paired_at = now();
        let expires_at = paired_at + SESSION_AGE;
        let issue_key =
            matches!(access, Access::Lan | Access::Public) && kind != DeviceKind::Browser;
        self.issue_session_until(
            home,
            access,
            public_origin,
            (device_id, kind),
            paired_at,
            expires_at,
            consume_invite,
            issue_key,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn issue_session_until(
        &mut self,
        home: &Path,
        access: Access,
        public_origin: Option<&str>,
        (device_id, kind): (Uuid, DeviceKind),
        paired_at: u64,
        expires_at: u64,
        consume_invite: bool,
        issue_key: bool,
    ) -> Result<(Uuid, Option<String>)> {
        let token = Uuid::new_v4();
        let key = session_key(token, public_origin);
        let grant = Grant {
            device_id,
            paired_at,
            expires_at,
            access,
            kind,
        };
        let secret = issue_key.then(generate_device_secret);
        self.update_auth(home, consume_invite, |sessions, device_keys| {
            sessions.insert(
                key.clone(),
                Session {
                    key,
                    grant,
                    revoked: CancellationToken::new(),
                },
            );
            if let Some(secret) = &secret {
                device_keys.insert(
                    device_id,
                    DeviceKey {
                        secret: secret.clone(),
                        kind,
                        paired_at,
                        expires_at,
                    },
                );
            }
        })?;
        Ok((token, secret))
    }
}

struct Gateway {
    manager: Arc<host::Manager>,
    control: Weak<Control>,
    address: SocketAddrV4,
    access: Access,
    origin: String,
    public: Option<tunnel::State>,
    cookie: String,
    auth: Arc<Mutex<Auth>>,
    closed: CancellationToken,
    upstream: proxy::Credentials,
    handoffs: Mutex<HashMap<Uuid, oauth::Handoff>>,
    host_name: Arc<str>,
    login_workers: Arc<tokio::sync::Semaphore>,
}

struct LanShare {
    gateways: Vec<Arc<Gateway>>,
    interfaces: Vec<network::Interface>,
}

impl LanShare {
    fn addresses(share: &Option<Self>) -> impl Iterator<Item = SocketAddrV4> + '_ {
        share
            .iter()
            .flat_map(|share| share.gateways.iter().map(|gateway| gateway.address))
    }

    fn close(self) {
        for gateway in self.gateways {
            gateway.closed.cancel();
        }
    }
}

type PublicGateway = Arc<Mutex<Option<Arc<Gateway>>>>;

#[derive(Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct WebConfig {
    port: Option<u16>,
    lan: Option<Ipv4Addr>,
}

#[derive(Default)]
struct Web {
    config: WebConfig,
    local: Option<Arc<Gateway>>,
    lan: Option<LanShare>,
    tunnel: tunnel::Tunnel,
    error: Option<String>,
}

impl Web {
    fn local_address(&self) -> Option<SocketAddrV4> {
        self.local.as_ref().map(|gateway| gateway.address)
    }
}

struct Bindings {
    local: Arc<Gateway>,
    lan: Option<LanShare>,
    listeners: Vec<(Arc<Gateway>, tokio::net::TcpListener)>,
}

pub(super) struct Control {
    manager: Arc<host::Manager>,
    weak: Weak<Self>,
    ports: &'static [u16],
    web: Mutex<Web>,
    routes: routes::Catalog,
    public: PublicGateway,
    auth: Arc<Mutex<Auth>>,
    runtime: tokio::runtime::Handle,
    host_name: Arc<str>,
    login_workers: Arc<tokio::sync::Semaphore>,
}

impl Control {
    pub(super) fn local_address(&self) -> Option<SocketAddrV4> {
        self.web.lock().unwrap().local_address()
    }

    pub(super) fn new(
        manager: Arc<host::Manager>,
        ports: &'static [u16],
    ) -> Result<(Arc<Self>, tokio::runtime::Runtime)> {
        let mut auth = Auth::load(&manager.home).unwrap_or_else(|error| {
            eprintln!("无法读取分享设备：{error:#}");
            Auth::default()
        });
        auth.password = password::Password::load(&manager.home).unwrap_or_else(|error| {
            eprintln!("无法读取局域网密码配置：{error:#}");
            None
        });
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()?;
        let host_name = manager.host_name();
        let control = Arc::new_cyclic(|weak| Self {
            manager,
            weak: weak.clone(),
            ports,
            web: Mutex::default(),
            routes: routes::Catalog::new(),
            public: Arc::default(),
            auth: Arc::new(Mutex::new(auth)),
            host_name: host_name.into(),
            login_workers: Arc::new(tokio::sync::Semaphore::new(2)),
            runtime: runtime.handle().clone(),
        });
        {
            let mut web = control.web.lock().unwrap();
            match read::<WebConfig>(&control.config_path()) {
                Ok(Some(config)) => web.config = config,
                Ok(None) => {}
                Err(error) => web.error = Some(format!("无法读取 Web 配置：{error:#}")),
            }
            let lan = web.config.lan;
            let restored = (|| -> Result<Option<Bindings>> {
                let Some(bind) = lan else {
                    return Ok(None);
                };
                let interfaces = control.manager.network_interfaces().unwrap_or_default();
                control
                    .select(&web, &Self::lan_interfaces(bind, &interfaces)?)
                    .map(Some)
            })();
            let bindings = match restored {
                Ok(Some(bindings)) => Ok(bindings),
                Ok(None) => control.select(&web, &[]),
                Err(error) => {
                    web.error = Some(format!("无法恢复局域网分享：{error:#}"));
                    control.select(&web, &[])
                }
            };
            match bindings.and_then(|bindings| {
                control.save_config(
                    &mut web,
                    WebConfig {
                        port: Some(bindings.local.address.port()),
                        lan,
                    },
                )?;
                Ok(bindings)
            }) {
                Ok(bindings) => control.activate(&mut web, bindings),
                Err(error) => web.error = Some(format!("{error:#}")),
            }
            if let Some(error) = &web.error {
                eprintln!("{error}");
            }
            control.restore_tunnel(&mut web);
        }
        Ok((control, runtime))
    }

    fn config_path(&self) -> PathBuf {
        self.manager.home.join("web.json")
    }

    fn save_config(&self, web: &mut Web, config: WebConfig) -> Result<()> {
        if config != web.config {
            host::publish(&self.config_path(), &config).context("无法保存 Web 配置")?;
            web.config = config;
        }
        Ok(())
    }

    fn lan_interfaces(
        bind: Ipv4Addr,
        interfaces: &[network::Interface],
    ) -> Result<Vec<network::Interface>> {
        let interfaces = if bind.is_unspecified() {
            network::candidates(interfaces)
        } else {
            anyhow::ensure!(network::usable(bind), "请选择一个本机局域网 IPv4 地址");
            vec![interfaces
                .iter()
                .find(|interface| interface.address == bind)
                .cloned()
                .unwrap_or_else(|| network::Interface {
                    address: bind,
                    name: String::new(),
                    kind: network::Kind::Unknown,
                })]
        };
        anyhow::ensure!(!interfaces.is_empty(), "未找到可用的局域网 IPv4 地址");
        Ok(interfaces)
    }

    fn refresh_lan_from(&self, web: &mut Web, observed: &[network::Interface]) {
        let Some(bind) = web.config.lan else {
            return;
        };
        let interfaces = if bind.is_unspecified()
            || observed.iter().any(|interface| interface.address == bind)
        {
            Self::lan_interfaces(bind, observed).unwrap_or_default()
        } else {
            Vec::new()
        };
        let previous = web
            .lan
            .as_ref()
            .map_or(&[][..], |share| share.interfaces.as_slice());
        if previous == interfaces && web.local.is_some() {
            return;
        }
        // Keep established connections on the current port during a network refresh.
        let bindings = if let Some(address) = web.lan.as_ref().and(web.local_address()) {
            self.prepare(web, address.port(), &interfaces)
        } else {
            self.select(web, &interfaces)
        };
        match bindings.and_then(|bindings| self.activate_lan(web, bind, bindings)) {
            Ok(()) if interfaces.is_empty() => {
                web.error = Some("未找到可用的局域网 IPv4 地址".into())
            }
            Ok(()) => {}
            Err(error) => {
                if let Some(share) = &mut web.lan {
                    let previous_count = share.gateways.len();
                    let available = |address| {
                        interfaces
                            .iter()
                            .any(|interface| interface.address == address)
                    };
                    share.gateways.retain(|gateway| {
                        let keep = available(*gateway.address.ip());
                        if !keep {
                            gateway.closed.cancel();
                        }
                        keep
                    });
                    share
                        .interfaces
                        .retain(|interface| available(interface.address));
                    if previous_count != share.gateways.len() {
                        if share.gateways.is_empty() {
                            web.lan = None;
                        }
                        self.publish_lan(web);
                        self.auth.lock().unwrap().pairing.remove(&Access::Lan);
                    }
                }
                web.error = Some(format!("无法刷新局域网分享：{error:#}"));
            }
        }
    }

    fn activate_lan(&self, web: &mut Web, bind: Ipv4Addr, bindings: Bindings) -> Result<()> {
        self.save_config(
            web,
            WebConfig {
                port: Some(bindings.local.address.port()),
                lan: Some(bind),
            },
        )?;
        if !LanShare::addresses(&web.lan).eq(LanShare::addresses(&bindings.lan)) {
            self.auth.lock().unwrap().pairing.remove(&Access::Lan);
        }
        web.error = None;
        let local_was_down = web.local.is_none();
        self.activate(web, bindings);
        if local_was_down {
            self.restore_tunnel(web);
        }
        Ok(())
    }

    fn select(&self, web: &Web, interfaces: &[network::Interface]) -> Result<Bindings> {
        let current = web
            .local_address()
            .map(|address| address.port())
            .or(web.config.port.filter(|port| self.ports.contains(port)));
        let ports = current.into_iter().chain(
            self.ports
                .iter()
                .copied()
                .filter(|port| Some(*port) != current),
        );
        let mut conflicts = Vec::new();
        for port in ports {
            match self.prepare(web, port, interfaces) {
                Ok(bindings) => return Ok(bindings),
                Err(error)
                    if error.downcast_ref::<io::Error>().is_some_and(|error| {
                        matches!(
                            error.kind(),
                            io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
                        )
                    }) =>
                {
                    conflicts.push(format!("{error:#}"))
                }
                Err(error) => return Err(error),
            }
        }
        anyhow::bail!("没有可用的 Web 端口（{}）", conflicts.join("；"))
    }

    fn prepare(&self, web: &Web, port: u16, interfaces: &[network::Interface]) -> Result<Bindings> {
        let mut listeners = Vec::new();
        let mut bind = |ip, access, existing: Option<&Arc<Gateway>>| -> Result<_> {
            let address = SocketAddrV4::new(ip, port);
            if let Some(gateway) = existing.filter(|gateway| gateway.address == address) {
                return Ok(gateway.clone());
            }
            let socket = std::net::TcpListener::bind(address)
                .with_context(|| format!("无法监听 {address}"))?;
            socket.set_nonblocking(true)?;
            let _enter = self.runtime.enter();
            let socket = tokio::net::TcpListener::from_std(socket)?;
            let gateway = self.gateway(address, access, None)?;
            listeners.push((gateway.clone(), socket));
            Ok(gateway)
        };
        let local = bind(Ipv4Addr::LOCALHOST, Access::Local, web.local.as_ref())?;
        let mut gateways = Vec::new();
        for interface in interfaces {
            let ip = interface.address;
            let existing = web.lan.as_ref().and_then(|share| {
                share
                    .gateways
                    .iter()
                    .find(|gateway| *gateway.address.ip() == ip)
            });
            gateways.push(bind(ip, Access::Lan, existing)?);
        }
        let lan = (!gateways.is_empty()).then(|| LanShare {
            gateways,
            interfaces: interfaces.to_vec(),
        });
        Ok(Bindings {
            local,
            lan,
            listeners,
        })
    }

    fn activate(&self, web: &mut Web, bindings: Bindings) {
        let switched = web
            .local_address()
            .is_some_and(|address| address != bindings.local.address);
        if switched {
            self.stop_tunnel(web);
            self.auth.lock().unwrap().desktop_tickets.clear();
        }
        if let Some(old) = web.local.replace(bindings.local) {
            if switched {
                old.closed.cancel();
            }
        }
        if let Some(old) = std::mem::replace(&mut web.lan, bindings.lan) {
            for gateway in old.gateways {
                let reused = web.lan.as_ref().is_some_and(|share| {
                    share
                        .gateways
                        .iter()
                        .any(|next| Arc::ptr_eq(next, &gateway))
                });
                if !reused {
                    gateway.closed.cancel();
                }
            }
        }
        for (gateway, listener) in bindings.listeners {
            let public = (gateway.access == Access::Local).then(|| self.public.clone());
            self.runtime.spawn(gateway.serve(listener, public));
        }
        self.publish_lan(web);
        if switched {
            let mut auth = self.auth.lock().unwrap();
            auth.pairing.remove(&Access::Local);
            auth.pair_attempts
                .retain(|(entry, _), _| *entry != Access::Local);
            drop(auth);
            self.restore_tunnel(web);
        }
    }

    fn publish_lan(&self, web: &Web) {
        self.routes.update(|routes| {
            routes.lan = web
                .lan
                .iter()
                .flat_map(|lan| lan.gateways.iter().zip(&lan.interfaces))
                .map(|(gateway, interface)| routes::LanRoute {
                    origin: gateway.origin.clone(),
                    interface_kind: interface.kind,
                    interface_name: interface.name.clone(),
                })
                .collect();
        });
    }

    fn gateway(
        &self,
        address: SocketAddrV4,
        access: Access,
        public: Option<tunnel::State>,
    ) -> Result<Arc<Gateway>> {
        Ok(Arc::new(Gateway {
            manager: self.manager.clone(),
            control: self.weak.clone(),
            address,
            access,
            origin: format!("http://{address}"),
            cookie: if access == Access::Public {
                "wingmate_public".into()
            } else {
                format!("wingmate_share_{}", address.port())
            },
            public,
            auth: self.auth.clone(),
            closed: CancellationToken::new(),
            upstream: proxy::Credentials::new(access)?,
            handoffs: Mutex::default(),
            host_name: self.host_name.clone(),
            login_workers: self.login_workers.clone(),
        }))
    }

    fn restore_tunnel(&self, web: &mut Web) {
        let result = (|| -> Result<()> {
            let config = tunnel::Config::load(&self.manager.home)?;
            if let Some(mode) = config.enabled {
                config.check(mode)?;
                self.start_tunnel(web, config, mode)?;
            }
            Ok(())
        })();
        if let Err(error) = result {
            eprintln!("无法恢复公网隧道：{error:#}");
            web.tunnel.failed(error);
        }
    }

    fn stop_tunnel(&self, web: &mut Web) {
        self.public.lock().unwrap().take();
        web.tunnel.stop();
        self.auth.lock().unwrap().pairing.remove(&Access::Public);
    }

    fn start_tunnel(
        &self,
        web: &mut Web,
        config: tunnel::Config,
        mode: tunnel::Mode,
    ) -> Result<()> {
        self.stop_tunnel(web);
        let address = web
            .local_address()
            .context("本机 Web 入口不可用，无法启动公网隧道")?;
        let catalog = self.routes.clone();
        let state = tunnel::starting();
        let gateway = self.gateway(address, Access::Public, Some(state.clone()))?;
        web.tunnel = tunnel::Tunnel::start(
            self.manager.home.clone(),
            config,
            mode,
            state,
            address,
            gateway.closed.clone(),
            move |url| catalog.update(|routes| routes.tunnel = url.map(|origin| (mode, origin))),
        );
        *self.public.lock().unwrap() = Some(gateway);
        Ok(())
    }

    fn set_tunnel_mode(
        &self,
        web: &mut Web,
        mut config: tunnel::Config,
        mode: Option<tunnel::Mode>,
    ) -> Result<()> {
        if let Some(mode) = mode {
            config.check(mode)?;
        }
        config.enabled = mode;
        config.save(&self.manager.home)?;
        if let Some(mode) = mode {
            if let Err(error) = self.start_tunnel(web, config, mode) {
                web.tunnel.failed(error);
            }
        } else {
            self.stop_tunnel(web);
        }
        Ok(())
    }

    pub(super) fn call(&self, command: Command) -> Result<ShareStatus> {
        self.call_as(command, None)
    }

    fn call_as(
        &self,
        command: Command,
        web_session: Option<(&Session, &CancellationToken)>,
    ) -> Result<ShareStatus> {
        let refresh = matches!(command, Command::Status | Command::Pair);
        let home = &self.manager.home;
        let mut web = self.web.lock().unwrap();
        // An entrance or session can close while a request waits for this lock.
        if let Some((session, closed)) = web_session {
            anyhow::ensure!(!closed.is_cancelled(), "分享入口已关闭");
            anyhow::ensure!(session.active(), "配对会话已失效");
        }
        let observed =
            if refresh || web_session.is_none() || matches!(command, Command::Enable { .. }) {
                self.manager.network_interfaces().ok()
            } else {
                None
            };
        let interfaces = observed.as_deref().unwrap_or_default();
        if refresh && observed.is_some() {
            self.refresh_lan_from(&mut web, interfaces);
            if let Some((_, closed)) = web_session {
                anyhow::ensure!(!closed.is_cancelled(), "分享入口已关闭");
            }
        }
        let with_qr = (!cfg!(target_os = "android") || web_session.is_some())
            && matches!(command, Command::Pair | Command::TunnelPair { .. });
        let mut pairing_urls = Vec::new();
        let mut pairing_code = None;
        let mut pairing_expires_at = None;
        let mut lan_password = None;
        match command {
            Command::Status => {}
            Command::LanPasswordSet {
                password,
                recoverable,
            } => {
                let configured = password::Password::install(home, &password, recoverable)?;
                let previous = {
                    let mut auth = self.auth.lock().unwrap();
                    auth.attempts.clear();
                    auth.password.replace(configured)
                };
                if let Some(previous) = previous {
                    previous.delete_credential(home);
                }
            }
            Command::LanPasswordReveal => {
                let password = self.auth.lock().unwrap().password.clone();
                lan_password = Some(password.context("尚未设置局域网密码")?.reveal(home)?);
            }
            Command::LanPasswordDisable => {
                let mut auth = self.auth.lock().unwrap();
                password::Password::disable(home)?;
                auth.attempts.clear();
                let previous = auth.password.take();
                drop(auth);
                if let Some(previous) = previous {
                    previous.delete_credential(home);
                }
            }
            Command::Enable { address } => {
                anyhow::ensure!(
                    address != Some(Ipv4Addr::UNSPECIFIED),
                    "请选择一个本机 IPv4 地址"
                );
                let bind = address.unwrap_or(Ipv4Addr::UNSPECIFIED);
                let bindings = self.select(&web, &Self::lan_interfaces(bind, interfaces)?)?;
                self.activate_lan(&mut web, bind, bindings)?;
            }
            Command::Disable => {
                let config = WebConfig {
                    lan: None,
                    ..web.config
                };
                self.save_config(&mut web, config)?;
                let mut auth = self.auth.lock().unwrap();
                if let Some(share) = web.lan.take() {
                    share.close();
                    self.routes.update(|routes| routes.lan.clear());
                }
                if web.local.is_some() {
                    web.error = None;
                }
                auth.pairing.remove(&Access::Lan);
                auth.pair_attempts
                    .retain(|(entry, _), _| *entry != Access::Lan);
            }
            Command::Pair | Command::PairLocal => {
                let gateways = match command {
                    Command::PairLocal => {
                        std::slice::from_ref(web.local.as_ref().context("本机 Web 入口不可用")?)
                    }
                    _ => web
                        .lan
                        .as_ref()
                        .context("请先开启分享")?
                        .gateways
                        .as_slice(),
                };
                let code = Uuid::new_v4();
                let access = gateways[0].access;
                let short_code =
                    matches!(access, Access::Local | Access::Lan).then(generate_short_code);
                {
                    let mut auth = self.auth.lock().unwrap();
                    if matches!(access, Access::Local | Access::Lan) {
                        auth.pair_attempts.retain(|(entry, _), _| *entry != access);
                    }
                    auth.pairing.insert(
                        access,
                        PendingPairing {
                            code,
                            short_code: short_code.clone(),
                            short_code_failures: 0,
                            deadline: Instant::now() + PAIR_AGE,
                        },
                    );
                }
                pairing_code = short_code;
                pairing_urls = gateways
                    .iter()
                    .map(|gateway| format!("{}/?auth={code}", gateway.origin))
                    .collect();
                pairing_expires_at = Some(now() + PAIR_AGE.as_secs());
            }
            Command::DesktopSession { instance } => {
                let local = web.local.as_ref().with_context(|| {
                    web.error
                        .clone()
                        .unwrap_or_else(|| "本机 Web 入口不可用".into())
                })?;
                anyhow::ensure!(
                    self.manager.business_status()?.is_some_and(|state| {
                        state.phase == "running" && state.instance == instance
                    }),
                    "业务后台实例已更换，请重新连接"
                );
                let ticket = Uuid::new_v4();
                let mut auth = self.auth.lock().unwrap();
                let now = Instant::now();
                auth.desktop_tickets
                    .retain(|_, ticket| ticket.deadline > now);
                auth.desktop_tickets.insert(
                    ticket,
                    DesktopTicket {
                        instance,
                        deadline: now + Duration::from_secs(30),
                    },
                );
                pairing_urls.push(format!(
                    "{}/_wingmate/desktop?ticket={ticket}",
                    local.origin
                ));
            }
            Command::Revoke { device_id } => {
                let mut auth = self.auth.lock().unwrap();
                let include_local =
                    web_session.is_none_or(|(session, _)| session.grant.access == Access::Local);
                if !include_local
                    && auth.sessions.values().any(|session| {
                        session.grant.device_id == device_id
                            && session.grant.access == Access::Local
                    })
                {
                    let has_remote = auth.sessions.values().any(|session| {
                        session.grant.device_id == device_id
                            && session.grant.access != Access::Local
                            && session.active()
                    }) || auth
                        .device_keys
                        .get(&device_id)
                        .is_some_and(DeviceKey::active);
                    anyhow::ensure!(has_remote, "本机设备请在主机上管理");
                }
                auth.revoke_device(home, device_id, include_local)?;
            }
            Command::TunnelConfigure { hostname, token } => {
                let mut config = tunnel::Config::load(home)?;
                let previous = config.hostname().map(str::to_owned);
                config.configure(&hostname, token)?;
                if previous.as_deref() != config.hostname() {
                    self.auth.lock().unwrap().publish_invite(home, None)?;
                }
                config.save(home)?;
            }
            Command::TunnelStart { mode } => {
                self.set_tunnel_mode(&mut web, tunnel::Config::load(home)?, Some(mode))?;
            }
            Command::TunnelStop => {
                self.set_tunnel_mode(&mut web, tunnel::Config::load(home)?, None)?;
            }
            Command::TunnelPair { long_lived } => {
                let status = web.tunnel.status(home, web.local_address());
                let url = status.url.context("请先开启公网隧道")?;
                let named = status.mode == Some(tunnel::Mode::Named);
                anyhow::ensure!(!long_lived || named, "24 小时邀请仅用于具名隧道");
                anyhow::ensure!(
                    !named || url.strip_prefix("https://") == status.hostname.as_deref(),
                    "请重启具名隧道以应用新的公开域名"
                );
                let code = Uuid::new_v4();
                let age = if long_lived {
                    LONG_INVITE_AGE
                } else {
                    PAIR_AGE
                };
                let expires_at = now() + age.as_secs();
                let mut auth = self.auth.lock().unwrap();
                if named {
                    auth.publish_invite(
                        home,
                        Some(NamedInvite {
                            origin: url.clone(),
                            hash: digest(&code.to_string()),
                            expires_at,
                        }),
                    )?;
                } else {
                    auth.pairing.insert(
                        Access::Public,
                        PendingPairing {
                            code,
                            short_code: None,
                            short_code_failures: 0,
                            deadline: Instant::now() + age,
                        },
                    );
                }
                pairing_expires_at = Some(expires_at);
                pairing_urls.push(format!("{url}/?auth={code}"));
            }
            Command::TunnelRevoke => self.auth.lock().unwrap().publish_invite(home, None)?,
        }
        let auth = self.auth.lock().unwrap();
        let devices = auth.devices(true);
        let lan_addresses: Vec<_> = LanShare::addresses(&web.lan).collect();
        let lan_endpoints = web
            .lan
            .iter()
            .flat_map(|share| share.interfaces.iter())
            .zip(&lan_addresses)
            .map(|(interface, address)| LanEndpoint {
                address: *address,
                name: interface.name.clone(),
                kind: interface.kind,
            })
            .collect();
        let tunnel = web.tunnel.status(home, web.local_address());
        let invite = auth
            .named_invite
            .as_ref()
            .filter(|invite| invite.expires_at > now());
        let pairing_id = |access| {
            auth.pairing
                .get(&access)
                .filter(|pending| pending.deadline > Instant::now())
                .map(|pending| digest(&pending.code.to_string()))
        };
        let mut status = ShareStatus {
            host_id: self.manager.host_id,
            host_name: self.host_name.to_string(),
            address: lan_addresses.first().copied(),
            local_address: web.local_address(),
            web_error: web.error.clone(),
            suggested_address: network::candidates(interfaces)
                .first()
                .map(|interface| interface.address),
            lan_addresses,
            lan_endpoints,
            lan_enabled: Some(web.config.lan.is_some()),
            pairing_url: pairing_urls.first().cloned(),
            pairing_urls,
            pairings: Vec::new(),
            pairing_code,
            pairing_expires_at,
            tunnel_invite_expires_at: invite.map(|invite| invite.expires_at),
            local_pairing_id: pairing_id(Access::Local),
            lan_pairing_id: pairing_id(Access::Lan),
            tunnel_pairing_id: if tunnel.mode == Some(tunnel::Mode::Named) {
                invite.map(|invite| invite.hash.clone())
            } else {
                pairing_id(Access::Public)
            },
            lan_password_enabled: auth.password.is_some(),
            lan_password,
            devices,
            tunnel: Some(tunnel),
        };
        drop(auth);
        drop(web);
        if with_qr {
            status.fill_pairing_qr()?;
        }
        Ok(status)
    }
}

impl Gateway {
    async fn serve(
        self: Arc<Self>,
        listener: tokio::net::TcpListener,
        public: Option<PublicGateway>,
    ) {
        loop {
            let (socket, peer) = tokio::select! {
                _ = self.closed.cancelled() => return,
                incoming = listener.accept() => match incoming {
                    Ok(connection) => connection,
                    Err(error) => {
                        eprintln!("分享入口无法接受连接：{error}");
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        continue;
                    }
                },
            };
            let gateway = self.clone();
            let public = public.clone();
            tokio::spawn(async move {
                let service = service_fn(|request: Request<Incoming>| {
                    let target = public
                        .as_ref()
                        .and_then(|public| {
                            let host = request.headers().get(header::HOST)?.to_str().ok()?;
                            if gateway.origin.strip_prefix("http://") == Some(host) {
                                return None;
                            }
                            public.lock().unwrap().clone()
                        })
                        .unwrap_or_else(|| gateway.clone());
                    async move { Ok::<_, Infallible>(target.handle(request, peer.ip()).await) }
                });
                let connection = http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(10))
                    .serve_connection(TokioIo::new(socket), service)
                    .with_upgrades();
                tokio::select! {
                    _ = gateway.closed.cancelled() => {},
                    _ = connection => {},
                }
            });
        }
    }

    async fn handle(&self, request: Request<Incoming>, peer: IpAddr) -> Response<Body> {
        if self.closed.is_cancelled() {
            return response(StatusCode::SERVICE_UNAVAILABLE, "分享入口已关闭");
        }
        let headers = request.headers();
        let public = self
            .public
            .as_ref()
            .and_then(|state| state.lock().unwrap().url.clone());
        let (origin, authority) = match public.as_deref() {
            Some(origin) => (origin, origin.strip_prefix("https://").unwrap()),
            None if self.access == Access::Public => {
                return response(StatusCode::SERVICE_UNAVAILABLE, "公网隧道尚未就绪");
            }
            None => (
                self.origin.as_str(),
                self.origin.strip_prefix("http://").unwrap(),
            ),
        };
        if headers
            .get(header::HOST)
            .and_then(|value| value.to_str().ok())
            != Some(authority)
        {
            return response(StatusCode::MISDIRECTED_REQUEST, "分享地址不匹配");
        }
        if headers
            .get(header::ORIGIN)
            .is_some_and(|value| value != origin)
            || (headers
                .get("sec-fetch-site")
                .is_some_and(|value| value == "cross-site")
                && headers
                    .get("sec-fetch-mode")
                    .is_none_or(|value| value != "navigate"))
            || request.uri().authority().is_some()
            || matches!(*request.method(), Method::CONNECT | Method::TRACE)
        {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let path = request.uri().path();
        let query = request.uri().query();
        if headers
            .get("x-wingmate-host-id")
            .is_some_and(|id| id != self.manager.host_id.to_string().as_str())
        {
            return response(StatusCode::CONFLICT, "主机身份已变化，请重新连接");
        }
        let root_navigation = request.method() == Method::GET && path == "/";
        let pairing_link = root_navigation && query.is_some_and(|query| query.starts_with("auth="));
        let wants_html = headers.get(header::ACCEPT).is_some_and(|value| {
            value
                .to_str()
                .is_ok_and(|value| value.contains("text/html"))
        });
        if request.method() == Method::POST && path == "/" && query == Some("auth") {
            return self.pair(request, peer, public.as_deref()).await;
        }
        if request.method() == Method::GET && path == "/_wingmate" {
            return json(serde_json::json!({
                "product": "wingmate", "transport": self.access,
                "host_id": self.manager.host_id, "name": self.host_name.as_ref(),
                "password": self.access == Access::Lan && self.auth.lock().unwrap().password.is_some(),
            }));
        }
        if request.method() == Method::GET && path == "/_wingmate/open" {
            return html(
                StatusCode::OK,
                "<!doctype html><meta charset=utf-8><script>location.replace('/')</script>",
            );
        }
        if request.method() == Method::GET
            && matches!(path, "/_wingmate/hosts" | "/_wingmate/host-connect")
        {
            let mut reply = html(StatusCode::OK, include_str!("gateway/hosts.html"));
            if path == "/_wingmate/hosts" {
                reply.headers_mut().insert(
                    header::REFERRER_POLICY,
                    header::HeaderValue::from_static("origin"),
                );
            }
            return reply;
        }
        if request.method() == Method::GET && path == "/_wingmate/hosts.js" {
            return content(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("gateway/hosts.js")),
            );
        }
        if request.method() == Method::GET && path == "/_wingmate/shell.css" {
            return content(
                StatusCode::OK,
                "text/css; charset=utf-8",
                Bytes::from_static(include_bytes!("../../../apps/launcher/shell.css")),
            );
        }
        if request.method() == Method::GET && path == "/_wingmate/motion.css" {
            return content(
                StatusCode::OK,
                "text/css; charset=utf-8",
                Bytes::from_static(include_bytes!("../../../packages/motion/motion.css")),
            );
        }
        if request.method() == Method::GET && path == "/_wingmate/motion/core.js" {
            return content(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../../../packages/motion/core.js")),
            );
        }
        if request.method() == Method::GET && path == "/_wingmate/errors/errors.css" {
            return content(
                StatusCode::OK,
                "text/css; charset=utf-8",
                Bytes::from_static(include_bytes!("../../../packages/errors/errors.css")),
            );
        }
        if request.method() == Method::GET && path == "/_wingmate/errors/core.js" {
            return content(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../../../packages/errors/core.js")),
            );
        }
        if request.method() == Method::GET && path == "/_wingmate/errors/dom.js" {
            return content(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../../../packages/errors/dom.js")),
            );
        }
        if request.method() == Method::GET && path == "/_wingmate/logo.svg" {
            return content(
                StatusCode::OK,
                "image/svg+xml",
                Bytes::from_static(include_bytes!("../../../src-tauri/icons/logo.svg")),
            );
        }
        if self.access == Access::Local
            && request.method() == Method::GET
            && path == "/oauth/callback"
            && !headers.contains_key(header::UPGRADE)
        {
            let Ok(callback) =
                serde_urlencoded::from_str::<proxy::Callback>(query.unwrap_or_default())
            else {
                return response(StatusCode::BAD_REQUEST, "授权回调无效");
            };
            let Ok(Some(state)) = self.snapshot().await else {
                return response(StatusCode::SERVICE_UNAVAILABLE, "业务后台未就绪");
            };
            return self.upstream.callback(&state, authority, callback).await;
        }
        let session = request_cookie(headers, &self.cookie)
            .and_then(|token| {
                self.auth
                    .lock()
                    .unwrap()
                    .sessions
                    .get(&session_key(token, public.as_deref()))
                    .filter(|session| session.grant.access == self.access)
                    .cloned()
            })
            .filter(Session::active);
        if request.method() == Method::GET && path == "/_wingmate/session" {
            return if session.is_some() {
                self.session_status()
            } else {
                response(StatusCode::UNAUTHORIZED, "")
            };
        }
        if request.method() == Method::POST && path == "/_wingmate/logout" {
            if headers.get(header::ORIGIN).is_none() {
                return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
            }
            return self.logout(session).await;
        }
        if request.method() == Method::POST && path == "/_wingmate/session/challenge" {
            return self.exchange_challenge(headers, peer, origin);
        }
        if request.method() == Method::POST && path == "/_wingmate/session/exchange" {
            return self
                .exchange_session(request, peer, origin, public.as_deref())
                .await;
        }
        if request.method() == Method::POST && path == "/_wingmate/login" {
            if self.access != Access::Lan {
                return response(StatusCode::NOT_FOUND, "此入口不接受局域网密码");
            }
            if headers.get(header::ORIGIN).is_none() {
                return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
            }
            let Some(binding) = self.auth_binding(headers) else {
                return response(StatusCode::BAD_REQUEST, "客户端身份无效");
            };
            if session.is_some() && binding.kind == DeviceKind::Browser {
                return response(StatusCode::NO_CONTENT, "");
            }
            return self.login(request.into_body(), peer, binding).await;
        }
        if request.method() == Method::GET
            && path == "/_wingmate/desktop"
            && self.access == Access::Local
        {
            return self.desktop_session(query, session).await;
        }
        let Some(session) = session else {
            if pairing_link {
                return html(StatusCode::OK, PAIR_PAGE);
            }
            if root_navigation && (wants_html || query == Some("pair=1")) {
                if self.access == Access::Lan && self.auth.lock().unwrap().password.is_some() {
                    return html(StatusCode::UNAUTHORIZED, include_str!("gateway/login.html"));
                }
                return html(StatusCode::UNAUTHORIZED, PAIR_PAGE);
            }
            return response(StatusCode::UNAUTHORIZED, "请从主机获取新的配对链接");
        };
        if pairing_link {
            // A WebView may reopen the original one-time link while its cookie is still valid.
            let mut reply = response(StatusCode::SEE_OTHER, "");
            reply
                .headers_mut()
                .insert(header::LOCATION, header::HeaderValue::from_static("/"));
            return reply;
        }
        if (path == "/_wingmate" || path.starts_with("/_wingmate/")) && path != "/_wingmate/status"
        {
            return match (request.method(), path) {
                (&Method::GET, "/_wingmate/routes") => match self.control.upgrade() {
                    Some(control) => {
                        control
                            .routes
                            .poll(self.manager.host_id, query, &session, &self.closed)
                            .await
                    }
                    None => response(StatusCode::SERVICE_UNAVAILABLE, "管理服务正在退出"),
                },
                (&Method::GET, "/_wingmate/recovery") => recovery(),
                (&Method::GET, "/_wingmate/home.js") => content(
                    StatusCode::OK,
                    "text/javascript; charset=utf-8",
                    Bytes::from_static(include_bytes!("../../../apps/launcher/home.js")),
                ),
                (&Method::POST, "/_wingmate/oauth/handoff") => self.handoff(request, session).await,
                (&Method::POST, "/_wingmate/oauth/callback") => {
                    self.oauth_callback(request, session).await
                }
                (&Method::POST, "/_wingmate/manage") => self.manage(request, session).await,
                (&Method::GET, "/_wingmate/update") => {
                    match crate::update::view(&self.manager.home) {
                        Ok(view) => json(serde_json::json!(view)),
                        Err(_) => {
                            response(StatusCode::INTERNAL_SERVER_ERROR, "无法读取主机更新状态")
                        }
                    }
                }
                (&Method::POST, "/_wingmate/update") => self.update_host(request, session).await,
                (&Method::POST, "/_wingmate/device-key") => self.device_key(headers, &session),
                (&Method::POST, "/_wingmate/share") => self.share(request, session).await,
                _ => response(StatusCode::NOT_FOUND, ""),
            };
        }
        let Ok(snapshot) = self.snapshot().await else {
            return response(StatusCode::BAD_GATEWAY, "无法读取业务后台状态");
        };
        if path == "/_wingmate/status" {
            return if request.method() == Method::GET {
                self.business_status(snapshot.as_ref())
            } else {
                response(StatusCode::METHOD_NOT_ALLOWED, "")
            };
        }
        if let Some(state) = snapshot.filter(|state| state.url.is_some()) {
            return self
                .upstream
                .forward(request, state, session, self.closed.clone())
                .await;
        }
        if request.method() == Method::GET && wants_html {
            return recovery();
        }
        response(StatusCode::SERVICE_UNAVAILABLE, "业务后台未就绪")
    }

    async fn snapshot(&self) -> Result<Option<engine::Snapshot>> {
        let manager = self.manager.clone();
        tokio::task::spawn_blocking(move || manager.business_status()).await?
    }

    async fn share(&self, request: Request<Incoming>, session: Session) -> Response<Body> {
        if request.headers().get(header::ORIGIN).is_none() {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let binding = self.browser_binding(request.headers());
        let command = match bounded(request.into_body(), 4096).await {
            Some(body) => serde_json::from_slice::<WebShareCommand>(&body).ok(),
            None => None,
        };
        let command = match command {
            Some(WebShareCommand::Status) => Command::Status,
            Some(WebShareCommand::Enable { address }) => Command::Enable { address },
            Some(WebShareCommand::Disable) => Command::Disable,
            Some(WebShareCommand::Pair) => Command::Pair,
            Some(WebShareCommand::LanPasswordSet { password }) => Command::LanPasswordSet {
                password,
                recoverable: false,
            },
            Some(WebShareCommand::LanPasswordDisable) => Command::LanPasswordDisable,
            Some(WebShareCommand::TunnelConfigure { hostname, token }) => {
                Command::TunnelConfigure { hostname, token }
            }
            Some(WebShareCommand::TunnelStart { mode }) => Command::TunnelStart { mode },
            Some(WebShareCommand::TunnelStop) => Command::TunnelStop,
            Some(WebShareCommand::TunnelPair { long_lived }) => Command::TunnelPair { long_lived },
            Some(WebShareCommand::TunnelRevoke) => Command::TunnelRevoke,
            Some(WebShareCommand::Revoke { device_id }) if device_id != session.grant.device_id => {
                Command::Revoke { device_id }
            }
            Some(WebShareCommand::LinkDevice { code }) => {
                return self.link_device(&session, binding, code);
            }
            _ => return response(StatusCode::BAD_REQUEST, "分享操作无效"),
        };
        let Some(control) = self.control.upgrade() else {
            return response(StatusCode::SERVICE_UNAVAILABLE, "管理服务正在退出");
        };
        let current = session.grant.device_id;
        let closed = self.closed.clone();
        let result = tokio::task::spawn_blocking(move || {
            control.call_as(command, Some((&session, &closed)))
        })
        .await;
        match result {
            Ok(Ok(status)) => json(serde_json::json!({
                "host_id": status.host_id,
                "host_name": status.host_name,
                "access": self.access,
                "address": status.address,
                "lan_addresses": status.lan_addresses,
                "lan_endpoints": status.lan_endpoints,
                "lan_enabled": status.lan_enabled,
                "web_error": status.web_error,
                "lan_password_enabled": status.lan_password_enabled,
                "pairings": status.pairings,
                "pairing_code": status.pairing_code,
                "pairing_expires_at": status.pairing_expires_at,
                "lan_pairing_id": status.lan_pairing_id,
                "tunnel_pairing_id": status.tunnel_pairing_id,
                "tunnel_invite_expires_at": status.tunnel_invite_expires_at,
                "tunnel": status.tunnel,
                "devices": status.devices,
                "current_device_id": current,
            })),
            Ok(Err(error)) => error_response(
                StatusCode::CONFLICT,
                ErrorInfo::from_error(&error, "conflict"),
            ),
            Err(_) => response(StatusCode::INTERNAL_SERVER_ERROR, "无法管理分享"),
        }
    }

    fn link_device(
        &self,
        session: &Session,
        binding: Binding,
        code: Option<Uuid>,
    ) -> Response<Body> {
        let mut auth = self.auth.lock().unwrap();
        if self.closed.is_cancelled()
            || !auth.sessions.get(&session.key).is_some_and(|current| {
                current.active() && current.grant.kind == DeviceKind::Browser
            })
        {
            return response(StatusCode::FORBIDDEN, "请在已配对的浏览器中关联设备");
        }
        let now = Instant::now();
        auth.device_links.retain(|_, link| link.deadline > now);
        let Some(code) = code else {
            let id = binding.id(self.manager.host_id);
            if !matches!(
                auth.bind(&self.manager.home, session, id, binding.kind),
                Ok(true)
            ) {
                return response(StatusCode::INTERNAL_SERVER_ERROR, "无法保存配对设备");
            }
            auth.device_links
                .retain(|_, link| link.source != session.key);
            let code = Uuid::new_v4();
            auth.device_links.insert(
                code,
                DeviceLink {
                    binding,
                    source: session.key.clone(),
                    deadline: now + PAIR_AGE,
                },
            );
            let mut reply = json(serde_json::json!({"code": code}));
            self.set_binding_cookie(&mut reply, binding);
            return reply;
        };
        let Some(link) = auth.device_links.get(&code) else {
            return response(StatusCode::BAD_REQUEST, "关联码已失效");
        };
        let binding = link.binding;
        let id = binding.id(self.manager.host_id);
        if !auth.sessions.get(&link.source).is_some_and(|source| {
            source.active() && source.grant.device_id == id && source.key != session.key
        }) {
            return response(StatusCode::BAD_REQUEST, "关联码已失效");
        }
        if !matches!(
            auth.bind(&self.manager.home, session, id, binding.kind),
            Ok(true)
        ) {
            return response(StatusCode::INTERNAL_SERVER_ERROR, "无法保存配对设备");
        }
        auth.device_links.remove(&code);
        let mut reply = json(serde_json::json!({"device_id": id}));
        self.set_binding_cookie(&mut reply, binding);
        reply
    }

    async fn logout(&self, session: Option<Session>) -> Response<Body> {
        if let Some(session) = session {
            let Some(control) = self.control.upgrade() else {
                return response(StatusCode::SERVICE_UNAVAILABLE, "管理服务正在退出");
            };
            let result = tokio::task::spawn_blocking(move || {
                let _web = control.web.lock().unwrap();
                control
                    .auth
                    .lock()
                    .unwrap()
                    .revoke(&control.manager.home, |target| target.key == session.key)
            })
            .await;
            if !matches!(result, Ok(Ok(()))) {
                return response(StatusCode::INTERNAL_SERVER_ERROR, "无法退出主机，请重试");
            }
        }
        let mut reply = response(StatusCode::NO_CONTENT, "");
        self.session_cookie(&mut reply, "", 0);
        reply
    }

    async fn oauth_callback(&self, request: Request<Incoming>, session: Session) -> Response<Body> {
        #[derive(Deserialize)]
        struct Submission {
            host_id: Uuid,
            instance: String,
            port: std::num::NonZeroU16,
            callback: proxy::Callback,
        }

        if !request.headers().contains_key(header::ORIGIN) {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let Some(submission) = bounded(request.into_body(), 16384)
            .await
            .and_then(|bytes| serde_json::from_slice::<Submission>(&bytes).ok())
        else {
            return response(StatusCode::BAD_REQUEST, "授权回调无效");
        };
        let Ok(Some(state)) = self.snapshot().await else {
            return response(StatusCode::SERVICE_UNAVAILABLE, "业务后台未就绪");
        };
        if submission.host_id != self.manager.host_id || state.instance != submission.instance {
            return response(StatusCode::CONFLICT, "主机或后台实例已变化，请重新登录");
        }
        // The browser port identifies the expected Host only. Never dial a supplied address.
        let authority = format!("127.0.0.1:{}", submission.port);
        tokio::select! {
            biased;
            _ = session.ended() => response(StatusCode::UNAUTHORIZED, "连接已撤销或过期"),
            reply = self.upstream.callback(&state, &authority, submission.callback) => reply,
        }
    }

    async fn manage(&self, request: Request<Incoming>, session: Session) -> Response<Body> {
        if request.headers().get(header::ORIGIN).is_none() {
            return response(StatusCode::FORBIDDEN, "");
        }
        let Some(body) = bounded(request.into_body(), 4096).await else {
            return response(StatusCode::BAD_REQUEST, "管理请求无效");
        };
        let Ok(command) = serde_json::from_slice::<host::Request>(&body) else {
            return response(StatusCode::BAD_REQUEST, "管理请求无效");
        };
        match (
            command.action.as_str(),
            command.expected_instance.as_deref(),
        ) {
            ("start", None) => {}
            ("stop" | "restart", Some(instance)) if !instance.is_empty() => {}
            _ => return response(StatusCode::BAD_REQUEST, "管理操作或实例无效"),
        }
        let manager = self.manager.clone();
        let closed = self.closed.clone();
        let result = tokio::task::spawn_blocking(move || -> Result<host::Status> {
            anyhow::ensure!(
                !closed.is_cancelled() && session.active(),
                "连接已撤销或过期"
            );
            manager.execute(command)
        })
        .await;
        match result {
            Ok(Ok(status)) => self.business_status(status.business.as_ref()),
            _ => response(
                StatusCode::CONFLICT,
                "后台操作未完成，请确认主机当前状态后重试",
            ),
        }
    }

    async fn update_host(&self, request: Request<Incoming>, session: Session) -> Response<Body> {
        if request.headers().get(header::ORIGIN).is_none() {
            return response(StatusCode::FORBIDDEN, "");
        }
        let Some(bytes) = bounded(request.into_body(), 4096).await else {
            return response(StatusCode::BAD_REQUEST, "更新请求无效");
        };
        let Ok(action) = serde_json::from_slice::<crate::update::Action>(&bytes) else {
            return response(StatusCode::BAD_REQUEST, "更新请求无效");
        };
        let manager = self.manager.clone();
        let closed = self.closed.clone();
        let result = tokio::task::spawn_blocking(move || {
            anyhow::ensure!(
                !closed.is_cancelled() && session.active(),
                "连接已撤销或过期"
            );
            if matches!(action, crate::update::Action::Cancel) {
                crate::update::cancel(&manager.home)
            } else {
                let status = manager.execute(host::Request {
                    action: "status".into(),
                    expected_instance: None,
                })?;
                crate::update::submit(
                    &manager.home,
                    crate::update::Request {
                        action,
                        service: status.instance,
                        business: status.business.map(|state| state.instance),
                        version: Some(crate::update::VERSION.into()),
                    },
                )
            }
        })
        .await;
        match result {
            Ok(Ok(())) => response(StatusCode::ACCEPTED, ""),
            Ok(Err(error)) => error_response(
                StatusCode::CONFLICT,
                ErrorInfo::from_error(&error, "conflict"),
            ),
            Err(_) => response(StatusCode::INTERNAL_SERVER_ERROR, "主机更新未启动"),
        }
    }

    async fn login(&self, body: Incoming, peer: IpAddr, binding: Binding) -> Response<Body> {
        let Some(bytes) = bounded(body, password::MAX_BYTES)
            .await
            .filter(|body| !body.is_empty())
        else {
            return response(StatusCode::BAD_REQUEST, "密码无效");
        };
        let Ok(permit) = self.login_workers.clone().try_acquire_owned() else {
            return response(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，请稍后重试");
        };
        let hash = {
            let mut auth = self.auth.lock().unwrap();
            let Some(hash) = auth.password.as_ref().map(|password| password.hash.clone()) else {
                return response(StatusCode::NOT_FOUND, "请从主机获取配对链接");
            };
            if !record_attempt(&mut auth.attempts, peer, Instant::now()) {
                return response(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，请稍后重试");
            }
            hash
        };
        let Ok((hash, valid)) = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let valid = password::matches(&hash, &bytes);
            (hash, valid)
        })
        .await
        else {
            return response(StatusCode::INTERNAL_SERVER_ERROR, "无法验证密码");
        };
        let mut auth = self.auth.lock().unwrap();
        if self.closed.is_cancelled() {
            return response(StatusCode::SERVICE_UNAVAILABLE, "分享入口已关闭");
        }
        if !valid
            || !auth
                .password
                .as_ref()
                .is_some_and(|password| password.hash == hash)
        {
            return response(StatusCode::UNAUTHORIZED, "密码错误，请重试");
        }
        match auth.issue_session(
            &self.manager.home,
            Access::Lan,
            None,
            (binding.id(self.manager.host_id), binding.kind),
            false,
        ) {
            Ok((token, device_key)) => {
                auth.attempts.remove(&peer);
                self.auth_reply(token, binding, device_key.as_deref())
            }
            Err(error) => {
                eprintln!("无法保存局域网设备：{error:#}");
                response(StatusCode::INTERNAL_SERVER_ERROR, "无法保存配对设备")
            }
        }
    }

    async fn pair(
        &self,
        request: Request<Incoming>,
        peer: IpAddr,
        public_origin: Option<&str>,
    ) -> Response<Body> {
        if request.headers().get(header::ORIGIN).is_none() {
            return response(StatusCode::FORBIDDEN, "");
        }
        let Some(binding) = self.auth_binding(request.headers()) else {
            return response(StatusCode::BAD_REQUEST, "客户端身份无效");
        };
        let Some(bytes) = bounded(request.into_body(), 64).await else {
            return response(StatusCode::BAD_REQUEST, "配对请求无效");
        };
        let Some(secret) = std::str::from_utf8(&bytes).ok().and_then(|text| {
            parse_pairing_secret(text, matches!(self.access, Access::Local | Access::Lan))
        }) else {
            return response(StatusCode::BAD_REQUEST, "配对请求无效");
        };
        let is_short_code = matches!(secret, PairingSecret::ShortCode(_));
        let token = {
            let mut auth = self.auth.lock().unwrap();
            if self.closed.is_cancelled() {
                return response(StatusCode::SERVICE_UNAVAILABLE, "分享入口已关闭");
            }
            auth.exchange(
                &self.manager.home,
                self.access,
                &secret,
                peer,
                public_origin,
                (binding.id(self.manager.host_id), binding.kind),
            )
        };
        match token {
            Ok(ExchangeResult::Issued(token, device_key)) => {
                self.auth_reply(token, binding, device_key.as_deref())
            }
            Ok(ExchangeResult::RateLimited) => {
                response(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，请稍后重试")
            }
            Ok(ExchangeResult::Invalid) => response(
                StatusCode::UNAUTHORIZED,
                if is_short_code {
                    "配对码无效或已失效，请在主机重新生成"
                } else {
                    "配对链接已失效，请从主机重新获取"
                },
            ),
            Err(error) => {
                eprintln!("无法保存配对设备：{error:#}");
                response(StatusCode::INTERNAL_SERVER_ERROR, "无法保存配对设备")
            }
        }
    }

    fn device_key(&self, headers: &header::HeaderMap, session: &Session) -> Response<Body> {
        if headers.get(header::ORIGIN).is_none() {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let Some(binding) = self.native_binding(headers).filter(|binding| {
            binding.id(self.manager.host_id) == session.grant.device_id
                && binding.kind == session.grant.kind
        }) else {
            return response(StatusCode::FORBIDDEN, "客户端身份无效");
        };
        let mut auth = self.auth.lock().unwrap();
        if self.closed.is_cancelled()
            || !auth.sessions.get(&session.key).is_some_and(Session::active)
        {
            return response(StatusCode::UNAUTHORIZED, "配对会话已失效");
        }
        match auth.ensure_device_key(
            &self.manager.home,
            session.grant.device_id,
            binding.kind,
            session.grant.paired_at,
            session.grant.expires_at,
        ) {
            Ok((key, expires_at)) => json(serde_json::json!({
                "key": key,
                "expires_at": expires_at,
            })),
            Err(error) => {
                eprintln!("无法保存设备授权：{error:#}");
                response(StatusCode::INTERNAL_SERVER_ERROR, "无法保存设备授权")
            }
        }
    }

    fn exchange_challenge(
        &self,
        headers: &header::HeaderMap,
        peer: IpAddr,
        origin: &str,
    ) -> Response<Body> {
        if !matches!(self.access, Access::Lan | Access::Public) {
            return response(StatusCode::NOT_FOUND, "此入口不支持切换认证");
        }
        if headers.get(header::ORIGIN).is_none() {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let Some(binding) = self.native_binding(headers) else {
            return response(StatusCode::BAD_REQUEST, "客户端身份无效");
        };
        let now_instant = Instant::now();
        let mut auth = self.auth.lock().unwrap();
        if self.closed.is_cancelled() {
            return response(StatusCode::SERVICE_UNAVAILABLE, "分享入口已关闭");
        }
        if !record_attempt_with_limit(
            &mut auth.challenge_attempts,
            (self.access, peer),
            now_instant,
            30,
        ) {
            return response(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，请稍后重试");
        }
        auth.exchange_challenges
            .retain(|_, challenge| challenge.deadline > now_instant);
        if auth.exchange_challenges.len() >= 256 {
            return response(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，请稍后重试");
        }
        let nonce = Uuid::new_v4();
        auth.exchange_challenges.insert(
            nonce,
            ExchangeChallenge {
                device_id: binding.id(self.manager.host_id),
                kind: binding.kind,
                access: self.access,
                origin: origin.to_owned(),
                deadline: now_instant + EXCHANGE_CHALLENGE_AGE,
            },
        );
        json(serde_json::json!({ "nonce": nonce }))
    }

    async fn exchange_session(
        &self,
        request: Request<Incoming>,
        peer: IpAddr,
        origin: &str,
        public_origin: Option<&str>,
    ) -> Response<Body> {
        #[derive(Deserialize)]
        struct ExchangePayload {
            nonce: Uuid,
            proof: String,
        }

        if !matches!(self.access, Access::Lan | Access::Public) {
            return response(StatusCode::NOT_FOUND, "此入口不支持切换认证");
        }
        if request.headers().get(header::ORIGIN).is_none() {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let Some(binding) = self.native_binding(request.headers()) else {
            return response(StatusCode::BAD_REQUEST, "客户端身份无效");
        };
        let Some(bytes) = bounded(request.into_body(), 512).await else {
            return response(StatusCode::BAD_REQUEST, "切换请求无效");
        };
        let Ok(payload) = serde_json::from_slice::<ExchangePayload>(&bytes) else {
            return response(StatusCode::BAD_REQUEST, "切换请求无效");
        };
        if payload.proof.len() != 64 || !payload.proof.bytes().all(|b| b.is_ascii_hexdigit()) {
            return response(StatusCode::BAD_REQUEST, "切换请求无效");
        }
        let proof = payload.proof.to_ascii_lowercase();
        let device_id = binding.id(self.manager.host_id);
        let now_instant = Instant::now();
        let mut auth = self.auth.lock().unwrap();
        if self.closed.is_cancelled() {
            return response(StatusCode::SERVICE_UNAVAILABLE, "分享入口已关闭");
        }
        if is_rate_limited(
            &mut auth.exchange_attempts,
            &(self.access, peer),
            now_instant,
            5,
        ) {
            return response(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，请稍后重试");
        }
        auth.exchange_challenges
            .retain(|_, challenge| challenge.deadline > now_instant);
        let Some(challenge) = auth.exchange_challenges.remove(&payload.nonce) else {
            if !record_attempt(
                &mut auth.exchange_attempts,
                (self.access, peer),
                now_instant,
            ) {
                return response(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，请稍后重试");
            }
            return response(StatusCode::UNAUTHORIZED, "切换凭据已失效，请重试");
        };
        let valid_challenge = challenge.device_id == device_id
            && challenge.kind == binding.kind
            && challenge.access == self.access
            && challenge.origin == origin;
        let device_key = valid_challenge
            .then(|| {
                auth.device_keys
                    .get(&device_id)
                    .filter(|key| key.active() && key.kind == binding.kind)
                    .cloned()
            })
            .flatten();
        let matched = device_key.as_ref().is_some_and(|key| {
            let message = format!("{}\n{origin}\n{}", self.manager.host_id, payload.nonce);
            let expected = hmac_sha256_hex(&key.secret, &message);
            constant_time_eq(&expected, &proof)
        });
        let Some(device_key) = device_key.filter(|_| matched) else {
            if !record_attempt(
                &mut auth.exchange_attempts,
                (self.access, peer),
                now_instant,
            ) {
                return response(StatusCode::TOO_MANY_REQUESTS, "尝试次数过多，请稍后重试");
            }
            return response(StatusCode::UNAUTHORIZED, "设备授权已失效，请重新配对");
        };
        let remaining = device_key.expires_at.saturating_sub(now());
        if remaining == 0 {
            return response(StatusCode::UNAUTHORIZED, "设备授权已过期，请重新配对");
        }
        match auth.issue_session_until(
            &self.manager.home,
            self.access,
            public_origin,
            (device_id, binding.kind),
            device_key.paired_at,
            device_key.expires_at,
            false,
            false,
        ) {
            Ok((token, _)) => {
                auth.exchange_attempts.remove(&(self.access, peer));
                let mut reply = self.session_status();
                self.session_cookie(&mut reply, &token.to_string(), remaining);
                reply
            }
            Err(error) => {
                eprintln!("无法保存切换会话：{error:#}");
                response(StatusCode::INTERNAL_SERVER_ERROR, "无法保存配对设备")
            }
        }
    }

    async fn desktop_session(
        &self,
        query: Option<&str>,
        session: Option<Session>,
    ) -> Response<Body> {
        let Some(ticket) = query
            .and_then(|query| query.strip_prefix("ticket="))
            .and_then(|value| Uuid::parse_str(value).ok())
        else {
            return response(StatusCode::BAD_REQUEST, "桌面连接凭据无效");
        };
        let pending = self.auth.lock().unwrap().desktop_tickets.remove(&ticket);
        let Some(pending) = pending.filter(|pending| pending.deadline > Instant::now()) else {
            return response(StatusCode::UNAUTHORIZED, "桌面连接凭据已失效");
        };
        let manager = self.manager.clone();
        match tokio::task::spawn_blocking(move || manager.business_status()).await {
            Ok(Ok(Some(state)))
                if state.phase == "running" && state.instance == pending.instance => {}
            Ok(Ok(_)) => return response(StatusCode::CONFLICT, "业务后台实例已更换，请重新连接"),
            _ => return response(StatusCode::BAD_GATEWAY, "无法读取业务后台状态"),
        }
        let mut auth = self.auth.lock().unwrap();
        if self.closed.is_cancelled() {
            return response(StatusCode::SERVICE_UNAVAILABLE, "本机 Web 入口已关闭");
        }
        // Start a same-origin navigation so WebKit sends the Strict cookie.
        let mut reply = html(
            StatusCode::OK,
            "<!doctype html><meta charset=utf-8><script>location.replace('/')</script>",
        );
        let Ok(device_id) = host::desktop_device_id(&self.manager.home, self.manager.host_id)
        else {
            return response(StatusCode::INTERNAL_SERVER_ERROR, "无法读取桌面客户端身份");
        };
        if let Some(session) = session {
            match auth.bind(&self.manager.home, &session, device_id, DeviceKind::Desktop) {
                Ok(true) => return reply,
                Ok(false) => {}
                Err(_) => return response(StatusCode::INTERNAL_SERVER_ERROR, "无法保存客户端身份"),
            }
        }
        match auth.issue_session(
            &self.manager.home,
            Access::Local,
            None,
            (device_id, DeviceKind::Desktop),
            false,
        ) {
            Ok((token, _)) => {
                self.set_cookie(&mut reply, token);
                reply
            }
            Err(error) => {
                eprintln!("无法建立桌面会话：{error:#}");
                response(StatusCode::INTERNAL_SERVER_ERROR, "无法建立桌面会话")
            }
        }
    }

    fn set_cookie(&self, reply: &mut Response<Body>, token: Uuid) {
        self.session_cookie(reply, &token.to_string(), SESSION_AGE);
    }

    fn auth_reply(
        &self,
        token: Uuid,
        binding: Binding,
        device_key: Option<&str>,
    ) -> Response<Body> {
        let mut reply = response(StatusCode::NO_CONTENT, "");
        self.set_cookie(&mut reply, token);
        if binding.kind == DeviceKind::Browser {
            self.set_binding_cookie(&mut reply, binding);
        }
        if let Some(key) = device_key {
            reply.headers_mut().insert(
                "x-wingmate-device-key",
                header::HeaderValue::from_str(key).unwrap(),
            );
        }
        reply
    }

    fn binding_cookie(&self) -> String {
        format!("wingmate_device_{}", self.manager.host_id.simple())
    }

    fn browser_binding(&self, headers: &header::HeaderMap) -> Binding {
        Binding {
            proof: request_cookie(headers, &self.binding_cookie()).unwrap_or_else(Uuid::new_v4),
            kind: DeviceKind::Browser,
        }
    }

    fn set_binding_cookie(&self, reply: &mut Response<Body>, binding: Binding) {
        let secure = if self.access == Access::Public {
            "; Secure"
        } else {
            ""
        };
        reply.headers_mut().append(
            header::SET_COOKIE,
            format!(
                "{}={}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict{secure}",
                self.binding_cookie(),
                binding.proof,
            )
            .parse()
            .unwrap(),
        );
    }

    fn session_status(&self) -> Response<Body> {
        let mut reply = response(StatusCode::NO_CONTENT, "");
        reply.headers_mut().insert(
            "x-wingmate-host-id",
            self.manager.host_id.to_string().parse().unwrap(),
        );
        reply
    }

    fn native_binding(&self, headers: &header::HeaderMap) -> Option<Binding> {
        let device = headers.get("x-wingmate-device")?;
        // handle has already checked the host ID when present.
        headers.get("x-wingmate-host-id")?;
        let (kind, proof) = device.to_str().ok()?.split_once(':')?;
        Some(Binding {
            proof: Uuid::parse_str(proof).ok()?,
            kind: match kind {
                "desktop" => DeviceKind::Desktop,
                "android" => DeviceKind::Android,
                _ => return None,
            },
        })
    }

    fn auth_binding(&self, headers: &header::HeaderMap) -> Option<Binding> {
        if headers.contains_key("x-wingmate-device") {
            self.native_binding(headers)
        } else {
            Some(self.browser_binding(headers))
        }
    }

    fn session_cookie(&self, reply: &mut Response<Body>, token: &str, age: u64) {
        let secure = if self.access == Access::Public {
            "; Secure"
        } else {
            ""
        };
        reply.headers_mut().insert(
            header::SET_COOKIE,
            format!(
                "{}={token}; Path=/; Max-Age={age}; HttpOnly; SameSite=Strict{secure}",
                self.cookie
            )
            .parse()
            .unwrap(),
        );
    }

    fn business_status(&self, snapshot: Option<&engine::Snapshot>) -> Response<Body> {
        let dsh_origin = snapshot
            .filter(|_| self.access == Access::Local)
            .and_then(|state| state.url.as_deref())
            .and_then(|url| reqwest::Url::parse(url).ok())
            .map(|url| url.origin().ascii_serialization());
        let phase = snapshot.map_or_else(
            || {
                if crate::update::switching(&self.manager.home) {
                    "starting"
                } else {
                    "stopped"
                }
            },
            |state| state.phase.as_str(),
        );
        json(serde_json::json!({
            "product": "wingmate",
            "phase": phase,
            "instance": snapshot.map(|state| &state.instance),
            "dsh_origin": dsh_origin,
            "transport": self.access,
            "name": self.host_name.as_ref(),
            "share_management": true,
            "oauth_callback": true,
        }))
    }
}

async fn bounded(body: Incoming, limit: usize) -> Option<Bytes> {
    tokio::time::timeout(Duration::from_secs(5), Limited::new(body, limit).collect())
        .await
        .ok()?
        .ok()
        .map(|body| body.to_bytes())
}

fn json(value: serde_json::Value) -> Response<Body> {
    content(
        StatusCode::OK,
        "application/json",
        Bytes::from(value.to_string()),
    )
}

fn error_response(status: StatusCode, info: ErrorInfo) -> Response<Body> {
    let body = serde_json::to_vec(&info.envelope()).expect("ErrorEnvelope must serialize");
    content(status, "application/json; charset=utf-8", Bytes::from(body))
}

fn response(status: StatusCode, text: &'static str) -> Response<Body> {
    if status.is_client_error() || status.is_server_error() {
        return error_response(status, ErrorInfo::from_status(status.as_u16(), text));
    }
    content(
        status,
        "text/plain; charset=utf-8",
        Bytes::from_static(text.as_bytes()),
    )
}

fn content(status: StatusCode, media: &'static str, body: Bytes) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, media)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::REFERRER_POLICY, "no-referrer")
        .body(
            Full::new(body)
                .map_err(|never| match never {})
                .boxed_unsync(),
        )
        .unwrap()
}

fn recovery() -> Response<Body> {
    html(
        StatusCode::OK,
        include_str!("../../../apps/launcher/index.html"),
    )
}

fn html(status: StatusCode, text: &'static str) -> Response<Body> {
    let mut reply = content(
        status,
        "text/html; charset=utf-8",
        Bytes::from_static(text.as_bytes()),
    );
    reply.headers_mut().insert(header::CONTENT_SECURITY_POLICY, header::HeaderValue::from_static(
        "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"));
    reply
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_legacy_grants_without_losing_current_grants_or_named_invite() -> Result<()> {
        let home = tempfile::tempdir()?;
        let path = home.path().join("share-devices.json");
        let legacy_id = Uuid::new_v4();
        let current_id = Uuid::new_v4();
        let expires_at = now() + 60;
        let legacy = serde_json::json!({
            "id": legacy_id, "paired_at": now(), "expires_at": expires_at, "access": "lan",
        });
        host::publish(&path, &serde_json::json!({"legacy": legacy}))?;
        assert_eq!(
            Auth::load(home.path())?.sessions["legacy"].grant.device_id,
            legacy_id
        );

        host::publish(
            &path,
            &serde_json::json!({
                "devices": {
                    "legacy": legacy,
                    "current": {
                        "device_id": current_id, "paired_at": now(), "expires_at": expires_at,
                        "access": "public", "kind": "android",
                    },
                },
                "named_invite": {"origin": "https://named.example", "hash": "fixture", "expires_at": expires_at},
            }),
        )?;
        let auth = Auth::load(home.path())?;
        assert_eq!(auth.sessions["legacy"].grant.device_id, legacy_id);
        assert_eq!(auth.sessions["current"].grant.device_id, current_id);
        assert_eq!(auth.named_invite.as_ref().unwrap().hash, "fixture");
        Auth::persist(
            home.path(),
            &auth.sessions,
            &auth.device_keys,
            auth.named_invite.as_ref(),
        )?;
        let saved: serde_json::Value = read(&path)?.unwrap();
        assert_eq!(
            saved["devices"]["legacy"]["device_id"],
            legacy_id.to_string()
        );
        assert_eq!(saved["named_invite"]["origin"], "https://named.example");
        Ok(())
    }

    #[test]
    fn expired_pairing_does_not_create_a_device() -> Result<()> {
        let code = Uuid::new_v4();
        let peer = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let mut auth = Auth {
            pairing: HashMap::from([(
                Access::Lan,
                PendingPairing {
                    code,
                    short_code: Some("123456".into()),
                    short_code_failures: 0,
                    deadline: Instant::now(),
                },
            )]),
            ..Auth::default()
        };
        let home = tempfile::tempdir()?;
        assert!(matches!(
            auth.exchange(
                home.path(),
                Access::Lan,
                &PairingSecret::Token(code),
                peer,
                None,
                (Uuid::new_v4(), DeviceKind::Browser),
            )?,
            ExchangeResult::Invalid
        ));
        assert!(matches!(
            auth.exchange(
                home.path(),
                Access::Lan,
                &PairingSecret::ShortCode("123456".into()),
                peer,
                None,
                (Uuid::new_v4(), DeviceKind::Browser),
            )?,
            ExchangeResult::Invalid
        ));
        assert!(auth.sessions.is_empty());
        Ok(())
    }

    #[test]
    fn hmac_sha256_matches_rfc_4231_vector() {
        assert_eq!(
            hmac_sha256_hex("Jefe", "what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn device_keys_persist_and_revoke_with_device() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut auth = Auth::default();
        let device_id = Uuid::new_v4();
        let (_, secret) = auth.issue_session(
            home.path(),
            Access::Lan,
            None,
            (device_id, DeviceKind::Android),
            false,
        )?;
        let secret = secret.context("native pairing should issue a device key")?;
        assert_eq!(secret.len(), 64);

        let loaded = Auth::load(home.path())?;
        assert_eq!(loaded.device_keys[&device_id].secret, secret);
        assert_eq!(loaded.devices(false).len(), 1);

        let mut loaded = loaded;
        loaded.revoke_device(home.path(), device_id, false)?;
        assert!(!loaded.device_keys.contains_key(&device_id));
        assert!(loaded.sessions.is_empty());
        let reloaded = Auth::load(home.path())?;
        assert!(reloaded.device_keys.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn error_responses_use_structured_json_envelope() -> Result<()> {
        let unauthorized = response(StatusCode::UNAUTHORIZED, "");
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            unauthorized.headers().get(header::CONTENT_TYPE).unwrap(),
            "application/json; charset=utf-8"
        );
        let body = unauthorized.into_body().collect().await?.to_bytes();
        let envelope: crate::errors::ErrorEnvelope = serde_json::from_slice(&body)?;
        assert_eq!(envelope.error.code, "unauthorized");
        assert_eq!(envelope.error.message, "配对会话已失效");
        assert!(envelope.error.fields.is_empty());

        let conflict = error_response(
            StatusCode::CONFLICT,
            ErrorInfo::new("conflict", "操作冲突\nBearer super-secret"),
        );
        assert_eq!(conflict.status(), StatusCode::CONFLICT);
        let body = conflict.into_body().collect().await?.to_bytes();
        let envelope: crate::errors::ErrorEnvelope = serde_json::from_slice(&body)?;
        assert_eq!(envelope.error.code, "conflict");
        assert_eq!(envelope.error.message, "操作冲突");
        assert!(!envelope
            .error
            .details
            .as_deref()
            .unwrap_or("")
            .contains("super-secret"));

        let empty = response(StatusCode::NO_CONTENT, "");
        assert_eq!(empty.status(), StatusCode::NO_CONTENT);
        assert!(empty.into_body().collect().await?.to_bytes().is_empty());
        Ok(())
    }
}
