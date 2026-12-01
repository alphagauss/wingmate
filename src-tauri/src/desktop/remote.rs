use super::{
    connection_panel, remote_profiles,
    remote_relay::{BoxStream, Relay},
    Desktop,
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    future::Future,
    net::Ipv4Addr,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{
    ipc::CapabilityBuilder, Manager, PhysicalPosition, PhysicalSize, Rect, State, Url, Webview,
    WebviewBuilder, WebviewUrl, Window,
};
use tokio_util::sync::CancellationToken;
use wingmate_launcher::service::{self, ShareCommand, ShareStatus};

#[cfg(windows)]
#[path = "remote_cookie.rs"]
mod cookie_store;
#[path = "remote_lan.rs"]
mod lan;
#[cfg(windows)]
use cookie_store::session_cookie;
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
#[serde(from = "StoredHost")]
pub(super) struct SavedHost {
    host_id: Option<String>,
    name: Option<String>,
    routes: Vec<HostRoute>,
    advertised: Option<Vec<routes::Route>>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredHost {
    Address(String),
    Host {
        host_id: Option<String>,
        name: Option<String>,
        routes: Vec<HostRoute>,
        #[serde(default)]
        advertised: Option<Vec<routes::Route>>,
    },
}

impl From<StoredHost> for SavedHost {
    fn from(value: StoredHost) -> Self {
        match value {
            StoredHost::Address(origin) => Self {
                host_id: None,
                name: None,
                routes: vec![HostRoute::Web { origin }],
                advertised: None,
            },
            StoredHost::Host {
                host_id,
                name,
                routes,
                advertised,
            } => Self {
                host_id,
                name,
                routes,
                advertised,
            },
        }
    }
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
    fn key(&self) -> Option<&str> {
        self.host_id
            .as_deref()
            .or_else(|| self.routes.first().map(HostRoute::key))
    }

    fn origins(&self) -> impl Iterator<Item = &str> {
        self.routes.iter().filter_map(HostRoute::origin)
    }
}

fn read_history(home: &Path) -> Result<Vec<SavedHost>> {
    remote_profiles::read(&home.join(HISTORY))
}

fn change_history(home: &Path, update: impl FnOnce(&mut Vec<SavedHost>)) -> Result<Vec<SavedHost>> {
    remote_profiles::update(home, HISTORY, |history: &mut Vec<SavedHost>| {
        update(history);
        history.truncate(20);
        Ok(())
    })
}

#[tauri::command]
pub(super) async fn connection_history(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    instance: Option<String>,
) -> Result<Vec<SavedHost>, String> {
    authorized(&webview, &desktop, instance.as_deref())?;
    let home = desktop.home.clone();
    tauri::async_runtime::spawn_blocking(move || read_history(&home))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("无法读取最近连接：{error:#}"))
}

#[tauri::command]
pub(super) async fn forget_host(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    key: String,
    instance: Option<String>,
) -> Result<Vec<SavedHost>, String> {
    authorized(&webview, &desktop, instance.as_deref())?;
    let home = desktop.home.clone();
    let updated = tauri::async_runtime::spawn_blocking(move || {
        change_history(&home, |history| {
            history.retain(|host| host.key() != Some(key.as_str()))
        })
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| format!("无法移除主机：{error:#}"))?;
    connection_panel::records_changed(&webview, &desktop);
    Ok(updated)
}

#[tauri::command]
pub(super) async fn scan_lan(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    scan: u32,
    instance: Option<String>,
) -> Result<Option<bool>, String> {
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
        result = lan::scan(&webview, &desktop, saved, scan, instance.as_deref()) => result.map(Some).map_err(|error| error.to_string()),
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
) -> Result<(), String> {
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
    transport: String,
    address: String,
    _relay: Option<Relay>,
    pub(super) host_id: Option<String>,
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
    pub(super) host_id: Option<String>,
    #[serde(default)]
    password: bool,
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
    identity.host_id = identity
        .host_id
        .and_then(|id| uuid::Uuid::parse_str(&id).ok())
        .map(|id| id.to_string());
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
    host_id: Option<String>,
    needs_password: bool,
    needs_pairing: bool,
}

pub(super) struct Attempt<'a> {
    webview: &'a Webview,
    desktop: &'a Desktop,
    instance: Option<&'a str>,
    revision: (u64, u32),
    cancellation: Option<CancellationToken>,
    from_workbench: bool,
    checkpoint: Option<String>,
}

pub(super) struct TransportCancellation {
    panel: String,
    id: Option<u32>,
    token: CancellationToken,
}

impl TransportCancellation {
    fn cancel(&self, panel: &str, id: Option<u32>) {
        if self.panel == panel && id.is_none_or(|id| self.id == Some(id)) {
            self.token.cancel();
        }
    }
}

pub(super) struct TransportJob<'a> {
    desktop: &'a Desktop,
    pub(super) token: CancellationToken,
}

impl Drop for TransportJob<'_> {
    fn drop(&mut self) {
        self.desktop.transport_attempt.lock().unwrap().take();
    }
}

pub(super) fn cancel_transport(desktop: &Desktop, panel: &str, id: Option<u32>) {
    if let Some(job) = desktop.transport_attempt.lock().unwrap().as_ref() {
        job.cancel(panel, id);
    }
}

#[tauri::command]
pub(super) fn cancel_transport_connection(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    id: u32,
    instance: Option<String>,
) -> Result<(), String> {
    authorized(&webview, &desktop, instance.as_deref())?;
    cancel_transport(&desktop, webview.label(), Some(id));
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

impl<'a> Attempt<'a> {
    pub(super) fn start(
        webview: &'a Webview,
        desktop: &'a Desktop,
        instance: Option<&'a str>,
    ) -> Result<Self, String> {
        authorized(webview, desktop, instance)?;
        let mut current = desktop.connection.lock().unwrap();
        if current.busy || current.exit_pending {
            return Err("后台操作正在进行，请稍后重试".into());
        }
        current.revision += 1;
        Ok(Self {
            webview,
            desktop,
            instance,
            revision: (current.revision, current.titlebar.navigation()),
            cancellation: None,
            from_workbench: false,
            checkpoint: None,
        })
    }

    pub(super) fn transport(
        webview: &'a Webview,
        desktop: &'a Desktop,
        id: Option<u32>,
        instance: Option<&'a str>,
    ) -> Result<(Self, TransportJob<'a>), String> {
        let mut active = desktop.transport_attempt.lock().unwrap();
        if active.is_some() {
            return Err("上一次连接正在收尾，请稍后重试".into());
        }
        let mut attempt = Self::start(webview, desktop, instance)?;
        let token = CancellationToken::new();
        *active = Some(TransportCancellation {
            panel: webview.label().to_owned(),
            id,
            token: token.clone(),
        });
        attempt.cancellation = Some(token.clone());
        Ok((attempt, TransportJob { desktop, token }))
    }

    fn cancelled(&self) -> bool {
        self.cancellation
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
    }

    fn source_valid(&self) -> Result<(), String> {
        if self.from_workbench {
            let current = self.desktop.connection.lock().unwrap();
            if current
                .remote
                .as_ref()
                .is_some_and(|remote| remote.view.label() == self.webview.label())
            {
                return Ok(());
            }
            return Err("远程工作台已关闭".into());
        }
        authorized(self.webview, self.desktop, self.instance)
    }

    pub(super) fn verify(&self) -> Result<(), String> {
        if self.cancelled() {
            return Err("连接已取消".into());
        }
        self.source_valid()?;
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

pub(super) fn executable_script(executable: Option<&str>) -> String {
    if let Some(path) = executable {
        format!("wm={}; [ -x \"$wm\" ] || exit 44", shell_quote(path))
    } else {
        let asset = super::remote_install::NAME;
        format!(
            r#"
            wm="$HOME/.wingmate/downloads/{asset}"
            if [ ! -x "$wm" ]; then
                wm="$HOME/.wingmate/bin/wingmate"
                [ -x "$wm" ] || wm=$(command -v wingmate) || exit 44
            fi"#
        )
    }
}

#[derive(Debug)]
pub(super) struct MissingExecutable;

impl std::fmt::Display for MissingExecutable {
    fn fmt(&self, writer: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writer.write_str("找不到 Wingmate，请安装或指定可执行文件")
    }
}

impl std::error::Error for MissingExecutable {}

pub(super) async fn bootstrap<F, S>(executable: Option<&str>, exec: F) -> Result<Url>
where
    F: Fn(String, Duration) -> S,
    S: Future<Output = Result<(u32, Vec<u8>, Vec<u8>)>>,
{
    const OUTPUT: &str = "__wingmate_connect_info__";
    let init = executable_script(executable);
    let (code, stdout, stderr) = exec(format!(
        "{init}; if ! \"$wm\" connect-info >/dev/null 2>&1; then \"$wm\" service-start >/dev/null || exit; fi; printf '\\n{OUTPUT}\\n'; exec \"$wm\" connect-info --pair"
    ), Duration::from_secs(150)).await?;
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
    attempt: &Attempt<'_>,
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
    if let Some(host_id) = &identity.host_id {
        relay.bind_device(
            host_id.clone(),
            desktop_proof(&attempt.desktop.home, host_id).map_err(|error| error.to_string())?,
        );
    }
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

async fn web_session(
    webview: &Webview,
    desktop: &Desktop,
    client: &reqwest::Client,
    url: &Url,
    identity: &Identity,
    password: Option<&str>,
) -> Result<bool> {
    use reqwest::{header, StatusCode};
    use tauri::webview::Cookie;

    let host = url.host_str().context("缺少主机地址")?;
    let secure = url.scheme() == "https";
    let cookie_name = if secure {
        "wingmate_public".to_owned()
    } else {
        format!(
            "wingmate_share_{}",
            url.port_or_known_default().unwrap_or(80)
        )
    };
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
    let verify = |token: &str| {
        client
            .get(session.clone())
            .header(header::COOKIE, cookie_header(token))
            .send()
    };
    let mut token = None;
    if let Some(cookie) = saved {
        let reply = verify(&cookie).await?;
        if reply.status() == StatusCode::NO_CONTENT {
            check_session_host(&reply, identity)?;
            token = Some(cookie);
        }
    }
    if token.is_none() {
        let mut pairing = false;
        let request = if let Some(password) = password {
            client
                .post(url.join("/_wingmate/login")?)
                .body(password.to_owned())
        } else if let Some(code) = url.query().and_then(|query| query.strip_prefix("auth=")) {
            pairing = true;
            client.post(url.join("/?auth")?).body(code.to_owned())
        } else {
            return Ok(false);
        };
        let mut request = request.header(header::ORIGIN, &origin);
        if let Some(host_id) = &identity.host_id {
            request = request.header("x-wingmate-host-id", host_id);
        }
        let reply = request.send().await?;
        match reply.status() {
            StatusCode::NO_CONTENT => {}
            StatusCode::UNAUTHORIZED if pairing => {
                anyhow::bail!("配对链接已失效，请从主机重新获取")
            }
            StatusCode::UNAUTHORIZED => anyhow::bail!("密码错误，请重试"),
            StatusCode::TOO_MANY_REQUESTS => anyhow::bail!("尝试次数过多，请稍后重试"),
            _ => anyhow::bail!("无法完成主机认证"),
        }
        let cookie = reply
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|value| Cookie::parse(value.to_str().ok()?).ok())
            .find(|cookie| cookie.name() == cookie_name)
            .context("主机未返回会话")?;
        let confirmed = uuid::Uuid::parse_str(cookie.value())?.to_string();
        let reply = verify(&confirmed).await?;
        anyhow::ensure!(
            reply.status() == StatusCode::NO_CONTENT,
            "主机返回的会话无效"
        );
        check_session_host(&reply, identity)?;
        let cookie = Cookie::build((cookie_name.clone(), confirmed.clone()))
            .domain(host.to_owned())
            .path("/")
            .http_only(true)
            .secure(secure)
            .same_site(cookie::SameSite::Strict)
            .max_age(cookie::time::Duration::days(30))
            .build();
        with_cookie_store(webview, &desktop.window_label, move |main| {
            main.set_cookie(cookie)
        })
        .await?;
        token = Some(confirmed);
    }
    if let Some(host_id) = &identity.host_id {
        let proof = desktop_proof(&desktop.home, host_id)?;
        let reply = client
            .post(session)
            .header(header::ORIGIN, &origin)
            .header(header::COOKIE, cookie_header(token.as_deref().unwrap()))
            .header("x-wingmate-host-id", host_id)
            .header("x-wingmate-device", format!("desktop:{proof}"))
            .send()
            .await?;
        anyhow::ensure!(
            reply.status() == StatusCode::NO_CONTENT,
            "无法确认桌面客户端身份"
        );
    }
    Ok(true)
}

fn desktop_proof(home: &Path, host_id: &str) -> Result<uuid::Uuid> {
    service::desktop_device_proof(home, uuid::Uuid::parse_str(host_id)?)
}

fn check_session_host(reply: &reqwest::Response, identity: &Identity) -> Result<()> {
    if let Some(host_id) = &identity.host_id {
        anyhow::ensure!(
            reply
                .headers()
                .get("x-wingmate-host-id")
                .is_some_and(|value| value == host_id.as_str()),
            "主机身份已变化，请重新连接"
        );
    }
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
        let same_id = record.host_id.is_some() && host.host_id == record.host_id;
        let same_route = host.routes.iter().any(|saved| saved.key() == route.key());
        if same_id || (host.host_id.is_none() && same_route) {
            if same_id {
                record.advertised = host.advertised.take();
            }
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
        if let (Some(host_id), Some((cookie, receiver))) = (host_id, remote.monitor.pending.take())
        {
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
        host.host_id.is_some()
            && host.host_id != identity.host_id
            && host.routes.iter().any(|route| route.key() == key)
    }) {
        return Err(HOST_CHANGED.into());
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum WebChoice {
    Auto,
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
) -> Result<ConnectionReply, String> {
    let attempt = Attempt::start(&webview, &desktop, instance.as_deref())?;
    let url = target(&link).map_err(|error| error.to_string())?;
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
    let by_origin = history
        .iter()
        .find(|host| host.origins().any(|origin| origin == requested_origin));
    let saved_id = by_origin.and_then(|host| host.host_id.as_deref());
    let selected_id = expected_host_id.as_deref();
    if saved_id
        .zip(selected_id)
        .is_some_and(|(saved, selected)| saved != selected)
    {
        return Err(HOST_CHANGED.into());
    }
    let mut expected = saved_id.or(selected_id).map(str::to_owned);
    let saved = by_origin.or_else(|| {
        history
            .iter()
            .find(|host| expected.is_some() && host.host_id == expected)
    });
    let can_fallback = !exact && password.is_none() && url.query().is_none();
    let mut candidates = vec![url.clone()];
    if can_fallback {
        if let Some(host) =
            saved.filter(|host| mode == Some(WebChoice::Auto) && host.advertised.is_some())
        {
            candidates = routes::candidates(host, "", false)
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
        if expected
            .as_deref()
            .is_some_and(|id| identity.host_id.as_deref() != Some(id))
        {
            different_host = true;
            continue;
        }
        if expected.is_none() {
            expected.clone_from(&identity.host_id);
        }
        if password.is_some()
            && (identity.transport != "lan" || !identity.password || candidate.query().is_some())
        {
            return Err("此主机未启用局域网密码登录".into());
        }
        let origin = candidate.origin().ascii_serialization();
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
            });
            if expected.is_none() {
                break;
            }
            continue;
        }
        attempt.verify()?;
        let mut workbench = candidate;
        workbench.set_query(None);
        if identity.host_id.is_some() {
            workbench.set_path("/_wingmate/open");
        }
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
    attempt: Attempt<'_>,
    url: Url,
    address: String,
    transport: String,
    host_id: Option<String>,
    relay: Option<Relay>,
) -> Result<(), String> {
    attempt.verify()?;
    let url_for_cookie = url.clone();
    let origin_guard = url.origin();
    let origin = origin_guard.ascii_serialization();
    let desktop = attempt.desktop;
    let app = attempt.webview.app_handle().clone();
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
            .permission("allow-return-local"),
    )
    .map_err(|error| error.to_string())?;
    let expected_origin = serde_json::json!(origin);
    let connection_info = matches!(transport.as_str(), "ssh" | "wsl")
        .then(|| serde_json::json!({ "transport": transport, "address": address }));
    let connection_info = serde_json::json!(connection_info);
    let switch_guard = include_str!("../../../packages/workbench-web/route-page.js");
    let popup_app = app.clone();
    let builder = WebviewBuilder::new(label, WebviewUrl::External(url))
        .focused(false)
        .incognito(relay.is_some())
        .initialization_script(format!(
            r#"if (window === window.top && location.origin === {expected_origin}) {{
                Object.defineProperty(window, '__WINGMATE_RETURN_LOCAL__', {{
                    value: () => window.__TAURI_INTERNALS__.invoke('return_local')
                }});
                {switch_guard}
                const info = {connection_info};
                if (info) Object.defineProperty(window, '__WINGMATE_TRANSPORT__', {{
                    value: Object.freeze(info)
                }});
            }}"#,
        ))
        .on_navigation(move |target| target.origin() == origin_guard)
        .on_new_window(move |url, features| super::popup::open(&popup_app, url, features));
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
    let replaces_web =
        host_id.is_some() && relay.is_none() && desktop.connection.lock().unwrap().remote.is_some();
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
            if routes::checkpoint(attempt.webview).await.as_ref() != Some(checkpoint)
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
            host_id: host_id.clone(),
            monitor,
        })
    };
    pending.0.take();
    if let Some(previous) = previous {
        let _ = previous.view.close();
    }
    render_header(&app);
    if attempt.instance.is_some() {
        let _ = view.set_focus();
    }
    Ok(())
}

#[tauri::command]
pub(super) fn return_local(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
) -> Result<(), String> {
    let source = webview.url().map_err(|error| error.to_string())?;
    let local = connection_panel::local_entry(&webview, &desktop).is_ok();
    let main = webview
        .app_handle()
        .get_webview(&desktop.window_label)
        .ok_or("主窗口已关闭")?;
    let remote = {
        let mut current = desktop.connection.lock().unwrap();
        if !local
            && !current.remote.as_ref().is_some_and(|remote| {
                remote.view.label() == webview.label()
                    && remote.origin == source.origin().ascii_serialization()
            })
        {
            return Err("此页面不能退出远程工作台".into());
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
) -> Result<LocalShareStatus, String> {
    if connection_panel::local_panel(&webview, &desktop).is_err() {
        if matches!(
            command,
            ShareCommand::LanPasswordSet { .. }
                | ShareCommand::LanPasswordReveal
                | ShareCommand::LanPasswordDisable
        ) {
            return Err("请在本机连接浮窗的「局域网」管理密码".into());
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
    .map_err(|error| error.to_string())?
    .map_err(|error| format!("{error:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transport_cancellation_matches_the_panel_and_connection() {
        let job = TransportCancellation {
            panel: "current-panel".into(),
            id: Some(2),
            token: CancellationToken::new(),
        };
        job.cancel("old-panel", Some(2));
        job.cancel("current-panel", Some(1));
        job.cancel("old-panel", None);
        assert!(!job.token.is_cancelled());
        job.cancel("current-panel", Some(2));
        assert!(job.token.is_cancelled());

        let next = TransportCancellation {
            id: Some(3),
            token: CancellationToken::new(),
            ..job
        };
        next.cancel("current-panel", None);
        assert!(next.token.is_cancelled());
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
