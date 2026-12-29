use super::*;
use futures_util::future::join_all;
use reqwest::{header, StatusCode};
use std::time::Instant;
use tokio::sync::{watch, Notify};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(in crate::desktop) struct Route {
    pub(in crate::desktop) kind: String,
    pub(super) origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) interface_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) interface_name: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub(in crate::desktop) struct RouteProbe {
    pub origin: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interface_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interface_name: Option<String>,
    pub reachable: bool,
    pub saved: bool,
    pub can_exchange: bool,
}

impl Route {
    pub(super) fn url(&self) -> Option<Url> {
        let url = target(&self.origin).ok()?;
        if url.query().is_some() {
            return None;
        }
        match self.kind.as_str() {
            "lan"
                if url.scheme() == "http"
                    && super::lan::is_lan_ip(url.host_str()?.parse().ok()?) =>
            {
                Some(url)
            }
            "quick" | "named" if url.scheme() == "https" => Some(url),
            _ => None,
        }
    }
}

pub(in crate::desktop) struct Monitor {
    foreground: watch::Sender<bool>,
    network: Arc<Notify>,
    pub(in crate::desktop) offer: Option<Route>,
    pub(in crate::desktop) notice: &'static str,
    pub(super) pending: Option<(String, watch::Receiver<bool>)>,
    last_network_hint: Option<Instant>,
}

impl Monitor {
    pub(super) fn new(focused: bool, cookie: String) -> Self {
        let (foreground, receiver) = watch::channel(focused);
        Self {
            foreground,
            network: Arc::default(),
            offer: None,
            notice: "",
            last_network_hint: None,
            pending: Some((cookie, receiver)),
        }
    }

    pub(in crate::desktop) fn focus(&self, focused: bool) {
        self.foreground.send_if_modified(|previous| {
            let changed = *previous != focused;
            *previous = focused;
            changed
        });
    }
}

#[tauri::command]
pub(in crate::desktop) fn remote_network_changed(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
) -> Result<(), ErrorInfo> {
    connection_panel::local_entry(&webview, &desktop)?;
    if let Some(remote) = desktop.connection.lock().unwrap().remote.as_mut() {
        let monitor = &mut remote.monitor;
        if *monitor.foreground.borrow()
            && monitor
                .last_network_hint
                .is_none_or(|at| at.elapsed() >= Duration::from_secs(3))
        {
            monitor.last_network_hint = Some(Instant::now());
            monitor.network.notify_one();
        }
    }
    Ok(())
}

pub(super) fn cookie_name(url: &Url) -> String {
    if url.scheme() == "https" {
        "wingmate_public".into()
    } else {
        format!(
            "wingmate_share_{}",
            url.port_or_known_default().unwrap_or(80)
        )
    }
}

pub(super) async fn cookie_for(
    view: &Webview,
    store_label: &str,
    url: Url,
    name: String,
) -> Option<String> {
    let value = session_cookie(view, store_label, url, name.clone())
        .await
        .ok()??;
    Some(format!("{name}={}", uuid::Uuid::parse_str(&value).ok()?))
}

#[derive(Deserialize)]
struct Snapshot {
    host_id: String,
    version: String,
    routes: Vec<Route>,
}

enum Update {
    Snapshot(Snapshot),
    Unchanged,
    Stop(&'static str),
    Failed,
}

async fn fetch(
    client: &reqwest::Client,
    url: &Url,
    host_id: &str,
    cookie: &str,
    version: Option<&str>,
) -> Update {
    let mut url = url.join("/_wingmate/routes").expect("gateway origin");
    if let Some(version) = version {
        url.query_pairs_mut().append_pair("since", version);
    }
    let request = client
        .get(url)
        .timeout(Duration::from_secs(if version.is_some() { 70 } else { 5 }))
        .header("x-wingmate-host-id", host_id)
        .header(header::COOKIE, cookie);
    let started = Instant::now();
    let Ok(mut reply) = request.send().await else {
        return Update::Failed;
    };
    match reply.status() {
        StatusCode::NO_CONTENT if version.is_some() => {
            // Intermediaries occasionally finish a long wait immediately.
            if started.elapsed() < Duration::from_secs(2) {
                tokio::time::sleep(Duration::from_secs(15)).await;
            }
            return Update::Unchanged;
        }
        StatusCode::NOT_FOUND => return Update::Stop(""),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            return Update::Stop("当前入口需要重新配对")
        }
        StatusCode::CONFLICT => return Update::Stop("主机身份已变化"),
        StatusCode::OK => {}
        _ => return Update::Failed,
    }
    let mut bytes = Vec::new();
    loop {
        match reply.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= 32768 => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => break,
            _ => return Update::Failed,
        }
    }
    let Ok(mut snapshot) = serde_json::from_slice::<Snapshot>(&bytes) else {
        return Update::Stop("");
    };
    if snapshot.host_id != host_id {
        return Update::Stop("主机身份已变化");
    }
    if Some(snapshot.version.as_str()) == version
        || snapshot.version.is_empty()
        || snapshot.version.len() > 128
    {
        return Update::Stop("");
    }
    let mut seen = std::collections::HashSet::new();
    snapshot.routes.truncate(64);
    snapshot.routes.retain_mut(|route| {
        let Some(url) = route.url() else { return false };
        route.origin = url.origin().ascii_serialization();
        seen.insert(route.origin.clone())
    });
    Update::Snapshot(snapshot)
}

pub(super) fn with_current<T>(
    view: &Webview,
    update: impl FnOnce(&mut Workbench) -> T,
) -> Option<T> {
    let desktop = view.app_handle().state::<Arc<Desktop>>();
    let mut current = desktop.connection.lock().unwrap();
    let remote = current
        .remote
        .as_mut()
        .filter(|remote| remote.view.label() == view.label())?;
    Some(update(remote))
}

pub(super) fn notice(view: &Webview, offer: Option<Route>, notice: &'static str) {
    let changed = with_current(view, |remote| {
        let changed = remote.monitor.offer != offer || remote.monitor.notice != notice;
        remote.monitor.offer = offer;
        remote.monitor.notice = notice;
        changed
    });
    if changed == Some(true) {
        render_header(view.app_handle());
    }
}

pub(super) fn interface_priority(kind: Option<&str>) -> u8 {
    match kind {
        Some("wifi" | "ethernet") => 0,
        Some("bridge" | "bond" | "vlan") => 1,
        None | Some("unknown") => 2,
        Some("vpn") => 3,
        _ => 4,
    }
}

pub(super) async fn probe_host(desktop: &Desktop, saved: &SavedHost) -> Vec<RouteProbe> {
    let mut entries = Vec::<(Route, bool)>::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(advertised) = &saved.advertised {
        for route in advertised {
            if seen.insert(route.origin.clone()) {
                let is_saved = saved.origins().any(|origin| origin == route.origin);
                entries.push((route.clone(), is_saved));
            }
        }
    }
    for origin in saved.origins() {
        if seen.insert(origin.to_owned()) {
            let kind = if origin.starts_with("https://") {
                "public"
            } else {
                "lan"
            };
            entries.push((
                Route {
                    kind: kind.into(),
                    origin: origin.to_owned(),
                    interface_kind: None,
                    interface_name: None,
                },
                true,
            ));
        }
    }
    let has_key = has_device_key(&desktop.home, &saved.host_id);
    let host_id = saved.host_id.clone();
    let tasks = entries.into_iter().map(|(route, is_saved)| {
        let host_id = host_id.clone();
        async move {
            let reachable = match target(&route.origin).ok() {
                None => false,
                Some(url) => {
                    let is_lan = url.scheme() == "http";
                    let timeout = if is_lan {
                        Duration::from_millis(600)
                    } else {
                        Duration::from_millis(2500)
                    };
                    match client(is_lan) {
                        Ok(http) => probe(&http, &url, timeout)
                            .await
                            .is_some_and(|identity| identity.host_id == host_id),
                        Err(_) => false,
                    }
                }
            };
            RouteProbe {
                origin: route.origin,
                kind: route.kind,
                interface_kind: route.interface_kind,
                interface_name: route.interface_name,
                reachable,
                saved: is_saved,
                can_exchange: has_key || is_saved,
            }
        }
    });
    let mut results = join_all(tasks).await;
    results.sort_by_key(|item| {
        let kind_rank = match item.kind.as_str() {
            "lan" => 0u8,
            "named" => 1,
            "quick" | "public" => 2,
            _ => 3,
        };
        let nic_rank = if item.kind == "lan" {
            interface_priority(item.interface_kind.as_deref())
        } else {
            0
        };
        (!item.reachable, kind_rank, nic_rank, !item.saved)
    });
    results
}

async fn verified(view: &Webview, host: &str, route: &Route) -> Option<(Url, Identity)> {
    let url = route.url()?;
    let timeout = if route.kind == "lan" {
        Duration::from_millis(600)
    } else {
        Duration::from_millis(4000)
    };
    let desktop = view.app_handle().state::<Arc<Desktop>>();
    let http = client(url.scheme() == "http").ok()?;
    let identity = probe(&http, &url, timeout).await?;
    if identity.host_id != host {
        return None;
    }
    if let Some(cookie) =
        cookie_for(view, &desktop.window_label, url.clone(), cookie_name(&url)).await
    {
        if let Ok(response) = http
            .get(url.join("/_wingmate/session").ok()?)
            .header(header::COOKIE, cookie)
            .header("x-wingmate-host-id", host)
            .send()
            .await
        {
            if response.status() == StatusCode::NO_CONTENT
                && check_session_host(&response, &identity).is_ok()
            {
                return Some((url, identity));
            }
        }
    }
    if exchange_session(view, &desktop, &http, &url, &identity)
        .await
        .ok()
        == Some(true)
    {
        return Some((url, identity));
    }
    None
}

pub(super) fn candidates(
    saved: &SavedHost,
    origin: &str,
    healthy: bool,
    has_key: bool,
) -> Vec<Route> {
    let Some(advertised) = saved.advertised.as_ref() else {
        return Vec::new();
    };
    let mut routes = if has_key {
        advertised
            .iter()
            .filter(|route| route.origin != origin && (!healthy || route.kind == "lan"))
            .cloned()
            .collect::<Vec<_>>()
    } else {
        saved
            .origins()
            .filter(|other| *other != origin)
            .filter_map(|other| {
                advertised
                    .iter()
                    .find(|route| route.origin == other)
                    .cloned()
            })
            .filter(|route| !healthy || route.kind == "lan")
            .collect::<Vec<_>>()
    };
    routes.sort_by_key(|route| {
        let kind_rank = match route.kind.as_str() {
            "lan" => 0u8,
            "named" => 1,
            _ => 2,
        };
        let nic_rank = if route.kind == "lan" {
            interface_priority(route.interface_kind.as_deref())
        } else {
            0
        };
        let saved_rank = saved
            .origins()
            .position(|known| known == route.origin)
            .unwrap_or(usize::MAX);
        (kind_rank, nic_rank, saved_rank)
    });
    routes
}

pub(super) async fn evaluate(view: &Webview, js: &str) -> Option<String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let tx = std::sync::Mutex::new(Some(tx));
    view.eval_with_callback(js, move |result| {
        if let Some(tx) = tx.lock().unwrap().take() {
            let _ = tx.send(result);
        }
    })
    .ok()?;
    tokio::time::timeout(Duration::from_secs(1), rx)
        .await
        .ok()?
        .ok()
}

pub(super) async fn checkpoint(view: &Webview) -> Option<String> {
    let result = evaluate(view, "window.__WINGMATE_ROUTE_PAGE__?.checkpoint()").await?;
    let key = serde_json::from_str::<String>(&result).ok()?;
    (key == "recovery" || (key.starts_with("session:") && key.len() < 1024)).then_some(key)
}

fn handover_attempt(view: &Webview, desktop: &Arc<Desktop>) -> Option<Attempt> {
    let current = desktop.connection.lock().unwrap();
    let remote = current.remote.as_ref()?;
    if current.busy
        || current.exit_pending
        || remote.view.label() != view.label()
        || !*remote.monitor.foreground.borrow()
    {
        return None;
    }
    Some(Attempt {
        app: view.app_handle().clone(),
        desktop: desktop.clone(),
        source_label: view.label().to_owned(),
        instance: None,
        revision: (current.revision, current.titlebar.navigation()),
        cancellation: None,
        from_workbench: true,
        detached: false,
        checkpoint: None,
    })
}

async fn switch(
    view: &Webview,
    route: &Route,
    host: &str,
    confirmed: bool,
    healthy: bool,
) -> Result<(), String> {
    let desktop = view.app_handle().state::<Arc<Desktop>>();
    let mut attempt = handover_attempt(view, &desktop).ok_or("连接已变化")?;
    let has_key = has_device_key(&desktop.home, host);
    if !read_history(&desktop.home)
        .unwrap_or_default()
        .iter()
        .any(|saved| {
            saved.host_id == host
                && (has_key || saved.origins().any(|origin| origin == route.origin))
                && saved
                    .advertised
                    .as_ref()
                    .is_some_and(|routes| routes.iter().any(|item| item.origin == route.origin))
        })
    {
        return Err("可切换的入口已变化".into());
    }

    let (mut url, identity) = verified(view, host, route)
        .await
        .ok_or("备用入口不可用或需要重新配对")?;
    if !confirmed {
        attempt.checkpoint = checkpoint(view).await;
        if attempt.checkpoint.is_none() || connection_panel::is_open(view.app_handle()) {
            notice(
                view,
                Some(route.clone()),
                if healthy { "" } else { "当前连接中断" },
            );
            return Ok(());
        }
    }
    attempt.verify()?;
    let transport = identity.transport.clone();
    url.set_path("/_wingmate/open");
    if let Err(error) = open_workbench(
        attempt,
        url,
        route.origin.clone(),
        transport,
        identity.host_id.clone(),
        None,
    )
    .await
    {
        if !confirmed && (error == "请在保存当前工作后切换" || error == "备用入口工作台未就绪")
        {
            notice(
                view,
                Some(route.clone()),
                if healthy { "" } else { "当前连接中断" },
            );
            return Ok(());
        }
        return Err(error);
    }
    // Replacing the old view cancels its watcher. Finish recording on the new connection's lifetime.
    let desktop = Arc::clone(&desktop);
    let route = HostRoute::Web {
        origin: route.origin.clone(),
    };
    tauri::async_runtime::spawn(async move { remember_host(&desktop, identity, route, true).await })
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(in crate::desktop) async fn switch_remote_route(
    webview: Webview,
    desktop: State<'_, Arc<Desktop>>,
    expected: String,
) -> Result<(), ErrorInfo> {
    connection_panel::local_entry(&webview, &desktop)?;
    let (view, host, route) = {
        let current = desktop.connection.lock().unwrap();
        let remote = current
            .remote
            .as_ref()
            .ok_or_else(|| ErrorInfo::new("conflict", "远程工作台已关闭"))?;
        let route = remote
            .monitor
            .offer
            .clone()
            .filter(|route| route.origin == expected)
            .ok_or_else(|| ErrorInfo::new("conflict", "可切换的入口已变化"))?;
        (remote.view.clone(), remote.host_id.clone(), route)
    };
    Ok(switch(&view, &route, &host, true, false).await?)
}

// A failed route subscription alone cannot establish that the active workbench was lost.
async fn recheck_gateway(http: &reqwest::Client, url: &Url, host: &str, cookie: &str) -> Update {
    let Some(identity) = probe(http, url, Duration::from_secs(3)).await else {
        return Update::Failed;
    };
    if identity.host_id != host {
        return Update::Stop("主机身份已变化");
    }
    let Ok(reply) = http
        .get(url.join("/_wingmate/session").expect("gateway origin"))
        .header(header::COOKIE, cookie)
        .header("x-wingmate-host-id", host)
        .send()
        .await
    else {
        return Update::Failed;
    };
    match reply.status() {
        StatusCode::NO_CONTENT if check_session_host(&reply, &identity).is_ok() => {
            Update::Unchanged
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Update::Stop("当前入口需要重新配对"),
        StatusCode::CONFLICT | StatusCode::NO_CONTENT => Update::Stop("主机身份已变化"),
        _ => Update::Failed,
    }
}

fn apply_snapshot(view: &Webview, desktop: &Desktop, host: &str, routes: Vec<Route>) {
    let changed = with_current(view, |remote| {
        let mut changed = false;
        if !remote.monitor.notice.is_empty()
            || remote
                .monitor
                .offer
                .as_ref()
                .is_some_and(|route| !routes.contains(route))
        {
            remote.monitor.offer = None;
            remote.monitor.notice = "";
            changed = true;
        }
        if let Some(route) = routes.iter().find(|route| {
            route.origin == remote.origin && matches!(route.kind.as_str(), "quick" | "named")
        }) {
            changed |= remote.transport != route.kind;
            remote.transport.clone_from(&route.kind);
        }
        changed
    });
    if changed.is_none() {
        return;
    }
    if changed == Some(true) {
        render_header(view.app_handle());
    }
    let records = read_history(&desktop.home).unwrap_or_default();
    let Some(saved) = records.iter().find(|entry| entry.host_id == host) else {
        return;
    };
    if saved.advertised.as_ref() == Some(&routes) {
        return;
    }
    if change_history(&desktop.home, |records| {
        if let Some(entry) = records.iter_mut().find(|entry| entry.host_id == host) {
            entry.advertised = Some(routes);
        }
    })
    .is_ok()
    {
        connection_panel::refresh_records(view.app_handle(), desktop);
    }
}

// Interrupt the subscription, not a candidate WebView that is already restoring the session.
async fn refresh_requested(network: &Notify, next_probe: Option<Instant>) {
    if let Some(at) = next_probe {
        let _ = tokio::time::timeout_at(at.into(), network.notified()).await;
    } else {
        network.notified().await;
    }
}

pub(super) fn start(view: Webview, host: String, name: String, mut focused: watch::Receiver<bool>) {
    tauri::async_runtime::spawn(async move {
        let Some((origin, pinned, network)) = with_current(&view, |remote| {
            (
                remote.origin.clone(),
                remote._relay.is_some() || remote.transport == "local",
                remote.monitor.network.clone(),
            )
        }) else {
            return;
        };
        let Ok(url) = Url::parse(&origin) else { return };
        let Ok(http) = client(url.scheme() == "http") else {
            return;
        };
        let desktop = view.app_handle().state::<Arc<Desktop>>();
        let public = !pinned && url.scheme() == "https";
        let mut next_probe = Instant::now() + Duration::from_secs(30);
        let mut version = None;
        let mut failures = 0u32;
        let mut key_synced = has_device_key(&desktop.home, &host);
        loop {
            if focused.wait_for(|active| *active).await.is_err() {
                return;
            }
            let cycle = async {
                let cookie = cookie_for(&view, view.label(), url.clone(), name.clone()).await;
                if !key_synced {
                    if let Some(cookie) = cookie.as_deref() {
                        key_synced = true;
                        let _ = ensure_device_key(&http, &url, &host, cookie, &desktop.home).await;
                    }
                }
                let mut update = match cookie.as_deref() {
                    Some(cookie) => tokio::select! {
                        biased;
                        _ = refresh_requested(&network, (public && version.is_some()).then_some(next_probe)), if !pinned => {
                            version = None;
                            next_probe = Instant::now();
                            return true;
                        }
                        reply = fetch(&http, &url, &host, cookie, version.as_deref()) => reply,
                    },
                    None if pinned && version.is_none() && failures < 4 => Update::Failed, // SSH/WSL pairs inside the new WebView.
                    None => Update::Stop("当前入口需要重新配对"),
                };
                if matches!(update, Update::Failed) && (!pinned || failures > 0) {
                    if let Some(cookie) = cookie.as_deref() {
                        update = recheck_gateway(&http, &url, &host, cookie).await;
                        if matches!(update, Update::Unchanged) {
                            tokio::select! {
                                _ = tokio::time::sleep(Duration::from_secs(30)) => {}
                                _ = network.notified(), if !pinned => { next_probe = Instant::now(); }
                            }
                            version = None;
                        }
                    }
                }
                let announced_change = matches!(update, Update::Snapshot(_)) && version.is_some();
                match update {
                    Update::Stop(message) => {
                        notice(&view, None, message);
                        return false;
                    }
                    Update::Snapshot(snapshot) => {
                        failures = 0;
                        version = Some(snapshot.version);
                        apply_snapshot(&view, &desktop, &host, snapshot.routes);
                    }
                    Update::Unchanged => failures = 0,
                    Update::Failed => failures = failures.saturating_add(1),
                }
                if !pinned
                    && (failures > 0
                        || (public && (announced_change || Instant::now() >= next_probe)))
                {
                    next_probe = Instant::now() + Duration::from_secs(300);
                    let saved = read_history(&desktop.home)
                        .unwrap_or_default()
                        .into_iter()
                        .find(|record| record.host_id == host);
                    let has_key = has_device_key(&desktop.home, &host);
                    let mut found = false;
                    if let Some(saved) = saved {
                        for route in candidates(&saved, &origin, failures == 0, has_key) {
                            if switch(&view, &route, &host, false, failures == 0)
                                .await
                                .is_ok()
                            {
                                found = true;
                                break;
                            }
                        }
                    }
                    if !found {
                        notice(
                            &view,
                            None,
                            if failures == 0 {
                                ""
                            } else {
                                "连接中断，正在重试"
                            },
                        );
                    }
                } else if failures == 0 && url.scheme() == "http" {
                    notice(&view, None, "");
                }
                if failures > 0 {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(
                            (2u64 << failures.min(6).saturating_sub(1)).min(60),
                        )) => {}
                        _ = network.notified(), if !pinned => { next_probe = Instant::now(); }
                    }
                    // Retry a failed long wait with an immediate snapshot.
                    version = None;
                }
                true
            };
            tokio::select! {
                biased;
                change = focused.changed() => {
                    if change.is_err() { return; }
                    version = None;
                    next_probe = Instant::now();
                }
                keep = cycle => { if !keep { return; } }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lan_recheck_wakes_on_deadline_or_network_change() {
        let network = Notify::new();
        assert!(
            tokio::time::timeout(Duration::from_millis(10), refresh_requested(&network, None))
                .await
                .is_err()
        );
        let limit = Duration::from_secs(1);
        tokio::time::timeout(limit, refresh_requested(&network, Some(Instant::now())))
            .await
            .unwrap();
        network.notify_one();
        tokio::time::timeout(
            limit,
            refresh_requested(&network, Some(Instant::now() + Duration::from_secs(30))),
        )
        .await
        .unwrap();
    }

    #[test]
    fn automatic_routes_require_both_a_saved_connection_and_a_current_announcement() {
        let mut host: SavedHost = serde_json::from_value(serde_json::json!({
            "host_id":"host", "routes":[
                {"kind":"web","origin":"https://old.example"},
                {"kind":"web","origin":"https://named.example"},
                {"kind":"web","origin":"http://192.168.1.6:8746"},
                {"kind":"web","origin":"http://192.168.1.5:8746"},
                {"kind":"ssh","profile_id":"profile","address":"server"}
            ],
            "advertised":[
                {"kind":"quick","origin":"https://new.example"},
                {"kind":"named","origin":"https://named.example"},
                {"kind":"lan","origin":"http://192.168.1.5:8746"},
                {"kind":"lan","origin":"http://192.168.1.6:8746"}
            ]
        }))
        .unwrap();
        let origins = |routes: Vec<Route>| {
            routes
                .into_iter()
                .map(|route| route.origin)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            origins(candidates(&host, "", false, false)),
            [
                "http://192.168.1.6:8746",
                "http://192.168.1.5:8746",
                "https://named.example"
            ]
        );
        assert_eq!(
            origins(candidates(&host, "", false, true)),
            [
                "http://192.168.1.6:8746",
                "http://192.168.1.5:8746",
                "https://named.example",
                "https://new.example"
            ]
        );
        assert_eq!(
            origins(candidates(&host, "http://192.168.1.6:8746", true, false)),
            ["http://192.168.1.5:8746"]
        );
        host.advertised = None;
        assert!(candidates(&host, "", false, true).is_empty());
    }

    #[test]
    fn preparing_an_alternate_keeps_the_last_used_transport() {
        let mut records: Vec<SavedHost> = serde_json::from_value(serde_json::json!([{
            "host_id":"host", "routes":[{"kind":"ssh","profile_id":"profile","address":"server"}],
            "advertised":[{"kind":"named","origin":"https://named.example"}]
        }]))
        .unwrap();
        let identity = || Identity {
            product: "wingmate".into(),
            transport: "public".into(),
            name: None,
            host_id: "host".into(),
            password: false,
        };
        let route = HostRoute::Web {
            origin: "https://named.example".into(),
        };
        record_host(&mut records, identity(), route.clone(), false);
        assert_eq!(records[0].routes[0].key(), "profile");
        assert_eq!(records[0].routes[1].key(), route.key());
        assert_eq!(records[0].advertised.as_ref().unwrap().len(), 1);
        record_host(&mut records, identity(), route.clone(), true);
        assert_eq!(records[0].routes[0].key(), route.key());
        assert_eq!(records[0].routes.len(), 2);
    }

    #[test]
    fn rejects_unknown_kinds_invites_and_loopback_from_announcements() {
        for (kind, origin) in [
            ("ssh", "https://remote.example"),
            ("named", "https://named.example/?auth=private"),
            ("lan", "http://127.0.0.1:8746"),
            ("quick", "http://192.168.0.1"),
            ("lan", "https://named.example"),
        ] {
            assert!(Route {
                kind: kind.into(),
                origin: origin.into(),
                interface_kind: None,
                interface_name: None,
            }
            .url()
            .is_none());
        }
    }

    #[test]
    fn hmac_and_interface_priority_match_expectations() {
        assert_eq!(
            hmac_sha256_hex("Jefe", "what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert!(interface_priority(Some("wifi")) < interface_priority(Some("vpn")));
        assert!(interface_priority(Some("vpn")) < interface_priority(Some("wsl")));
    }
}
