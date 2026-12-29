use super::{
    connection_panel, remote_profiles,
    remote_relay::{BoxStream, Relay},
    Desktop,
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    future::Future,
    net::{Ipv4Addr, SocketAddrV4},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{
    ipc::CapabilityBuilder, AppHandle, Manager, PhysicalPosition, PhysicalSize, Rect, State, Url,
    Webview, WebviewBuilder, WebviewUrl, Window,
};
use tokio_util::sync::CancellationToken;
use wingmate_launcher::{
    errors::ErrorInfo,
    service::{self, ShareCommand, ShareStatus},
};

#[cfg(windows)]
#[path = "remote_cookie.rs"]
mod cookie_store;
#[path = "remote_lan.rs"]
mod lan;
#[cfg(windows)]
use cookie_store::session_cookie;
#[path = "oauth.rs"]
pub(super) mod oauth;
#[path = "remote_routes.rs"]
pub(super) mod routes;

pub(super) struct LanScan {
    panel: String,
    id: u32,
    cancel: tokio::sync::oneshot::Sender<()>,
}

pub(super) fn authorized(
    webview: &Webview,
    desktop: &Desktop,
    instance: Option<&str>,
) -> Result<(), String> {
    match instance {
        Some(instance) => connection_panel::workspace_source(webview, desktop, instance),
        None => connection_panel::local_panel(webview, desktop).map(drop),
    }
}

const HISTORY: &str = "recent-hosts.json";
const HOST_CHANGED: &str = "主机身份已变化。确认是另一台主机后，请移除旧记录再添加。";

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct SavedHost {
    host_id: String,
    name: Option<String>,
    routes: Vec<HostRoute>,
    #[serde(default)]
    advertised: Option<Vec<routes::Route>>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(transparent)]
struct HostHistory(#[serde(deserialize_with = "hosts_with_identity")] Vec<SavedHost>);

fn hosts_with_identity<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<SavedHost>, D::Error> {
    let records = Vec::<serde_json::Value>::deserialize(deserializer)?;
    Ok(records
        .into_iter()
        .filter_map(|record| {
            let host: SavedHost = serde_json::from_value(record).ok()?;
            uuid::Uuid::parse_str(&host.host_id).ok()?;
            Some(host)
        })
        .collect())
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum HostRoute {
    Web {
        origin: String,
    },
    Ssh {
        profile_id: String,
        address: String,
    },
    Wsl {
        distro: String,
        executable: Option<String>,
    },
}

impl HostRoute {
    fn origin(&self) -> Option<&str> {
        match self {
            Self::Web { origin } => Some(origin),
            _ => None,
        }
    }

    pub(super) fn key(&self) -> &str {
        match self {
            Self::Web { origin } => origin,
            Self::Ssh { profile_id, .. } => profile_id,
            Self::Wsl { distro, .. } => distro,
        }
    }
}

impl SavedHost {
    fn key(&self) -> &str {
        &self.host_id
    }

    fn origins(&self) -> impl Iterator<Item = &str> {
        self.routes.iter().filter_map(HostRoute::origin)
    }
}

pub(super) fn read_history(home: &Path) -> Result<Vec<SavedHost>> {
    remote_profiles::read::<HostHistory>(&home.join(HISTORY)).map(|history| history.0)
}

fn change_history(home: &Path, update: impl FnOnce(&mut Vec<SavedHost>)) -> Result<Vec<SavedHost>> {
    remote_profiles::update(home, HISTORY, |history: &mut HostHistory| {
        update(&mut history.0);
        history.0.truncate(20);
        Ok(())
    })
    .map(|history| history.0)
}

#[tauri::command]
pub(super) async fn connection_history(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    instance: Option<String>,
) -> Result<Vec<SavedHost>, ErrorInfo> {
    authorized(&webview, &desktop, instance.as_deref())?;
    let home = desktop.home.clone();
    tauri::async_runtime::spawn_blocking(move || read_history(&home))
        .await
        .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))?
        .map_err(|error| ErrorInfo::from_error(&error.context("无法读取最近连接"), "desktop_error"))
}

#[tauri::command]
pub(super) async fn forget_host(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    key: String,
    instance: Option<String>,
) -> Result<Vec<SavedHost>, ErrorInfo> {
    authorized(&webview, &desktop, instance.as_deref())?;
    let home = desktop.home.clone();
    let updated = tauri::async_runtime::spawn_blocking(move || {
        delete_device_key(&home, &key);
        change_history(&home, |history| {
            history.retain(|host| host.key() != key.as_str())
        })
    })
    .await
    .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))?
    .map_err(|error| ErrorInfo::from_error(&error.context("无法移除主机"), "desktop_error"))?;
    connection_panel::records_changed(&webview, &desktop);
    Ok(updated)
}

#[tauri::command]
pub(super) async fn probe_host_routes(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    host_id: String,
    instance: Option<String>,
) -> Result<Vec<routes::RouteProbe>, ErrorInfo> {
    authorized(&webview, &desktop, instance.as_deref())?;
    let home = desktop.home.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || read_history(&home))
        .await
        .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))?
        .map_err(|error| {
            ErrorInfo::from_error(&error.context("无法读取最近连接"), "desktop_error")
        })?
        .into_iter()
        .find(|host| host.host_id == host_id);
    let Some(saved) = saved else {
        return Ok(Vec::new());
    };
    Ok(routes::probe_host(&desktop, &saved).await)
}

#[tauri::command]
pub(super) async fn scan_lan(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    scan: u32,
    instance: Option<String>,
) -> Result<Option<bool>, ErrorInfo> {
    authorized(&webview, &desktop, instance.as_deref())?;
    let saved = read_history(&desktop.home)
        .unwrap_or_default()
        .into_iter()
        .flat_map(|host| {
            host.routes.into_iter().filter_map(|route| match route {
                HostRoute::Web { origin } => Some(origin),
                _ => None,
            })
        })
        .collect();
    let (cancel, cancelled) = tokio::sync::oneshot::channel();
    *desktop.lan_scan.lock().unwrap() = Some(LanScan {
        panel: webview.label().into(),
        id: scan,
        cancel,
    });
    let result = tokio::select! {
        _ = cancelled => Ok(None),
        result = lan::scan(&webview, &desktop, saved, scan, instance.as_deref()) => result.map(Some).map_err(|error| ErrorInfo::from_error(&error, "desktop_error")),
    };
    cancel_scan(&desktop, webview.label(), Some(scan));
    result
}

pub(super) fn cancel_scan(desktop: &Desktop, panel: &str, id: Option<u32>) {
    let mut active = desktop.lan_scan.lock().unwrap();
    if active
        .as_ref()
        .is_some_and(|scan| scan.panel == panel && id.is_none_or(|id| scan.id == id))
    {
        if let Some(scan) = active.take() {
            let _ = scan.cancel.send(());
        }
    }
}

#[tauri::command]
pub(super) fn cancel_lan_scan(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    scan: u32,
    instance: Option<String>,
) -> Result<(), ErrorInfo> {
    authorized(&webview, &desktop, instance.as_deref())?;
    cancel_scan(&desktop, webview.label(), Some(scan));
    Ok(())
}

const HEADER_HEIGHT: i32 = 40;

fn target(link: &str) -> Result<Url> {
    let link = link.trim();
    let url = Url::parse(link).context("请输入 Wingmate 分享链接")?;
    anyhow::ensure!(
        ((url.scheme() == "http"
            && url
                .host_str()
                .is_some_and(|host| host.parse::<Ipv4Addr>().is_ok()))
            || (url.scheme() == "https" && url.domain().is_some()))
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.fragment().is_none()
            && url.query().is_none_or(|query| {
                query
                    .strip_prefix("auth=")
                    .is_some_and(|code| !code.is_empty() && !code.contains('&'))
            }),
        "请输入 Wingmate 的连接地址或配对链接"
    );
    Ok(url)
}

fn manual_targets(input: &str) -> Result<Vec<Url>> {
    let input = input.trim();
    if let Ok(ip) = input.parse::<Ipv4Addr>() {
        return lan::ports()
            .map(|port| target(&format!("http://{ip}:{port}")))
            .collect();
    }
    let url = if let Ok(address) = input.parse::<SocketAddrV4>() {
        target(&format!("http://{address}"))?
    } else {
        target(input).context("请输入有效的 IPv4、IPv4:端口或完整连接链接")?
    };
    anyhow::ensure!(url.port() != Some(0), "端口应在 1 到 65535 之间");
    Ok(vec![url])
}

fn bounds(window: &Window) -> tauri::Result<Rect> {
    let size = window.inner_size()?;
    let top = (f64::from(HEADER_HEIGHT) * window.scale_factor()?).round() as u32;
    Ok(Rect {
        position: PhysicalPosition::new(0, top as i32).into(),
        size: PhysicalSize::new(size.width, size.height.saturating_sub(top)).into(),
    })
}

#[cfg(not(target_os = "linux"))]
pub(super) fn fit(window: &Window, view: &Webview) -> tauri::Result<()> {
    view.set_bounds(bounds(window)?)
}

pub(super) struct Workbench {
    pub view: Webview,
    pub origin: String,
    pub(super) transport: String,
    address: String,
    _relay: Option<Relay>,
    oauth: Option<oauth::Listener>,
    pub(super) host_id: String,
    pub(super) monitor: routes::Monitor,
}

impl Workbench {
    pub(super) fn display_address(&self) -> &str {
        if self._relay.is_none() {
            return self
                .address
                .split_once("://")
                .map_or(&self.address, |(_, host)| host);
        }
        &self.address
    }
}

pub(super) fn render_header(app: &tauri::AppHandle) {
    let desktop = app.state::<Arc<Desktop>>();
    let args = {
        let current = desktop.connection.lock().unwrap();
        let Some(remote) = current.remote.as_ref() else {
            return;
        };
        serde_json::json!([
            remote.display_address(),
            current.titlebar_theme,
            std::env::consts::OS,
            remote.transport,
            remote.monitor.offer,
            remote.monitor.notice
        ])
    };
    let Some(main) = app.get_webview(&desktop.window_label) else {
        return;
    };
    if connection_panel::local_entry(&main, &desktop).is_err() {
        return;
    }
    let script = include_str!("remote_header.js");
    let _ = main.eval(format!(
        "{{ const renderHeader = {script}\nrenderHeader({args}); }}"
    ));
}

#[derive(serde::Deserialize)]
pub(super) struct Identity {
    product: String,
    transport: String,
    name: Option<String>,
    pub(super) host_id: String,
    #[serde(default)]
    pub(super) password: bool,
}

fn client(lan: bool) -> Result<reqwest::Client> {
    let builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4));
    Ok(if lan { builder.no_proxy() } else { builder }.build()?)
}

async fn probe(client: &reqwest::Client, url: &Url, timeout: Duration) -> Option<Identity> {
    let mut response = client
        .get(url.join("/_wingmate").ok()?)
        .timeout(timeout)
        .send()
        .await
        .ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > 2048 {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    let mut identity: Identity = serde_json::from_slice(&body).ok()?;
    identity.host_id = uuid::Uuid::parse_str(&identity.host_id).ok()?.to_string();
    let allowed = match (url.scheme(), identity.transport.as_str()) {
        ("http", "local") => url.host_str() == Some("127.0.0.1"),
        ("http", "lan") | ("https", "public") => true,
        _ => false,
    };
    (identity.product == "wingmate" && allowed).then_some(identity)
}

#[derive(serde::Serialize)]
pub(super) struct ConnectionReply {
    origin: String,
    host_id: String,
    needs_password: bool,
    needs_pairing: bool,
    lan: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum TransportKind {
    Ssh,
    Wsl,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TransportSnapshot {
    pub id: u64,
    pub kind: TransportKind,
    pub target: String,
    pub profile_id: Option<String>,
    pub installing: bool,
    pub operation: super::remote_install::Operation,
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<String>,
    pub stage: super::remote_install::Stage,
    pub completed: u64,
    pub total: Option<u64>,
    pub bytes_per_second: Option<u64>,
    pub cancelling: bool,
    pub error: Option<String>,
}

impl TransportSnapshot {
    pub(super) fn cancel_locked(&self) -> bool {
        self.stage == super::remote_install::Stage::Verify
            || (self.operation == super::remote_install::Operation::Update
                && self.stage == super::remote_install::Stage::Prepare)
    }
}

pub(super) enum ReadyConnection {
    Ssh(Box<super::remote_ssh::ReadySsh>),
    Wsl(super::remote_wsl::ReadyWsl),
}

pub(super) struct TransportState {
    pub snapshot: TransportSnapshot,
    panel: String,
    client_id: Option<u32>,
    workspace_document: Option<String>,
    detached: bool,
    token: CancellationToken,
    ready: Option<ReadyConnection>,
    running: bool,
}

impl TransportState {
    fn matches_cancel(&self, panel: &str, id: Option<u32>, job_id: Option<u64>) -> bool {
        match job_id {
            Some(target_id) => self.snapshot.id == target_id,
            None if id.is_some() => (self.panel == panel && self.client_id == id) || self.detached,
            None => !self.detached && self.panel == panel,
        }
    }
}

pub(super) struct TransportJob {
    app: AppHandle,
    desktop: Arc<Desktop>,
    pub(super) job_id: u64,
    pub(super) token: CancellationToken,
    finished: bool,
}

impl TransportJob {
    fn update(
        &mut self,
        f: impl FnOnce(&mut Option<TransportState>) -> Option<Option<TransportSnapshot>>,
    ) {
        self.finished = true;
        let next = f(&mut self.desktop.transport_job.lock().unwrap());
        if let Some(snapshot) = next {
            broadcast_transport(&self.app, snapshot.as_ref());
        }
    }

    pub(super) fn finish_clear(mut self) {
        let id = self.job_id;
        self.update(|slot| {
            slot.as_ref()
                .is_some_and(|state| state.snapshot.id == id)
                .then(|| {
                    slot.take();
                    None
                })
        });
    }

    pub(super) fn finish_ready(mut self, ready: ReadyConnection) {
        let id = self.job_id;
        self.update(|slot| {
            let state = slot.as_mut().filter(|state| state.snapshot.id == id)?;
            state.running = false;
            state.ready = Some(ready);
            state.snapshot.stage = super::remote_install::Stage::Ready;
            state.snapshot.completed = 0;
            state.snapshot.total = None;
            state.snapshot.bytes_per_second = None;
            state.snapshot.cancelling = false;
            state.snapshot.error = None;
            Some(Some(state.snapshot.clone()))
        });
    }

    pub(super) fn finish_failed(mut self, message: String, cancelled: bool) {
        let id = self.job_id;
        self.update(|slot| {
            let state = slot.as_mut().filter(|state| state.snapshot.id == id)?;
            if state.detached && !cancelled {
                state.running = false;
                state.ready = None;
                state.snapshot.cancelling = false;
                state.snapshot.bytes_per_second = None;
                state.snapshot.error = Some(message);
                Some(Some(state.snapshot.clone()))
            } else {
                slot.take();
                Some(None)
            }
        });
    }
}

impl Drop for TransportJob {
    fn drop(&mut self) {
        if !self.finished {
            let id = self.job_id;
            self.update(|slot| {
                slot.as_ref()
                    .is_some_and(|state| state.snapshot.id == id && state.running)
                    .then(|| {
                        slot.take();
                        None
                    })
            });
        }
    }
}

pub(super) fn broadcast_transport(app: &AppHandle, snapshot: Option<&TransportSnapshot>) {
    connection_panel::emit_transport(app, snapshot);
    super::titlebar::sync_transport(app, snapshot);
}

pub(super) fn current_transport_snapshot(desktop: &Desktop) -> Option<TransportSnapshot> {
    desktop
        .transport_job
        .lock()
        .unwrap()
        .as_ref()
        .map(|state| state.snapshot.clone())
}

pub(super) fn update_transport_progress(
    app: &AppHandle,
    desktop: &Desktop,
    job_id: u64,
    stage: super::remote_install::Stage,
    completed: u64,
    total: Option<u64>,
    bytes_per_second: Option<u64>,
) {
    let update = {
        let mut slot = desktop.transport_job.lock().unwrap();
        let Some(state) = slot.as_mut().filter(|state| state.snapshot.id == job_id) else {
            return;
        };
        state.snapshot.stage = stage;
        state.snapshot.completed = completed;
        state.snapshot.total = total;
        state.snapshot.bytes_per_second = bytes_per_second;
        if state.snapshot.cancel_locked() {
            state.snapshot.cancelling = false;
        }
        (
            state.snapshot.clone(),
            state.workspace_document.clone(),
            state.client_id,
        )
    };
    let (snapshot, workspace_document, client_id) = update;
    if let (Some(document), Some(id)) = (workspace_document, client_id) {
        if let Some(main) = app.get_webview(&desktop.window_label) {
            let args = serde_json::json!([
                id,
                stage,
                completed,
                total,
                bytes_per_second,
                snapshot.version,
                snapshot.asset
            ]);
            let _ = main.eval(format!(
                "if (window === window.top && {document}) window.dispatchEvent(new CustomEvent('wingmate:transport-progress', {{ detail: {args} }}))"
            ));
        }
    }
    broadcast_transport(app, Some(&snapshot));
}

pub(super) fn on_panel_closed(app: &AppHandle, desktop: &Desktop, panel: &str) {
    let snapshot = {
        let slot = desktop.transport_job.lock().unwrap();
        slot.as_ref().map(|state| {
            if state.running && state.matches_cancel(panel, None, None) {
                state.token.cancel();
            }
            state.snapshot.clone()
        })
    };
    super::titlebar::sync_transport(app, snapshot.as_ref());
}

pub(super) fn on_window_destroyed(desktop: &Desktop) {
    if let Some(state) = desktop.transport_job.lock().unwrap().take() {
        state.token.cancel();
    }
}

pub(super) fn cancel_transport(
    app: &AppHandle,
    desktop: &Desktop,
    panel: &str,
    id: Option<u32>,
    job_id: Option<u64>,
) {
    let next = {
        let mut slot = desktop.transport_job.lock().unwrap();
        let Some(state) = slot.as_mut() else {
            return;
        };
        if !state.matches_cancel(panel, id, job_id) {
            return;
        }
        if !state.running {
            slot.take();
            None
        } else if state.snapshot.cancel_locked() {
            return;
        } else {
            state.snapshot.cancelling = true;
            state.token.cancel();
            Some(state.snapshot.clone())
        }
    };
    broadcast_transport(app, next.as_ref());
}

fn authorized_transport_observer(
    webview: &Webview,
    desktop: &Desktop,
    instance: Option<&str>,
) -> Result<(), String> {
    if instance.is_some() {
        authorized(webview, desktop, instance)
    } else if connection_panel::local_panel(webview, desktop).is_ok()
        || connection_panel::local_entry(webview, desktop).is_ok()
    {
        Ok(())
    } else {
        Err("此页面不能操作 Wingmate 连接".into())
    }
}

#[tauri::command]
pub(super) fn transport_status(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    instance: Option<String>,
) -> Result<Option<TransportSnapshot>, ErrorInfo> {
    authorized_transport_observer(&webview, &desktop, instance.as_deref())?;
    Ok(current_transport_snapshot(&desktop))
}

#[tauri::command]
pub(super) async fn enter_ready_transport(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    job_id: Option<u64>,
    instance: Option<String>,
) -> Result<(), ErrorInfo> {
    authorized_transport_observer(&webview, &desktop, instance.as_deref())?;
    let app = webview.app_handle().clone();
    let desktop = desktop.inner().clone();
    let (active_id, ready, token, snapshot) = {
        let mut slot = desktop.transport_job.lock().unwrap();
        let Some(state) = slot.as_mut() else {
            return Err("没有待进入的远端连接".into());
        };
        if state.running
            || state.snapshot.stage != super::remote_install::Stage::Ready
            || job_id.is_some_and(|id| state.snapshot.id != id)
        {
            return Err("远端连接状态已变化".into());
        }
        let Some(ready) = state.ready.take() else {
            slot.take();
            return Err("远端连接会话已不可用，请重新连接".into());
        };
        let token = CancellationToken::new();
        state.running = true;
        state.token = token.clone();
        state.snapshot.operation = super::remote_install::Operation::Connect;
        state.snapshot.stage = super::remote_install::Stage::Prepare;
        state.snapshot.error = None;
        state.snapshot.cancelling = false;
        (state.snapshot.id, ready, token, state.snapshot.clone())
    };
    broadcast_transport(&app, Some(&snapshot));
    let job = TransportJob {
        app: app.clone(),
        desktop: desktop.clone(),
        job_id: active_id,
        token: token.clone(),
        finished: false,
    };
    let attempt = Attempt::detached(app.clone(), desktop.clone(), instance, token)?;
    let progress = super::remote_install::Progress::new(app.clone(), desktop.clone(), active_id);
    let result = match ready {
        ReadyConnection::Ssh(ready) => {
            super::remote_ssh::finish_ready(attempt, &job.token, &progress, *ready).await
        }
        ReadyConnection::Wsl(ready) => {
            super::remote_wsl::finish_ready(attempt, &job.token, &progress, ready).await
        }
    };
    match result {
        Ok(()) => {
            job.finish_clear();
            connection_panel::dismiss(&app);
            Ok(())
        }
        Err(error) => {
            job.finish_failed(error.clone(), error == "连接已取消");
            Err(ErrorInfo::from(error))
        }
    }
}

#[tauri::command]
pub(super) fn cancel_transport_connection(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    id: Option<u32>,
    job_id: Option<u64>,
    instance: Option<String>,
) -> Result<(), ErrorInfo> {
    authorized_transport_observer(&webview, &desktop, instance.as_deref())?;
    cancel_transport(webview.app_handle(), &desktop, webview.label(), id, job_id);
    Ok(())
}

pub(super) async fn cancellable<T>(
    token: &CancellationToken,
    task: impl Future<Output = T>,
) -> Result<T, String> {
    token
        .run_until_cancelled(task)
        .await
        .ok_or_else(|| "连接已取消".to_owned())
}

pub(super) struct Attempt {
    pub(super) app: AppHandle,
    pub(super) desktop: Arc<Desktop>,
    source_label: String,
    pub(super) instance: Option<String>,
    revision: (u64, u32),
    cancellation: Option<CancellationToken>,
    from_workbench: bool,
    detached: bool,
    checkpoint: Option<String>,
}

impl Attempt {
    fn next_revision(desktop: &Desktop) -> Result<(u64, u32), String> {
        let mut current = desktop.connection.lock().unwrap();
        if current.busy || current.exit_pending {
            return Err("后台操作正在进行，请稍后重试".into());
        }
        current.revision += 1;
        Ok((current.revision, current.titlebar.navigation()))
    }

    pub(super) fn start(
        webview: &Webview,
        desktop: &Arc<Desktop>,
        instance: Option<&str>,
    ) -> Result<Self, String> {
        authorized(webview, desktop, instance)?;
        Ok(Self {
            app: webview.app_handle().clone(),
            desktop: desktop.clone(),
            source_label: webview.label().to_owned(),
            instance: instance.map(str::to_owned),
            revision: Self::next_revision(desktop)?,
            cancellation: None,
            from_workbench: false,
            detached: false,
            checkpoint: None,
        })
    }

    pub(super) fn detached(
        app: AppHandle,
        desktop: Arc<Desktop>,
        instance: Option<String>,
        token: CancellationToken,
    ) -> Result<Self, String> {
        if app.get_window(&desktop.window_label).is_none() {
            return Err("主窗口已关闭".into());
        }
        Ok(Self {
            app,
            source_label: desktop.window_label.clone(),
            revision: Self::next_revision(&desktop)?,
            desktop,
            instance,
            cancellation: Some(token),
            from_workbench: false,
            detached: true,
            checkpoint: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn transport(
        webview: &Webview,
        desktop: &Arc<Desktop>,
        kind: TransportKind,
        target: String,
        profile_id: Option<String>,
        operation: super::remote_install::Operation,
        version: Option<String>,
        asset: Option<String>,
        id: Option<u32>,
        instance: Option<&str>,
    ) -> Result<(Self, TransportJob), String> {
        authorized(webview, desktop, instance)?;
        let workspace_document = instance
            .map(|_| -> Result<_, String> {
                let page = webview.url().map_err(|error| error.to_string())?;
                let origin = serde_json::json!(page.origin().ascii_serialization());
                Ok(format!(
                    "location.origin === {origin} && window.__WINGMATE_BACKEND__"
                ))
            })
            .transpose()?;
        let mut active = desktop.transport_job.lock().unwrap();
        if active.as_ref().is_some_and(|state| state.running) {
            return Err("上一次连接正在进行，请稍后重试".into());
        }
        let mut attempt = Self::start(webview, desktop, instance)?;
        let installing = matches!(
            operation,
            super::remote_install::Operation::Install | super::remote_install::Operation::Update
        );
        let detached = installing;
        attempt.detached = detached;
        let token = CancellationToken::new();
        static NEXT_JOB: AtomicU64 = AtomicU64::new(1);
        let job_id = NEXT_JOB.fetch_add(1, Ordering::Relaxed);
        let snapshot = TransportSnapshot {
            id: job_id,
            kind,
            target,
            profile_id,
            installing,
            operation,
            version,
            asset,
            stage: super::remote_install::Stage::Check,
            completed: 0,
            total: None,
            bytes_per_second: None,
            cancelling: false,
            error: None,
        };
        *active = Some(TransportState {
            snapshot: snapshot.clone(),
            panel: webview.label().to_owned(),
            client_id: id,
            workspace_document,
            detached,
            token: token.clone(),
            ready: None,
            running: true,
        });
        drop(active);
        attempt.cancellation = Some(token.clone());
        let app = webview.app_handle().clone();
        broadcast_transport(&app, Some(&snapshot));
        Ok((
            attempt,
            TransportJob {
                app,
                desktop: desktop.clone(),
                job_id,
                token,
                finished: false,
            },
        ))
    }

    pub(super) fn refresh_for_open(&mut self) -> Result<(), String> {
        self.verify_background()?;
        self.revision = Self::next_revision(&self.desktop)?;
        Ok(())
    }

    pub(super) fn verify_background(&self) -> Result<(), String> {
        if self.cancelled() {
            return Err("连接已取消".into());
        }
        self.source_valid()
    }

    fn cancelled(&self) -> bool {
        self.cancellation
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
    }

    fn source_valid(&self) -> Result<(), String> {
        if self.from_workbench {
            let current = self.desktop.connection.lock().unwrap();
            return current
                .remote
                .as_ref()
                .is_some_and(|remote| remote.view.label() == self.source_label)
                .then_some(())
                .ok_or_else(|| "远程工作台已关闭".to_owned());
        }
        if self.detached {
            return self
                .app
                .get_window(&self.desktop.window_label)
                .map(|_| ())
                .ok_or_else(|| "主窗口已关闭".to_owned());
        }
        let webview = self
            .app
            .get_webview(&self.source_label)
            .ok_or_else(|| "Wingmate 连接浮层已关闭".to_owned())?;
        authorized(&webview, &self.desktop, self.instance.as_deref())
    }

    pub(super) fn verify(&self) -> Result<(), String> {
        self.verify_background()?;
        let current = self.desktop.connection.lock().unwrap();
        if (current.revision, current.titlebar.navigation()) != self.revision {
            return Err("连接已取消，请重试".into());
        }
        Ok(())
    }
}

pub(super) fn validate_executable(executable: Option<&str>) -> Result<()> {
    if let Some(path) = executable {
        anyhow::ensure!(
            path.starts_with('/') && path.len() <= 4096 && !path.chars().any(char::is_control),
            "请填写 Wingmate 在目标系统上的绝对路径"
        );
    }
    Ok(())
}

pub(super) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(super) fn executable_lookup_script(executable: Option<&str>) -> String {
    if let Some(path) = executable {
        format!("wm={}; [ -x \"$wm\" ] || wm=''", shell_quote(path))
    } else {
        r#"
            wm=""
            case "$(uname -m 2>/dev/null)" in
                x86_64) wm="$HOME/.wingmate/downloads/wingmate-linux-x64" ;;
                aarch64) wm="$HOME/.wingmate/downloads/wingmate-linux-arm64" ;;
            esac
            if [ -z "$wm" ] || [ ! -x "$wm" ]; then
                wm="$HOME/.wingmate/bin/wingmate"
                if [ ! -x "$wm" ]; then
                    wm=$(command -v wingmate 2>/dev/null || true)
                fi
            fi"#
        .to_owned()
    }
}

pub(super) fn executable_script(executable: Option<&str>) -> String {
    format!(
        "{}; [ -n \"$wm\" ] && [ -x \"$wm\" ] || exit 44",
        executable_lookup_script(executable)
    )
}

#[derive(Debug)]
pub(super) struct MissingExecutable;

impl std::fmt::Display for MissingExecutable {
    fn fmt(&self, writer: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writer.write_str("找不到 Wingmate，请安装或指定可执行文件")
    }
}

impl std::error::Error for MissingExecutable {}

async fn run_gateway_script<F, S>(executable: Option<&str>, tail: &str, exec: F) -> Result<Vec<u8>>
where
    F: Fn(String, Duration) -> S,
    S: Future<Output = Result<(u32, Vec<u8>, Vec<u8>)>>,
{
    let init = executable_script(executable);
    let (code, stdout, stderr) = exec(
        format!(
            "{init}; if ! \"$wm\" connect-info >/dev/null 2>&1; then \"$wm\" service-start >/dev/null || exit; fi{tail}"
        ),
        Duration::from_secs(150),
    )
    .await?;
    if code == 44 {
        return Err(MissingExecutable.into());
    }
    anyhow::ensure!(
        code == 0,
        "无法准备 Wingmate 网关（退出码 {code}）{}",
        {
            let details = String::from_utf8_lossy(&stderr);
            if details.trim().is_empty() {
                String::new()
            } else {
                format!("：{}", details.trim().chars().take(500).collect::<String>())
            }
        }
    );
    Ok(stdout)
}

pub(super) async fn warm_service<F, S>(executable: Option<&str>, exec: F) -> Result<()>
where
    F: Fn(String, Duration) -> S,
    S: Future<Output = Result<(u32, Vec<u8>, Vec<u8>)>>,
{
    run_gateway_script(executable, "", exec).await.map(drop)
}

pub(super) async fn bootstrap<F, S>(executable: Option<&str>, exec: F) -> Result<Url>
where
    F: Fn(String, Duration) -> S,
    S: Future<Output = Result<(u32, Vec<u8>, Vec<u8>)>>,
{
    const OUTPUT: &str = "__wingmate_connect_info__";
    let stdout = run_gateway_script(
        executable,
        &format!("; printf '\\n{OUTPUT}\\n'; exec \"$wm\" connect-info --pair"),
        exec,
    )
    .await?;
    #[derive(serde::Deserialize)]
    struct Pairing {
        schema_version: u32,
        host: std::net::Ipv4Addr,
        port: u16,
        pairing_url: String,
    }
    let (_, json) = std::str::from_utf8(&stdout)
        .context("网关连接信息编码无效")?
        .rsplit_once(OUTPUT)
        .context("Wingmate 网关未返回连接信息")?;
    let info: Pairing = serde_json::from_str(json).context("无法识别 Wingmate 网关连接信息")?;
    let pairing = target(&info.pairing_url)?;
    anyhow::ensure!(
        info.schema_version == 1
            && info.host == Ipv4Addr::LOCALHOST
            && info.port != 0
            && pairing.scheme() == "http"
            && pairing.host_str() == Some("127.0.0.1")
            && pairing.port() == Some(info.port)
            && pairing.query().is_some(),
        "Wingmate 返回了无效的回环配对地址"
    );
    Ok(pairing)
}

pub(super) async fn prepare_tunnel<F, S>(
    attempt: &Attempt,
    pairing: Url,
    dial: F,
) -> Result<(Relay, Url, Identity), String>
where
    F: Fn() -> S + Send + Sync + 'static,
    S: Future<Output = Result<BoxStream>> + Send,
{
    attempt.verify()?;
    let token = attempt.cancellation.as_ref().expect("transport attempt");
    let stream = cancellable(token, tokio::time::timeout(Duration::from_secs(8), dial()))
        .await?
        .map_err(|_| "连接 Wingmate 网关超时".to_owned())?
        .map_err(|error| format!("{error:#}"))?;
    drop(stream);
    let (relay, url) = Relay::listen(pairing, dial)
        .await
        .map_err(|error| format!("{error:#}"))?;
    let client = client(true).map_err(|_| "无法初始化远程连接")?;
    let identity = cancellable(token, probe(&client, &url, Duration::from_secs(10)))
        .await?
        .ok_or("转发已建立，Wingmate 网关未响应")?;
    relay.bind_device(
        identity.host_id.clone(),
        desktop_proof(&attempt.desktop.home, &identity.host_id)
            .map_err(|error| error.to_string())?,
    );
    Ok((relay, url, identity))
}

async fn with_cookie_store<T: Send + 'static>(
    source: &Webview,
    store_label: &str,
    use_store: impl FnOnce(Webview) -> tauri::Result<T> + Send + 'static,
) -> Result<T> {
    let app = source.app_handle().clone();
    let handle = app.clone();
    let source_label = source.label().to_owned();
    let main_label = store_label.to_owned();
    let (reply, result) = tokio::sync::oneshot::channel();
    // Resolve the webviews on the UI thread so cookie access cannot race a destroyed source.
    app.run_on_main_thread(move || {
        let value = (|| {
            handle
                .get_webview(&source_label)
                .context("Wingmate 连接页面已关闭")?;
            let main = handle.get_webview(&main_label).context("主窗口已关闭")?;
            Ok::<_, anyhow::Error>(use_store(main)?)
        })();
        let _ = reply.send(value);
    })?;
    result.await?
}

#[cfg(not(windows))]
async fn session_cookie(
    view: &Webview,
    label: &str,
    url: Url,
    name: String,
) -> Result<Option<String>> {
    let host = url.host_str().context("缺少主机地址")?.to_owned();
    with_cookie_store(view, label, move |store| {
        Ok(store
            .cookies_for_url(url)?
            .into_iter()
            .find(|cookie| {
                cookie.name() == name
                    && cookie.domain().is_none_or(|domain| {
                        domain.trim_start_matches('.').eq_ignore_ascii_case(&host)
                    })
            })
            .map(|cookie| cookie.value().to_owned()))
    })
    .await
}

fn session_cookie_name(url: &Url) -> String {
    if url.scheme() == "https" {
        "wingmate_public".to_owned()
    } else {
        format!(
            "wingmate_share_{}",
            url.port_or_known_default().unwrap_or(80)
        )
    }
}

pub(super) async fn has_active_session(
    webview: &Webview,
    desktop: &Desktop,
    client: &reqwest::Client,
    url: &Url,
    identity: &Identity,
) -> bool {
    use reqwest::{header, StatusCode};

    let cookie_name = session_cookie_name(url);
    let Ok(Some(cookie)) = session_cookie(
        webview,
        &desktop.window_label,
        url.clone(),
        cookie_name.clone(),
    )
    .await
    else {
        return false;
    };
    let Ok(session) = url.join("/_wingmate/session") else {
        return false;
    };
    let Ok(reply) = client
        .get(session)
        .header(header::COOKIE, format!("{cookie_name}={cookie}"))
        .timeout(Duration::from_millis(950))
        .send()
        .await
    else {
        return false;
    };
    reply.status() == StatusCode::NO_CONTENT && check_session_host(&reply, identity).is_ok()
}

fn valid_device_key(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn hmac_sha256_hex(key: &str, message: &str) -> String {
    use sha2::{Digest, Sha256};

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

const DEVICE_KEYS_FILE: &str = "device-keys.json";

fn device_key_entry(home: &Path, host_id: &str) -> Result<keyring::Entry> {
    use sha2::{Digest, Sha256};

    let account = format!(
        "{:x}",
        Sha256::digest(format!("{}\n{host_id}", home.display()))
    );
    Ok(keyring::Entry::new("Wingmate Host", &account)?)
}

fn read_fallback_device_key(home: &Path, host_id: &str) -> Option<String> {
    let map: std::collections::HashMap<String, String> =
        remote_profiles::read(&home.join(DEVICE_KEYS_FILE)).ok()?;
    map.get(host_id)
        .filter(|value| valid_device_key(value))
        .cloned()
}

pub(super) fn load_device_key(home: &Path, host_id: &str) -> Option<String> {
    if let Ok(entry) = device_key_entry(home, host_id) {
        if let Ok(secret) = entry.get_password() {
            if valid_device_key(&secret) {
                return Some(secret);
            }
        }
    }
    read_fallback_device_key(home, host_id)
}

pub(super) fn has_device_key(home: &Path, host_id: &str) -> bool {
    load_device_key(home, host_id).is_some()
}

pub(super) fn store_device_key(home: &Path, host_id: &str, secret: &str) {
    if !valid_device_key(secret) {
        return;
    }
    let stored_in_keyring = device_key_entry(home, host_id)
        .and_then(|entry| entry.set_password(secret).map_err(Into::into))
        .is_ok();
    if stored_in_keyring {
        let _ = remote_profiles::update(
            home,
            DEVICE_KEYS_FILE,
            |map: &mut std::collections::HashMap<String, String>| {
                map.remove(host_id);
                Ok(())
            },
        );
    } else {
        let _ = remote_profiles::update(
            home,
            DEVICE_KEYS_FILE,
            |map: &mut std::collections::HashMap<String, String>| {
                map.insert(host_id.to_owned(), secret.to_owned());
                Ok(())
            },
        );
    }
}

pub(super) fn delete_device_key(home: &Path, host_id: &str) {
    if let Ok(entry) = device_key_entry(home, host_id) {
        let _ = entry.delete_credential();
    }
    let _ = remote_profiles::update(
        home,
        DEVICE_KEYS_FILE,
        |map: &mut std::collections::HashMap<String, String>| {
            map.remove(host_id);
            Ok(())
        },
    );
}

pub(super) async fn ensure_device_key(
    client: &reqwest::Client,
    url: &Url,
    host_id: &str,
    cookie_header: &str,
    home: &Path,
) -> bool {
    use reqwest::{header, StatusCode};

    if has_device_key(home, host_id) {
        return true;
    }
    let Ok(proof) = desktop_proof(home, host_id) else {
        return false;
    };
    let Ok(endpoint) = url.join("/_wingmate/device-key") else {
        return false;
    };
    let origin = url.origin().ascii_serialization();
    let Ok(reply) = client
        .post(endpoint)
        .header(header::ORIGIN, &origin)
        .header(header::COOKIE, cookie_header)
        .header("x-wingmate-host-id", host_id)
        .header("x-wingmate-device", format!("desktop:{proof}"))
        .send()
        .await
    else {
        return false;
    };
    if reply.status() != StatusCode::OK {
        return false;
    }
    #[derive(Deserialize)]
    struct DeviceKeyReply {
        key: String,
    }
    let Ok(parsed) = reply.json::<DeviceKeyReply>().await else {
        return false;
    };
    if !valid_device_key(&parsed.key) {
        return false;
    }
    store_device_key(home, host_id, &parsed.key);
    true
}

async fn save_verified_cookie(
    webview: &Webview,
    desktop: &Desktop,
    client: &reqwest::Client,
    url: &Url,
    identity: &Identity,
    reply: &reqwest::Response,
) -> Result<()> {
    use reqwest::{header, StatusCode};
    use tauri::webview::Cookie;

    let host = url.host_str().context("缺少主机地址")?;
    let secure = url.scheme() == "https";
    let cookie_name = session_cookie_name(url);
    let parsed = reply
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| Cookie::parse(value.to_str().ok()?).ok())
        .find(|cookie| cookie.name() == cookie_name)
        .context("主机未返回会话")?;
    let confirmed = uuid::Uuid::parse_str(parsed.value())?.to_string();
    let max_age = parsed
        .max_age()
        .unwrap_or_else(|| cookie::time::Duration::days(30));
    let session = url.join("/_wingmate/session")?;
    let verify_reply = client
        .get(session)
        .header(header::COOKIE, format!("{cookie_name}={confirmed}"))
        .header("x-wingmate-host-id", &identity.host_id)
        .send()
        .await?;
    anyhow::ensure!(
        verify_reply.status() == StatusCode::NO_CONTENT,
        "主机返回的会话无效"
    );
    check_session_host(&verify_reply, identity)?;
    let cookie = Cookie::build((cookie_name, confirmed))
        .domain(host.to_owned())
        .path("/")
        .http_only(true)
        .secure(secure)
        .same_site(cookie::SameSite::Strict)
        .max_age(max_age)
        .build();
    with_cookie_store(webview, &desktop.window_label, move |main| {
        main.set_cookie(cookie)
    })
    .await?;
    Ok(())
}

pub(super) async fn exchange_session(
    webview: &Webview,
    desktop: &Desktop,
    client: &reqwest::Client,
    url: &Url,
    identity: &Identity,
) -> Result<bool> {
    use reqwest::{header, StatusCode};

    if identity.transport == "local" {
        return Ok(false);
    }
    let Some(device_key) = load_device_key(&desktop.home, &identity.host_id) else {
        return Ok(false);
    };
    let proof_id = desktop_proof(&desktop.home, &identity.host_id)?;
    let origin = url.origin().ascii_serialization();
    let device_header = format!("desktop:{proof_id}");
    let challenge_reply = client
        .post(url.join("/_wingmate/session/challenge")?)
        .header(header::ORIGIN, &origin)
        .header("x-wingmate-host-id", &identity.host_id)
        .header("x-wingmate-device", &device_header)
        .send()
        .await?;
    if challenge_reply.status() != StatusCode::OK {
        return Ok(false);
    }
    #[derive(Deserialize)]
    struct ChallengeReply {
        nonce: String,
    }
    let ChallengeReply { nonce } = challenge_reply.json().await?;
    let hmac = hmac_sha256_hex(
        &device_key,
        &format!("{}\n{origin}\n{nonce}", identity.host_id),
    );
    let reply = client
        .post(url.join("/_wingmate/session/exchange")?)
        .header(header::ORIGIN, &origin)
        .header("x-wingmate-host-id", &identity.host_id)
        .header("x-wingmate-device", &device_header)
        .json(&serde_json::json!({ "nonce": nonce, "proof": hmac }))
        .send()
        .await?;
    if reply.status() == StatusCode::UNAUTHORIZED {
        delete_device_key(&desktop.home, &identity.host_id);
        return Ok(false);
    }
    if reply.status() != StatusCode::NO_CONTENT {
        return Ok(false);
    }
    save_verified_cookie(webview, desktop, client, url, identity, &reply).await?;
    Ok(true)
}

async fn web_session(
    webview: &Webview,
    desktop: &Desktop,
    client: &reqwest::Client,
    url: &Url,
    identity: &Identity,
    password: Option<&str>,
) -> Result<bool> {
    use reqwest::{header, StatusCode};

    let cookie_name = session_cookie_name(url);
    let saved = session_cookie(
        webview,
        &desktop.window_label,
        url.clone(),
        cookie_name.clone(),
    )
    .await?;
    let session = url.join("/_wingmate/session")?;
    let origin = url.origin().ascii_serialization();
    let cookie_header = |token: &str| format!("{cookie_name}={token}");
    if let Some(cookie) = saved {
        let header_value = cookie_header(&cookie);
        let reply = client
            .get(session)
            .header(header::COOKIE, &header_value)
            .header("x-wingmate-host-id", &identity.host_id)
            .send()
            .await?;
        if reply.status() == StatusCode::NO_CONTENT {
            check_session_host(&reply, identity)?;
            if identity.transport != "local" && !has_device_key(&desktop.home, &identity.host_id) {
                let _ =
                    ensure_device_key(client, url, &identity.host_id, &header_value, &desktop.home)
                        .await;
            }
            return Ok(true);
        }
    }
    let mut pairing = false;
    let mut short_code = false;
    let request = if let Some(password) = password {
        client
            .post(url.join("/_wingmate/login")?)
            .body(password.to_owned())
    } else if let Some(code) = url.query().and_then(|query| query.strip_prefix("auth=")) {
        pairing = true;
        short_code = code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit());
        client.post(url.join("/?auth")?).body(code.to_owned())
    } else {
        return exchange_session(webview, desktop, client, url, identity).await;
    };
    let proof = desktop_proof(&desktop.home, &identity.host_id)?;
    let reply = request
        .header(header::ORIGIN, &origin)
        .header("x-wingmate-host-id", &identity.host_id)
        .header("x-wingmate-device", format!("desktop:{proof}"))
        .send()
        .await?;
    match reply.status() {
        StatusCode::NO_CONTENT => {}
        StatusCode::UNAUTHORIZED if pairing && short_code => {
            anyhow::bail!("配对码无效或已失效，请在主机重新生成")
        }
        StatusCode::UNAUTHORIZED if pairing => {
            anyhow::bail!("配对链接已失效，请从主机重新获取")
        }
        StatusCode::BAD_REQUEST if pairing => {
            anyhow::bail!("配对码格式无效，请输入 6 位配对码或完整配对链接")
        }
        StatusCode::UNAUTHORIZED => anyhow::bail!("密码错误，请重试"),
        StatusCode::TOO_MANY_REQUESTS => anyhow::bail!("尝试次数过多，请稍后重试"),
        _ => anyhow::bail!("无法完成主机认证"),
    }
    if let Some(key) = reply
        .headers()
        .get("x-wingmate-device-key")
        .and_then(|value| value.to_str().ok())
    {
        store_device_key(&desktop.home, &identity.host_id, key);
    }
    save_verified_cookie(webview, desktop, client, url, identity, &reply).await?;
    Ok(true)
}

fn desktop_proof(home: &Path, host_id: &str) -> Result<uuid::Uuid> {
    service::desktop_device_proof(home, uuid::Uuid::parse_str(host_id)?)
}

fn check_session_host(reply: &reqwest::Response, identity: &Identity) -> Result<()> {
    anyhow::ensure!(
        reply
            .headers()
            .get("x-wingmate-host-id")
            .is_some_and(|value| value == identity.host_id.as_str()),
        "主机身份已变化，请重新连接"
    );
    Ok(())
}

fn record_host(
    history: &mut Vec<SavedHost>,
    identity: Identity,
    route: HostRoute,
    preferred: bool,
) {
    let mut record = SavedHost {
        host_id: identity.host_id,
        name: identity.name,
        routes: if preferred {
            vec![route.clone()]
        } else {
            vec![]
        },
        advertised: None,
    };
    history.retain_mut(|host| {
        let same_id = host.host_id == record.host_id;
        let same_route = host.routes.iter().any(|saved| saved.key() == route.key());
        if same_id {
            record.advertised = host.advertised.take();
            for saved in &host.routes {
                if !record.routes.iter().any(|entry| entry.key() == saved.key()) {
                    record.routes.push(saved.clone());
                }
            }
            return false;
        }
        if same_route {
            host.routes.retain(|saved| saved.key() != route.key());
        }
        !host.routes.is_empty()
    });
    if !record.routes.iter().any(|saved| saved.key() == route.key()) {
        record.routes.push(route);
    }
    history.insert(0, record);
}

pub(super) async fn remember_host(
    desktop: &Desktop,
    identity: Identity,
    route: HostRoute,
    preferred: bool,
) -> Result<(), String> {
    let home = desktop.home.clone();
    let host_id = identity.host_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        change_history(&home, |history| {
            record_host(history, identity, route, preferred);
        })
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    let mut current = desktop.connection.lock().unwrap();
    if let Some(remote) = current
        .remote
        .as_mut()
        .filter(|remote| remote.host_id == host_id)
    {
        if let Some((cookie, receiver)) = remote.monitor.pending.take() {
            routes::start(remote.view.clone(), host_id, cookie, receiver);
        }
    }
    Ok(())
}

pub(super) fn remove_transport(home: &Path, key: &str) -> Result<()> {
    change_history(home, |history| {
        history.retain_mut(|host| {
            host.routes.retain(|route| route.key() != key);
            !host.routes.is_empty()
        });
    })?;
    Ok(())
}

pub(super) fn check_saved_transport(
    home: &Path,
    key: &str,
    identity: &Identity,
) -> Result<(), String> {
    let saved = read_history(home).map_err(|error| error.to_string())?;
    if saved.iter().any(|host| {
        host.host_id != identity.host_id && host.routes.iter().any(|route| route.key() == key)
    }) {
        return Err(HOST_CHANGED.into());
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum WebChoice {
    Auto,
    Manual,
    Exact,
    Pair,
}

#[tauri::command]
pub(super) async fn connect_remote(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    link: String,
    password: Option<String>,
    requested: Option<String>,
    expected_host_id: Option<String>,
    mode: Option<WebChoice>,
    instance: Option<String>,
) -> Result<ConnectionReply, ErrorInfo> {
    let attempt = Attempt::start(&webview, &desktop, instance.as_deref())?;
    let manual = mode == Some(WebChoice::Manual);
    let mut candidates = if manual {
        manual_targets(&link)
    } else {
        target(&link).map(|url| vec![url])
    }
    .map_err(|error| error.to_string())?;
    let url = candidates[0].clone();
    let requested_origin = requested
        .as_deref()
        .and_then(|link| target(link).ok())
        .unwrap_or_else(|| url.clone())
        .origin()
        .ascii_serialization();
    let exact = matches!(mode, Some(WebChoice::Exact | WebChoice::Pair));
    if exact && url.origin().ascii_serialization() != requested_origin {
        return Err("配对链接与所选入口不一致".into());
    }
    let history = read_history(&desktop.home).map_err(|error| error.to_string())?;
    let host_at = |address: &str| {
        history
            .iter()
            .find(|host| host.origins().any(|origin| origin == address))
    };
    let by_origin = if candidates.len() == 1 {
        host_at(&requested_origin)
    } else {
        None
    };
    let saved_id = by_origin.map(|host| host.host_id.as_str());
    let selected_id = expected_host_id.as_deref();
    if saved_id
        .zip(selected_id)
        .is_some_and(|(saved, selected)| saved != selected)
    {
        return Err(HOST_CHANGED.into());
    }
    let mut expected = saved_id.or(selected_id).map(str::to_owned);
    let saved = by_origin.or_else(|| {
        expected
            .as_deref()
            .and_then(|id| history.iter().find(|host| host.host_id == id))
    });
    let can_fallback = !manual && !exact && password.is_none() && url.query().is_none();
    if can_fallback {
        if let Some(host) =
            saved.filter(|host| mode == Some(WebChoice::Auto) && host.advertised.is_some())
        {
            let has_key = has_device_key(&desktop.home, &host.host_id);
            candidates = routes::candidates(host, "", false, has_key)
                .into_iter()
                .filter_map(|route| route.url())
                .collect();
        } else {
            if let Some(host) = saved {
                candidates.extend(
                    host.origins()
                        .filter(|origin| {
                            host.advertised.as_ref().is_none_or(|routes| {
                                routes.iter().any(|route| route.origin == *origin)
                            })
                        })
                        .filter_map(|origin| target(origin).ok())
                        .filter(|other| other != &url),
                );
            }
            if mode == Some(WebChoice::Auto) {
                candidates.sort_by_key(|url| url.scheme() != "http");
            }
            if url.scheme() == "http" {
                candidates.extend(lan::alternatives(&url));
            }
        }
    }
    let mut auth = None;
    let mut different_host = false;
    for candidate in candidates {
        let client = client(candidate.scheme() == "http").map_err(|_| "无法初始化远程连接")?;
        let timeout = if candidate == url || candidate.scheme() == "https" {
            Duration::from_secs(4)
        } else {
            Duration::from_millis(950)
        };
        let Some(identity) = probe(&client, &candidate, timeout).await else {
            continue;
        };
        attempt.verify()?;
        let origin = candidate.origin().ascii_serialization();
        if expected.as_deref().is_some_and(|id| identity.host_id != id)
            || (manual && host_at(&origin).is_some_and(|host| host.host_id != identity.host_id))
        {
            different_host = true;
            continue;
        }
        if expected.is_none() {
            expected = Some(identity.host_id.clone());
        }
        if password.is_some()
            && (identity.transport != "lan" || !identity.password || candidate.query().is_some())
        {
            return Err("此主机未启用局域网密码登录".into());
        }
        let session = web_session(
            &webview,
            &desktop,
            &client,
            &candidate,
            &identity,
            password.as_deref(),
        )
        .await;
        if can_fallback
            && session
                .as_ref()
                .err()
                .and_then(|error| error.downcast_ref::<reqwest::Error>())
                .is_some_and(|error| {
                    error.is_timeout()
                        || error.is_connect()
                        || error.is_request()
                        || error.is_body()
                })
        {
            continue;
        }
        if !session.map_err(|error| error.to_string())? {
            auth.get_or_insert(ConnectionReply {
                origin,
                host_id: identity.host_id,
                needs_password: identity.password,
                needs_pairing: !identity.password,
                lan: identity.transport == "lan",
            });
            if manual {
                break;
            }
            continue;
        }
        attempt.verify()?;
        let mut workbench = candidate;
        workbench.set_query(None);
        workbench.set_path("/_wingmate/open");
        if mode != Some(WebChoice::Pair) {
            open_workbench(
                attempt,
                workbench,
                origin.clone(),
                identity.transport.clone(),
                identity.host_id.clone(),
                None,
            )
            .await?;
        }
        let host_id = identity.host_id.clone();
        let lan = identity.transport == "lan";
        remember_host(
            &desktop,
            identity,
            HostRoute::Web {
                origin: origin.clone(),
            },
            mode != Some(WebChoice::Pair),
        )
        .await?;
        return Ok(ConnectionReply {
            origin,
            host_id,
            needs_password: false,
            needs_pairing: false,
            lan,
        });
    }
    if let Some(reply) = auth {
        return Ok(reply);
    }
    Err(if different_host {
        HOST_CHANGED
    } else {
        "无法连接 Wingmate 主机，请检查地址及网络"
    }
    .into())
}

// An interrupted handover must discard its unseen candidate without disturbing the old page.
struct PendingView(Option<Webview>);
impl Drop for PendingView {
    fn drop(&mut self) {
        if let Some(view) = self.0.take() {
            let _ = view.close();
        }
    }
}

pub(super) async fn open_workbench(
    attempt: Attempt,
    url: Url,
    address: String,
    transport: String,
    host_id: String,
    relay: Option<Relay>,
) -> Result<(), String> {
    attempt.verify()?;
    let url_for_cookie = url.clone();
    let origin_guard = url.origin();
    let origin = origin_guard.ascii_serialization();
    let desktop = attempt.desktop.clone();
    let app = attempt.app.clone();
    let main = app
        .get_webview(&desktop.window_label)
        .ok_or("主窗口已关闭")?;
    let parent = main.window();
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let label = format!("remote-workbench-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    app.add_capability(
        CapabilityBuilder::new(&label)
            .webview(&label)
            .local(false)
            .remote(format!("{origin}/*"))
            .permission("allow-return-local")
            .permission("allow-oauth-origin"),
    )
    .map_err(|error| error.to_string())?;
    let expected_origin = serde_json::json!(origin);
    let connection_info = matches!(transport.as_str(), "ssh" | "wsl")
        .then(|| serde_json::json!({ "transport": transport, "address": address }));
    let connection_info = serde_json::json!(connection_info);
    let switch_guard = include_str!("../../../packages/workbench-web/route-page.js");
    let popup_app = app.clone();
    let popup_label = label.clone();
    let builder = WebviewBuilder::new(label, WebviewUrl::External(url))
        .focused(false)
        .incognito(relay.is_some())
        .initialization_script(format!(
            r#"if (window === window.top && location.origin === {expected_origin}) {{
                Object.defineProperty(window, '__WINGMATE_RETURN_LOCAL__', {{
                    value: () => window.__TAURI_INTERNALS__.invoke('return_local')
                }});
                Object.defineProperty(window, '__WINGMATE_OAUTH__', {{
                    value: cancel => {{
                        const request = window.__TAURI_INTERNALS__.invoke('oauth_origin', {{ cancel }});
                        return cancel ? request.catch(() => {{}}) : request;
                    }}
                }});
                {switch_guard}
                const info = {connection_info};
                if (info) Object.defineProperty(window, '__WINGMATE_TRANSPORT__', {{
                    value: Object.freeze(info)
                }});
            }}"#,
        ))
        .on_navigation(move |target| target.origin() == origin_guard)
        .on_new_window(move |url, features| {
            super::popup::open(&popup_app, Some(popup_label.clone()), url, features)
        });
    let builder = if wingmate_launcher::IS_DEV {
        builder.data_directory(desktop.home.join("webview"))
    } else {
        builder
    };
    let rect = bounds(&parent).map_err(|error| error.to_string())?;
    let view = parent
        .add_child(builder, rect.position, rect.size)
        .map_err(|error| error.to_string())?;
    #[cfg(target_os = "linux")]
    if let Err(error) = connection_panel::place_in_overlay(&view, HEADER_HEIGHT) {
        let _ = view.close();
        return Err(error.to_string());
    }
    let mut pending = PendingView(Some(view.clone()));
    let replaces_web = relay.is_none() && desktop.connection.lock().unwrap().remote.is_some();
    if attempt.from_workbench || replaces_web {
        view.hide().map_err(|error| error.to_string())?;
        let restored = attempt
            .checkpoint
            .as_ref()
            .map(|key| {
                format!(
                    "window.__WINGMATE_ROUTE_PAGE__?.restore({})",
                    serde_json::json!(key)
                )
            })
            .unwrap_or_else(|| {
                "!!(window.renderWingmateHome || document.querySelector('#root > *'))".into()
            });
        let ready = format!("location.origin === {} && location.pathname === '/' && !location.search && document.readyState === 'complete' && ({restored})", serde_json::json!(origin));
        let wait = async {
            loop {
                match routes::evaluate(&view, &ready).await.as_deref() {
                    Some("true") => break,
                    Some("\"confirm\"") => return Err("请在保存当前工作后切换".into()),
                    _ => {}
                }
                attempt.verify()?;
                tokio::time::sleep(Duration::from_millis(750)).await;
            }
            Ok::<(), String>(())
        };
        let timeout = if url_for_cookie.scheme() == "https" {
            90
        } else {
            20
        };
        tokio::time::timeout(Duration::from_secs(timeout), wait)
            .await
            .map_err(|_| "备用入口工作台未就绪")??;
        if let Some(checkpoint) = &attempt.checkpoint {
            let Some(source_view) = app.get_webview(&attempt.source_label) else {
                return Err("远程工作台已关闭".into());
            };
            if routes::checkpoint(&source_view).await.as_ref() != Some(checkpoint)
                || connection_panel::is_open(&app)
            {
                return Err("请在保存当前工作后切换".into());
            }
        }
        attempt.verify()?;
        view.show().map_err(|error| error.to_string())?;
    }
    let source_valid = attempt.source_valid().is_ok();
    let cookie = relay
        .as_ref()
        .map(|relay| relay.cookie_name.clone())
        .unwrap_or_else(|| routes::cookie_name(&url_for_cookie));
    let monitor = routes::Monitor::new(parent.is_focused().unwrap_or(true), cookie);
    let previous = {
        let mut current = desktop.connection.lock().unwrap();
        if !source_valid
            || attempt.cancelled()
            || (current.revision, current.titlebar.navigation()) != attempt.revision
        {
            drop(current);
            return Err("连接已取消，请重试".into());
        }
        current.revision += 1;
        current.remote.replace(Workbench {
            view: view.clone(),
            origin,
            transport,
            address,
            _relay: relay,
            oauth: None,
            host_id: host_id.clone(),
            monitor,
        })
    };
    pending.0.take();
    if let Some(previous) = previous {
        let _ = previous.view.close();
    }
    render_header(&app);
    if attempt.instance.is_some() || attempt.detached {
        let _ = view.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub(super) fn return_local(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
) -> Result<(), ErrorInfo> {
    let source = webview
        .url()
        .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))?;
    let local = connection_panel::local_entry(&webview, &desktop).is_ok();
    let main = webview
        .app_handle()
        .get_webview(&desktop.window_label)
        .ok_or_else(|| ErrorInfo::new("conflict", "主窗口已关闭"))?;
    let remote = {
        let mut current = desktop.connection.lock().unwrap();
        if !local
            && !current.remote.as_ref().is_some_and(|remote| {
                remote.view.label() == webview.label()
                    && remote.origin == source.origin().ascii_serialization()
            })
        {
            return Err(ErrorInfo::new("forbidden", "此页面不能退出远程工作台"));
        }
        let Some(remote) = current.remote.take() else {
            return Ok(());
        };
        current.revision += 1;
        remote
    };
    let _ = remote.view.close();
    let _ = main.eval("document.querySelector('[data-wingmate-remote-header]')?.remove()");
    let _ = main.set_focus();
    Ok(())
}

#[derive(Serialize)]
pub(super) struct LocalShareStatus {
    #[serde(flatten)]
    status: ShareStatus,
    current_device_id: Option<String>,
}

#[tauri::command]
pub(super) async fn local_share(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    command: ShareCommand,
    instance: Option<String>,
) -> Result<LocalShareStatus, ErrorInfo> {
    if connection_panel::local_panel(&webview, &desktop).is_err() {
        if matches!(
            command,
            ShareCommand::LanPasswordSet { .. }
                | ShareCommand::LanPasswordReveal
                | ShareCommand::LanPasswordDisable
        ) {
            return Err(ErrorInfo::new(
                "forbidden",
                "请在本机连接浮窗的「局域网」管理密码",
            ));
        }
        connection_panel::workspace_source(
            &webview,
            &desktop,
            instance.as_deref().ok_or("此页面不能管理本机分享")?,
        )?;
    }
    let home = desktop.home.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<LocalShareStatus> {
        let mut status = service::share(&home, &command)?;
        // Support continuing with an older service until the user restarts it.
        if matches!(
            command,
            ShareCommand::Pair | ShareCommand::TunnelPair { .. }
        ) {
            status.fill_pairing_qr()?;
        }
        let current_device_id = service::desktop_device_id(&home, status.host_id)
            .ok()
            .filter(|id| status.devices.iter().any(|device| device.device_id == *id))
            .map(|id| id.to_string());
        Ok(LocalShareStatus {
            status,
            current_device_id,
        })
    })
    .await
    .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))?
    .map_err(|error| ErrorInfo::from_error(&error, "desktop_error"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_read_and_write_keep_hosts_with_an_identity() -> Result<()> {
        let home = tempfile::tempdir()?;
        let path = home.path().join(HISTORY);
        let host_id = uuid::Uuid::new_v4().to_string();
        let current = serde_json::json!({
            "host_id": host_id,
            "name": "已配对主机",
            "routes": [{"kind": "web", "origin": "https://current.example"}],
        });
        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!([
                "https://legacy.example",
                {"host_id": null, "routes": [{"kind": "web", "origin": "https://old.example"}]},
                current,
            ]))?,
        )?;
        let history = read_history(home.path())?;
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].key(), host_id);
        change_history(home.path(), |history| {
            history[0].name = Some("新名称".into());
        })?;
        let saved: Vec<SavedHost> = remote_profiles::read(&path)?;
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].name.as_deref(), Some("新名称"));
        Ok(())
    }

    #[test]
    fn transport_cancel_matching_protects_detached_jobs_from_panel_close() {
        let mut state = TransportState {
            snapshot: TransportSnapshot {
                id: 7,
                kind: TransportKind::Ssh,
                target: "dev@10.0.0.2:22".into(),
                profile_id: None,
                installing: false,
                operation: crate::desktop::remote_install::Operation::Connect,
                version: None,
                asset: None,
                stage: crate::desktop::remote_install::Stage::Check,
                completed: 0,
                total: None,
                bytes_per_second: None,
                cancelling: false,
                error: None,
            },
            panel: "current-panel".into(),
            client_id: Some(2),
            workspace_document: None,
            detached: false,
            token: CancellationToken::new(),
            ready: None,
            running: true,
        };
        assert!(!state.matches_cancel("old-panel", Some(2), None));
        assert!(!state.matches_cancel("current-panel", Some(1), None));
        assert!(state.matches_cancel("current-panel", Some(2), None));
        assert!(state.matches_cancel("current-panel", None, None));

        state.detached = true;
        assert!(!state.matches_cancel("current-panel", None, None));
        assert!(state.matches_cancel("new-panel", None, Some(7)));

        state.snapshot.operation = crate::desktop::remote_install::Operation::Update;
        state.snapshot.stage = crate::desktop::remote_install::Stage::Prepare;
        assert!(state.snapshot.cancel_locked());
        state.snapshot.operation = crate::desktop::remote_install::Operation::Connect;
        assert!(!state.snapshot.cancel_locked());
    }

    #[tokio::test]
    async fn accepts_pretty_printed_cli_output_after_login_banner() {
        let gateway = bootstrap(None, |_, _| async {
            Ok((
                0,
                br#"login banner
__wingmate_connect_info__
{
  "schema_version": 1,
  "host": "127.0.0.1",
  "port": 8746,
  "pairing_url": "http://127.0.0.1:8746/?auth=one-use"
}
"#
                .to_vec(),
                Vec::new(),
            ))
        })
        .await
        .unwrap();
        assert_eq!(gateway.port(), Some(8746));
    }

    #[test]
    fn manual_ipv4_uses_discovery_ports_only_when_no_port_is_given() {
        let ip = "192.168.1.5";
        let urls = manual_targets(" 192.168.1.5 ").unwrap();
        assert_eq!(
            urls.iter()
                .map(|url| url.port().unwrap())
                .collect::<Vec<_>>(),
            lan::ports().collect::<Vec<_>>()
        );
        assert!(urls
            .iter()
            .all(|url| url.host_str() == Some(ip) && url.query().is_none()));
        for (input, link) in [
            ("192.168.1.5:9000", "http://192.168.1.5:9000/"),
            ("192.168.1.5:80", "http://192.168.1.5/"),
            ("http://192.168.1.5/", "http://192.168.1.5/"),
            (
                "http://192.168.1.5:8747/?auth=abc",
                "http://192.168.1.5:8747/?auth=abc",
            ),
            (
                "https://example.com/?auth=code",
                "https://example.com/?auth=code",
            ),
        ] {
            assert_eq!(manual_targets(input).unwrap(), [target(link).unwrap()]);
        }
        for invalid in [
            "192.168.1.256",
            "192.168.1.5:0",
            "192.168.1.5:65536",
            "192.168.1.5:",
            "192.168.1.5/path",
        ] {
            assert!(manual_targets(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn accepts_wingmate_http_ipv4_and_https_domain_links() {
        assert!(target("http://192.168.1.5:17321/").is_ok());
        assert!(target("http://127.0.0.1:17321/?auth=code").is_ok());
        assert!(target("https://example.com/?auth=code").is_ok());
        for invalid in [
            "javascript:alert(1)",
            "http://example.com/",
            "https://127.0.0.1/",
            "https://example.com/anything",
            "http://user:pass@192.168.1.5/",
            "http://192.168.1.5/?auth=",
            "http://192.168.1.5/?auth=code&auth=other",
            "http://192.168.1.5/?token=secret",
            "http://192.168.1.5/_wingmate/pair#code",
        ] {
            assert!(target(invalid).is_err(), "{invalid}");
        }
    }
}
