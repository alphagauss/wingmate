//! 桌面窗口、首页与连接观察；经发行入口连接独立管理服务。
mod bridge;
mod connection_panel;
mod download;
mod popup;
mod remote;
mod remote_install;
mod remote_profiles;
mod remote_relay;
mod remote_ssh;
mod remote_wsl;
mod startup_page;
mod titlebar;
mod window_state;

use anyhow::{Context, Result};
use startup_page::{CardStatus, StartupPage};
use std::{
    cell::Cell,
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    webview::PageLoadEvent, AppHandle, Manager, Url, Webview, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use wingmate_launcher::{
    errors::ErrorInfo,
    service::{self, BootstrapProgress, HostStatus, RestartTarget, Snapshot, StartupStage},
    RUNTIME_REVISION,
};

#[cfg(target_os = "macos")]
fn activate_app() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;

    if let Some(main_thread) = MainThreadMarker::new() {
        #[allow(deprecated)]
        NSApplication::sharedApplication(main_thread).activateIgnoringOtherApps(true);
    }
}

#[cfg(all(target_os = "macos", feature = "custom-protocol"))]
fn set_dock_icon() -> Result<()> {
    if std::env::current_exe()
        .is_ok_and(|exe| wingmate_launcher::components::is_app_bundle_executable(&exe))
    {
        return Ok(());
    }
    use objc2::{AllocAnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSData;

    let main_thread =
        MainThreadMarker::new().ok_or_else(|| anyhow::anyhow!("Dock 图标必须在主线程设置"))?;
    let data = NSData::with_bytes(include_bytes!("../icons/icon-macos.png"));
    let icon = NSImage::initWithData(NSImage::alloc(), &data)
        .ok_or_else(|| anyhow::anyhow!("无法加载 Wingmate Dock 图标"))?;
    unsafe { NSApplication::sharedApplication(main_thread).setApplicationIconImage(Some(&icon)) };
    Ok(())
}

#[derive(Default)]
enum View {
    #[default]
    Home,
    Workspace(Workspace),
    UpdateAvailable(Option<RestartTarget>),
    ReopenFailed,
}

#[derive(Clone)]
struct Workspace {
    state: Snapshot,
    origin: String,
}

enum Observation {
    Ignore,
    KeepPage { disconnected: bool },
    Connect(HostStatus),
    ShowHome(CardStatus),
}

#[derive(Default)]
struct ConnectionState {
    busy: bool,
    active_operations: usize,
    exit_pending: bool,
    revision: u64,
    last: Option<RestartTarget>,
    service_update: bool,
    desktop_update: bool,
    view: View,
    authorized_origins: HashSet<String>,
    titlebar_theme: titlebar::Theme,
    titlebar: titlebar::Frame,
    remote: Option<remote::Workbench>,
}

impl ConnectionState {
    fn begin_operation(&mut self) -> bool {
        if self.busy || self.exit_pending {
            return false;
        }
        self.busy = true;
        self.active_operations += 1;
        self.revision += 1;
        true
    }

    fn observation_revision(&self) -> Option<u64> {
        (!self.busy && self.remote.is_none()).then_some(self.revision)
    }

    fn defer_exit(&mut self) -> bool {
        self.exit_pending = self.active_operations > 0;
        self.exit_pending
    }

    fn operation_finished(&mut self) -> bool {
        self.active_operations -= 1;
        self.exit_pending && self.active_operations == 0
    }

    fn workspace(&self) -> Option<&Workspace> {
        match &self.view {
            View::Workspace(state) => Some(state),
            _ => None,
        }
    }

    fn connected_workspace(&self, url: &Url, instance: &str) -> Result<&Snapshot, String> {
        let state = self.workspace().ok_or("后台尚未连接")?;
        if state.state.instance != instance || state.origin != url.origin().ascii_serialization() {
            return Err("后台实例已更换，请重新连接".into());
        }
        Ok(&state.state)
    }

    fn direct_workspace_target(
        &self,
        host: &HostStatus,
        service_revision: &str,
        runtime_revision: Option<&str>,
    ) -> Option<Snapshot> {
        if self.desktop_update || host.revision != service_revision {
            return None;
        }
        host.business
            .as_ref()
            .filter(|state| {
                state.phase == "running" && state.runtime_revision.as_deref() == runtime_revision
            })
            .cloned()
    }

    fn try_direct_workspace(&mut self, app: &tauri::AppHandle, desktop: &Desktop) -> Option<Url> {
        if self.desktop_update {
            return None;
        }
        let host = service::host_status(&desktop.home).ok()??;
        let state = self.direct_workspace_target(
            &host,
            &desktop.service_revision,
            desktop.runtime_revision.as_deref(),
        )?;
        let link = service::desktop_session(&desktop.home, &host.instance, &state.instance).ok()?;
        let url = Url::parse(&link).ok()?;
        if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.port().is_none() {
            return None;
        }
        let origin = url.origin().ascii_serialization();
        if !self.authorized_origins.contains(&origin) {
            bridge::authorize(app, &origin).ok()?;
            self.authorized_origins.insert(origin.clone());
        }
        self.last = Some(RestartTarget::from_status(&host));
        self.service_update = false;
        self.view = View::Workspace(Workspace { state, origin });
        Some(url)
    }

    fn open_workspace(
        &mut self,
        app: &tauri::AppHandle,
        desktop: &Desktop,
        service_instance: &str,
        state: Snapshot,
    ) -> Result<()> {
        let link = service::desktop_session(&desktop.home, service_instance, &state.instance)?;
        let url = Url::parse(&link).context("后台未提供可用的工作台地址")?;
        anyhow::ensure!(
            url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port().is_some(),
            "本机工作台地址无效"
        );
        let origin = url.origin().ascii_serialization();
        if !self.authorized_origins.contains(&origin) {
            bridge::authorize(app, &origin)?;
            self.authorized_origins.insert(origin.clone());
        }
        self.view = View::Workspace(Workspace { state, origin });
        desktop.page.open_workspace(app, url);
        Ok(())
    }

    fn connect(
        &mut self,
        app: &tauri::AppHandle,
        desktop: &Desktop,
        host: HostStatus,
        continued: bool,
    ) {
        let page = &desktop.page;
        self.last = Some(RestartTarget::from_status(&host));
        self.service_update = host.revision != desktop.service_revision;
        let runtime_update = host
            .business
            .as_ref()
            .is_some_and(|state| state.runtime_revision != desktop.runtime_revision);
        let backend_update = self.service_update || runtime_update;
        if !continued && (backend_update || self.desktop_update) {
            let target = self.last.clone().filter(|_| backend_update);
            self.view = View::UpdateAvailable(target.clone());
            page.show(
                app,
                CardStatus::update_available(
                    self.service_update,
                    runtime_update,
                    self.desktop_update,
                    target,
                ),
            );
        } else if let Some(state) = host.business {
            if self.workspace().is_some_and(|workspace| {
                workspace.state.instance == state.instance
                    && Some(&workspace.origin) == web_origin(&host.web_address).as_ref()
            }) {
                return;
            }
            if let Err(error) = self.open_workspace(app, desktop, &host.instance, state) {
                self.view = View::Home;
                page.show(
                    app,
                    CardStatus::failure(StartupStage::Connecting, format!("{error:#}")),
                );
            }
        } else {
            self.view = View::Home;
            page.show(app, CardStatus::stopped());
        }
    }

    fn finish_operation(
        &mut self,
        app: &tauri::AppHandle,
        desktop: &Desktop,
        continued: bool,
        outcome: Result<Option<HostStatus>, CardStatus>,
    ) {
        let page = &desktop.page;
        if continued && outcome.is_ok() {
            self.desktop_update = false;
        }
        match outcome {
            Ok(Some(state)) => self.connect(app, desktop, state, continued),
            Ok(None) => {
                self.last = None;
                if self.desktop_update {
                    self.view = View::UpdateAvailable(None);
                    page.show(app, CardStatus::update_available(false, false, true, None));
                } else {
                    self.view = View::Home;
                    page.show(app, CardStatus::stopped());
                }
            }
            Err(status) => {
                self.view = if status.can_retry_reopen() {
                    View::ReopenFailed
                } else {
                    View::Home
                };
                page.show(app, status);
            }
        }
        if let Some(window) = app.get_window(&desktop.window_label) {
            titlebar::connection_title(&window, desktop.title, false);
        }
        self.busy = false;
    }

    fn observe(
        &mut self,
        revision: u64,
        status: Result<Option<HostStatus>>,
        desired_service: &str,
    ) -> Observation {
        // 操作开始前发出的轮询不能覆盖操作结果。
        if self.observation_revision() != Some(revision) || matches!(self.view, View::ReopenFailed)
        {
            return Observation::Ignore;
        }
        match status {
            Ok(Some(host)) => {
                let phase = host.business.as_ref().map(|state| state.phase.as_str());
                if matches!(phase, Some("starting" | "stopping")) {
                    return Observation::Ignore;
                }
                if phase == Some("running") || (phase.is_none() && host.revision != desired_service)
                {
                    return if self
                        .last
                        .as_ref()
                        .is_some_and(|target| target.matches(&host))
                        && self.workspace().is_none_or(|workspace| {
                            Some(&workspace.origin) == web_origin(&host.web_address).as_ref()
                        }) {
                        Observation::KeepPage {
                            disconnected: false,
                        }
                    } else {
                        Observation::Connect(host)
                    };
                }
                if let Some(state) = host.business {
                    if matches!(self.view, View::Home) {
                        return Observation::Ignore;
                    }
                    self.view = View::Home;
                    return Observation::ShowHome(CardStatus::failure(
                        StartupStage::Connecting,
                        state.error.unwrap_or_else(|| "后台未运行".into()),
                    ));
                }
                self.observe_stopped()
            }
            Ok(None) => self.observe_stopped(),
            Err(_) if self.workspace().is_some() => {
                // 短暂断连不销毁页面和输入草稿。
                Observation::KeepPage { disconnected: true }
            }
            Err(_) => Observation::Ignore,
        }
    }

    fn observe_stopped(&mut self) -> Observation {
        self.last = None;
        if matches!(self.view, View::UpdateAvailable(None)) {
            return Observation::Ignore;
        }
        if self.desktop_update {
            self.view = View::UpdateAvailable(None);
            return Observation::ShowHome(CardStatus::update_available(false, false, true, None));
        }
        match std::mem::take(&mut self.view) {
            View::Home => Observation::Ignore,
            _ => Observation::ShowHome(CardStatus::stopped()),
        }
    }
}

fn web_origin(address: &Option<std::net::SocketAddrV4>) -> Option<String> {
    address.map(|address| format!("http://{address}"))
}

enum Operation {
    Start,
    Inspect,
    Continue(Option<RestartTarget>),
    Stop(String),
    RestartDsh(String),
    Update(Option<RestartTarget>, Option<service::ToolchainBusy>),
}

fn run_operation(
    app: &tauri::AppHandle,
    desktop: &Desktop,
    action: &Operation,
    ready: impl FnOnce(Result<Option<HostStatus>, CardStatus>),
) -> Result<(), CardStatus> {
    let home = &desktop.home;
    let stage = Cell::new(StartupStage::Checking);
    let reopening = Cell::new(false);
    let report = |progress| match progress {
        BootstrapProgress::Stage(next) => {
            stage.set(next);
            desktop.page.show_progress(app, next);
        }
        BootstrapProgress::Extract(percent) => {
            stage.set(StartupStage::Extracting);
            desktop.page.show_extract_progress(app, percent);
        }
    };
    let connected = |state: &Snapshot| {
        (|| -> Result<Option<HostStatus>> {
            let host =
                service::host_status(home)?.ok_or_else(|| anyhow::anyhow!("管理服务已退出"))?;
            anyhow::ensure!(
                host.business.as_ref().is_some_and(
                    |current| current.instance == state.instance && current.phase == "running"
                ),
                "业务后台实例已更换，请重新检查"
            );
            Ok(Some(host))
        })()
        .map_err(|error| CardStatus::failure(StartupStage::Connecting, format!("{error:#}")))
    };
    let result = (|| -> Result<()> {
        match action {
            Operation::Stop(instance) => {
                report(BootstrapProgress::Stage(StartupStage::Stopping));
                service::stop_instance(home, instance).map(|()| ready(Ok(None)))
            }
            Operation::RestartDsh(instance) => {
                report(BootstrapProgress::Stage(StartupStage::Stopping));
                service::restart_instance(home, instance).map(|host| ready(Ok(Some(host))))
            }
            Operation::Update(target, blocked) => {
                let approval = blocked
                    .as_ref()
                    .map_or(service::ToolchainApproval::None, |busy| {
                        service::ToolchainApproval::Listed(&busy.0)
                    });
                if target.is_some() || wingmate_launcher::IS_DEV {
                    service::restart_with_toolchain_approval(
                        home,
                        target.as_ref(),
                        approval,
                        report,
                        |state| {
                            if wingmate_launcher::IS_DEV {
                                ready(connected(state));
                            }
                        },
                    )?;
                }
                if wingmate_launcher::IS_DEV {
                    return Ok(());
                }
                reopening.set(true);
                desktop
                    .page
                    .show(app, CardStatus::reopening(target.is_some()));
                service::request_desktop_reopen(home)
            }
            Operation::Inspect | Operation::Continue(None) => {
                ready(Ok(service::connection_status(home)?));
                Ok(())
            }
            Operation::Start => {
                let host = service::host_status(home)?;
                if host.as_ref().is_some_and(|host| {
                    host.business.is_none() && host.revision != desktop.service_revision
                }) {
                    ready(Ok(host));
                    Ok(())
                } else {
                    service::start_with_progress(home, report, |state| ready(connected(state)))
                        .map(drop)
                }
            }
            Operation::Continue(Some(target)) => {
                report(BootstrapProgress::Stage(StartupStage::Connecting));
                let host = service::host_status(home)?
                    .ok_or_else(|| anyhow::anyhow!("管理服务已退出，请重新检查"))?;
                anyhow::ensure!(target.matches(&host), "后台实例已更换，请重新检查");
                if let Some(state) = &host.business {
                    anyhow::ensure!(state.phase == "running", "后台正在切换，请稍后重试");
                    ready(Ok(Some(host)));
                    Ok(())
                } else {
                    service::start_with_progress(home, report, |state| ready(connected(state)))
                        .map(drop)
                }
            }
        }
    })();
    result.map_err(|error| {
        let detail = format!("{error:#}");
        if reopening.get() {
            CardStatus::reopen_failure(detail)
        } else if let Some(blocked) = error.downcast_ref::<service::ToolchainBusy>() {
            match service::host_status(home) {
                Ok(Some(host)) if host.business.is_none() => {
                    CardStatus::toolchain_busy(RestartTarget::from_status(&host), blocked.clone())
                }
                _ => CardStatus::failure(stage.get(), detail),
            }
        } else {
            CardStatus::failure(stage.get(), detail)
        }
    })
}

struct Desktop {
    home: PathBuf,
    service_revision: String,
    runtime_revision: Option<String>,
    window_label: String,
    startup_link: Mutex<Option<String>>,
    title: &'static str,
    page: StartupPage,
    connection: Mutex<ConnectionState>,
    lan_scan: Mutex<Option<remote::LanScan>>,
    transport_job: Mutex<Option<remote::TransportState>>,
}

fn desktop_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(&app.state::<Arc<Desktop>>().window_label)
}

fn desktop_webview(app: &AppHandle) -> Option<Webview> {
    app.get_webview(&app.state::<Arc<Desktop>>().window_label)
}

impl Desktop {
    fn main_url(&self, webview: &Webview) -> Result<Url, String> {
        if webview.label() != self.window_label {
            return Err("此操作只能由主页面执行".into());
        }
        webview.url().map_err(|error| error.to_string())
    }

    fn run_operation(&self, app: &tauri::AppHandle, action: Operation) {
        let continued = matches!(&action, Operation::Continue(_) | Operation::RestartDsh(_));
        let publish = |outcome| {
            let mut current = self.connection.lock().unwrap();
            if !current.exit_pending {
                current.finish_operation(app, self, continued, outcome);
            }
        };
        if let Err(status) = run_operation(app, self, &action, publish) {
            publish(Err(status));
        }
        if self.connection.lock().unwrap().operation_finished() {
            app.exit(0);
        }
    }

    fn submit(self: &Arc<Self>, app: tauri::AppHandle, action: Operation) {
        let desktop = self.clone();
        std::thread::spawn(move || desktop.run_operation(&app, action));
    }
}

#[tauri::command]
fn home_backend(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    action: String,
    expected: Option<RestartTarget>,
    blocked: Option<service::ToolchainBusy>,
) -> Result<(), ErrorInfo> {
    if !desktop
        .main_url(&webview)
        .is_ok_and(|url| desktop.page.is_home(&url))
    {
        return Err(ErrorInfo::new(
            "forbidden",
            "此操作只能在 Wingmate 首页执行",
        ));
    }
    let mut current = desktop.connection.lock().unwrap();
    if current.busy || current.exit_pending {
        return Err(ErrorInfo::new("conflict", "后台操作正在进行"));
    }
    let app = webview.app_handle();
    let operation = match action.as_str() {
        "start" => Operation::Start,
        "force-toolchain" => {
            let target = expected
                .ok_or_else(|| ErrorInfo::new("invalid_request", "缺少待更新后台的身份"))?;
            let blocked = blocked
                .filter(|blocked| desktop.page.confirms_toolchain(&target, blocked))
                .ok_or_else(|| ErrorInfo::new("conflict", "占用进程已变化，请重新确认"))?;
            Operation::Update(Some(target), Some(blocked))
        }
        "retry-reopen" if matches!(current.view, View::ReopenFailed) => {
            Operation::Update(None, None)
        }
        "continue" | "restart" | "update-desktop" => {
            let View::UpdateAvailable(target) = &current.view else {
                return Err(ErrorInfo::new("conflict", "没有待切换的后台，请重新连接"));
            };
            match action.as_str() {
                "continue" => Operation::Continue(target.clone()),
                "restart" if target.is_some() && *target == expected => {
                    Operation::Update(expected, None)
                }
                "update-desktop" if target.is_none() => Operation::Update(None, None),
                _ => return Err(ErrorInfo::new("conflict", "待更新组件已变化，请重新确认")),
            }
        }
        _ => return Err(ErrorInfo::new("invalid_request", "未知的后台操作")),
    };
    current.begin_operation();
    drop(current);
    desktop.inner().submit(app.clone(), operation);
    Ok(())
}

#[tauri::command]
fn manage_backend(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    action: String,
    instance: String,
) -> Result<(), ErrorInfo> {
    let url = desktop.main_url(&webview)?;
    let mut current = desktop.connection.lock().unwrap();
    let state = current.connected_workspace(&url, &instance)?;
    let operation = match action.as_str() {
        "stop" => Operation::Stop(instance),
        "restart_dsh" => Operation::RestartDsh(instance),
        // Installed older plugins use "restart" for the launcher operation.
        "restart" | "update" => {
            if action == "update"
                && !current.service_update
                && state.runtime_revision == desktop.runtime_revision
            {
                return Err(ErrorInfo::new("conflict", "没有待切换的后台组件"));
            }
            Operation::Update(
                Some(
                    current
                        .last
                        .clone()
                        .ok_or_else(|| ErrorInfo::new("conflict", "后台实例不可用，请重新连接"))?,
                ),
                None,
            )
        }
        _ => return Err(ErrorInfo::new("invalid_request", "未知的后台操作")),
    };
    if !current.begin_operation() {
        return Err(ErrorInfo::new("conflict", "后台操作正在进行"));
    }
    drop(current);
    desktop
        .inner()
        .submit(webview.app_handle().clone(), operation);
    Ok(())
}

macro_rules! desktop_commands {
    ($callback:ident) => {
        $callback![
            home_backend,
            manage_backend,
            bridge::open_dsh_home,
            bridge::pick_workspace_directory,
            bridge::browser_protocol,
            bridge::login_startup,
            bridge::dsh_command,
            titlebar::window_chrome,
            connection_panel::open_connections,
            connection_panel::close_connections,
            connection_panel::report_main_error,
            remote::connect_remote,
            remote::routes::remote_network_changed,
            remote::routes::switch_remote_route,
            remote_ssh::connect_ssh,
            remote_ssh::check_ssh_update,
            remote_ssh::update_ssh,
            remote_wsl::list_wsl,
            remote_wsl::connect_wsl,
            remote_wsl::check_wsl_update,
            remote_wsl::update_wsl,
            remote::scan_lan,
            remote::cancel_lan_scan,
            remote::connection_history,
            remote::probe_host_routes,
            remote::forget_host,
            remote::transport_status,
            remote::enter_ready_transport,
            remote::cancel_transport_connection,
            remote_profiles::transport_profiles,
            remote_profiles::save_ssh_profile,
            remote_profiles::delete_ssh_profile,
            connection_panel::open_tunnel_settings,
            remote::oauth::oauth_origin,
            remote::return_local,
            remote::local_share
        ]
    };
}

macro_rules! build_invoke_handler {
    ($($($segment:ident)::+),+ $(,)?) => {
        tauri::generate_handler![$($($segment)::+),+]
    };
}

pub fn run(home: PathBuf) -> Result<()> {
    let service_revision = match std::env::var("WINGMATE_SERVICE_REVISION") {
        Ok(revision) => revision,
        Err(std::env::VarError::NotPresent) => wingmate_launcher::components::service_revision()?,
        Err(error) => return Err(error.into()),
    };
    let runtime_revision = std::env::var("WINGMATE_TARGET_RUNTIME_REVISION")
        .ok()
        .filter(|revision| !revision.is_empty())
        .or_else(|| RUNTIME_REVISION.map(str::to_owned));
    let authorization = std::env::var("WINGMATE_AUTHORIZE").ok();
    std::env::remove_var("WINGMATE_AUTHORIZE");
    let desktop_action = std::env::var("WINGMATE_DESKTOP_ACTION").unwrap_or_default();
    let primary = if authorization.is_none() {
        window_state::PrimaryWindow::claim(&home)?
    } else {
        None
    };
    let window_label = if primary.is_some() {
        "main".into()
    } else {
        format!("temporary-{}", std::process::id())
    };
    let title = if wingmate_launcher::IS_DEV {
        "Wingmate · 开发版"
    } else {
        "Wingmate"
    };
    let connection = ConnectionState {
        desktop_update: desktop_action == "update",
        ..ConnectionState::default()
    };
    let context = tauri::generate_context!();
    let dev_url = context
        .config()
        .build
        .dev_url
        .as_ref()
        .filter(|_| tauri::is_dev());
    let desktop = Arc::new(Desktop {
        home,
        service_revision,
        runtime_revision,
        window_label,
        startup_link: Mutex::new(authorization),
        title,
        page: StartupPage::new(dev_url),
        connection: Mutex::new(connection),
        lan_scan: Mutex::default(),
        transport_job: Mutex::default(),
    });
    let exit_state = desktop.clone();
    tauri::Builder::default()
        .manage(desktop.clone())
        .manage(download::WebviewDownloadState::default())
        .invoke_handler(desktop_commands!(build_invoke_handler))
        .setup(move |app| {
            #[cfg(all(target_os = "macos", feature = "custom-protocol"))]
            set_dock_icon()?;
            // The callback helper needs the desktop cookie store, not a local workspace.
            let startup_link = desktop.startup_link.lock().unwrap().take();
            if let Some(link) = startup_link {
                WebviewWindowBuilder::new(app, &desktop.window_label, WebviewUrl::External(Url::parse("about:blank")?))
                    .visible(false)
                    .focused(false)
                    .skip_taskbar(true)
                    .build()?;
                remote::oauth::open_link(app.handle(), link, true);
                return Ok(());
            }
            // 在初始化 WebView 之前先尝试热启动直连；否则立即并行拉起后台，避免串行等待窗口创建。
            let initial_url = {
                let mut current = desktop.connection.lock().unwrap();
                if let Some(url) = current.try_direct_workspace(app.handle(), &desktop) {
                    WebviewUrl::External(url)
                } else {
                    current.begin_operation();
                    drop(current);
                    let startup = match desktop_action.as_str() {
                        "update" | "reopen" => Operation::Inspect,
                        _ => Operation::Start,
                    };
                    desktop.submit(app.handle().clone(), startup);
                    WebviewUrl::App("index.html".into())
                }
            };
            if !wingmate_launcher::IS_DEV {
                let home = desktop.home.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(error) = wingmate_launcher::integration::protocol::restore(&home) {
                        eprintln!("浏览器唤起注册失败：{error}");
                    }
                });
            }
            let page_load = desktop.clone();
            let popup_app = app.handle().clone();
            let label = desktop.window_label.as_str();
            let size = window_state::DEFAULT_SIZE;
            let home_url = serde_json::to_string(desktop.page.url().as_str())?;
            let window = WebviewWindowBuilder::new(app, label, initial_url)
                    .initialization_script(format!(
                        "if (window === window.top && location.href === {home_url}) window.__WINGMATE_LOCAL_HOME__ = true;"
                    ))
                    .on_download(download::handle_webview_download)
                    .on_new_window(move |url, features| popup::open(&popup_app, None, url, features))
                    .on_page_load(move |window, event| {
                        match event.event() {
                            PageLoadEvent::Started => {
                                popup::close_all(window.app_handle());
                                connection_panel::dismiss(window.app_handle());
                                remote::cancel_scan(&page_load, window.label(), None);
                            }
                            PageLoadEvent::Finished => {
                                page_load.page.loaded(window.as_ref(), event.url());
                            }
                        }
                        let mut current = page_load.connection.lock().unwrap();
                        if event.event() == PageLoadEvent::Started {
                            current.titlebar.start(&window);
                        }
                        let workspace = current.workspace().cloned();
                        let service_update = current.service_update;
                        let theme = current.titlebar_theme;
                        let navigation = current.titlebar.navigation();
                        // WebView2 can evaluate on the outgoing document when navigation starts.
                        let source = if event.event() == PageLoadEvent::Finished
                            && event.url().path() != "/_wingmate/desktop"
                        {
                            current
                                .titlebar
                                .bind(event.url(), &page_load.page, workspace.as_ref())
                                .cloned()
                        } else {
                            None
                        };
                        drop(current);
                        if let (PageLoadEvent::Finished, Some(state)) = (event.event(), &workspace)
                        {
                            let runtime_update =
                                state.state.runtime_revision != page_load.runtime_revision;
                            bridge::expose(&window, event.url(), state, service_update, runtime_update);
                        }
                        if let Some(source) = source {
                            titlebar::expose(&window, &source, theme, navigation);
                            let snapshot = remote::current_transport_snapshot(&page_load);
                            titlebar::sync_transport(window.app_handle(), snapshot.as_ref());
                        }
                        if event.event() == PageLoadEvent::Finished {
                            remote::render_header(window.app_handle());
                        }
                    })
                    .title(title)
                    .decorations(!cfg!(windows))
                    .visible(false)
                    .inner_size(size.width, size.height);
            #[cfg(target_os = "macos")]
            let window = window
                .title_bar_style(tauri::TitleBarStyle::Transparent)
                .hidden_title(true);
            let window = if wingmate_launcher::IS_DEV {
                window.data_directory(desktop.home.join("webview"))
            } else {
                window
            };
            let window = window.build()?;
            #[cfg(target_os = "linux")]
            {
                connection_panel::install_overlay(&window)?;
                titlebar::install_native(&window)?;
            }
            window_state::initialize(&window, &desktop.home, primary);
            if !cfg!(windows) {
                window.show()?;
                let _ = window.set_focus();
                #[cfg(target_os = "macos")]
                activate_app();
            }
            titlebar::watch(window.app_handle(), 0);
            titlebar::observe(&window);
            let handle = app.handle().clone();
            let popup_app = handle.clone();
            window.on_window_event(move |event| match event {
                tauri::WindowEvent::Focused(focused) => {
                    let desktop = popup_app.state::<Arc<Desktop>>();
                    if let Some(remote) = &desktop.connection.lock().unwrap().remote { remote.monitor.focus(*focused); };
                }
                tauri::WindowEvent::Destroyed => {
                    let desktop = popup_app.state::<Arc<Desktop>>();
                    remote::on_window_destroyed(&desktop);
                    popup::close_all(&popup_app);
                    connection_panel::dismiss(&popup_app);
                }
                #[cfg(not(target_os = "linux"))]
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. } => {
                    let desktop = popup_app.state::<Arc<Desktop>>();
                    let view = desktop
                        .connection
                        .lock()
                        .unwrap()
                        .remote
                        .as_ref()
                        .map(|remote| remote.view.clone());
                    if let Some(view) = view {
                        let _ = remote::fit(&view.window(), &view);
                    }
                }
                _ => {}
            });
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(2));
                // 有子 WebView 时，get_webview_window 会漏掉仍然打开的主窗口。
                let Some(window) = handle.get_window(&desktop.window_label) else {
                    break;
                };
                if !wingmate_launcher::IS_DEV
                    && wingmate_launcher::components::desktop_reopen_requested(&desktop.home)
                        .unwrap_or(false)
                {
                    let _ = window.close();
                    break;
                }
                let Some(revision) = desktop.connection.lock().unwrap().observation_revision()
                else {
                    continue;
                };
                let status = service::connection_status(&desktop.home);
                let mut current = desktop.connection.lock().unwrap();
                let disconnected =
                    match current.observe(revision, status, &desktop.service_revision) {
                        Observation::Ignore => continue,
                        Observation::KeepPage { disconnected } => disconnected,
                        Observation::Connect(state) => {
                            current.connect(&handle, &desktop, state, false);
                            false
                        }
                        Observation::ShowHome(status) => {
                            desktop.page.show(&handle, status);
                            false
                        }
                    };
                titlebar::connection_title(&window, title, disconnected);
            });
            Ok(())
        })
        .build(context)?
        .run(move |app, event| {
            let _ = &app;
            match event {
                tauri::RunEvent::ExitRequested {
                    code: None, api, ..
                } => {
                    // 允许窗口关闭，等启停和清理完成后再退出桌面进程。
                    if exit_state.connection.lock().unwrap().defer_exit() {
                        api.prevent_exit();
                    }
                }
                tauri::RunEvent::Exit => {
                    if let Some(state) = app.try_state::<download::WebviewDownloadState>() {
                        state.cleanup_pending();
                    }
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Ready => {
                    if let Some(window) = app.get_window(&exit_state.window_label).filter(|window|window.is_visible().unwrap_or(false)) {
                        let _ = window.set_focus();
                        activate_app();
                    }
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Opened { urls } => {
                    if let Some(url) = urls.into_iter().find(|url| url.scheme()=="wingmate") {
                        if app.get_webview(&exit_state.window_label).is_some() {
                            remote::oauth::open_link(app,url.to_string(),false);
                        } else {
                            // Launch Services may deliver the first URL before Ready/setup.
                            *exit_state.startup_link.lock().unwrap()=Some(url.to_string());
                        }
                    }
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { .. } => {
                    if let Some(window) = app.get_window(&exit_state.window_label).filter(|window|window.is_visible().unwrap_or(false)) {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                        activate_app();
                    }
                }
                _ => {}
            }
        });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        CardStatus, ConnectionState, HostStatus, Observation, RestartTarget, Snapshot,
        StartupStage, View, Workspace,
    };
    use std::{
        collections::{BTreeMap, BTreeSet},
        fs,
        path::{Path, PathBuf},
    };

    macro_rules! desktop_command_name {
        ($name:ident) => {
            stringify!($name)
        };
        ($head:ident :: $($tail:ident)::+) => {
            desktop_command_name!($($tail)::+)
        };
    }

    macro_rules! collect_command_names {
        ($($($segment:ident)::+),+ $(,)?) => {
            &[$(desktop_command_name!($($segment)::+)),+]
        };
    }

    const SERVICE: &str = "current-service-revision";

    fn host(business: Option<Snapshot>) -> HostStatus {
        HostStatus {
            product: "wingmate-service".into(),
            protocol: 1,
            instance: "service".into(),
            pid: 1,
            revision: SERVICE.into(),
            business,
            web_address: Some("127.0.0.1:8749".parse().unwrap()),
        }
    }

    fn target(instance: &str) -> RestartTarget {
        RestartTarget::from_status(&host(Some(snapshot(instance, "running"))))
    }

    fn snapshot(instance: &str, phase: &str) -> Snapshot {
        Snapshot {
            product: "wingmate".into(),
            protocol: 2,
            instance: instance.into(),
            runtime: "dsh-test".into(),
            runtime_revision: None,
            dsh_home: None,
            agents_home: None,
            pid: 1,
            engine_pid: Some(1),
            phase: phase.into(),
            url: None,
            error: None,
        }
    }

    fn workspace(instance: &str) -> View {
        View::Workspace(Workspace {
            state: snapshot(instance, "running"),
            origin: "http://127.0.0.1:8749".into(),
        })
    }

    #[test]
    fn transient_disconnect_and_recovery_keep_the_current_workspace() {
        let mut connection = ConnectionState {
            last: Some(target("current")),
            view: workspace("current"),
            ..ConnectionState::default()
        };
        let revision = connection.observation_revision().unwrap();

        assert!(matches!(
            connection.observe(revision, Err(anyhow::anyhow!("connection lost")), SERVICE),
            Observation::KeepPage { disconnected: true }
        ));
        for phase in ["starting", "stopping"] {
            assert!(matches!(
                connection.observe(
                    revision,
                    Ok(Some(host(Some(snapshot("current", phase))))),
                    SERVICE
                ),
                Observation::Ignore
            ));
        }
        assert!(matches!(
            connection.observe(
                revision,
                Ok(Some(host(Some(snapshot("current", "running"))))),
                SERVICE
            ),
            Observation::KeepPage {
                disconnected: false
            }
        ));
        assert_eq!(connection.workspace().unwrap().state.instance, "current");
        let mut fallback = host(Some(snapshot("current", "running")));
        fallback.web_address = Some("127.0.0.1:8747".parse().unwrap());
        assert!(matches!(
            connection.observe(revision, Ok(Some(fallback)), SERVICE),
            Observation::Connect(_)
        ));
        assert!(matches!(
            connection.observe(revision, Ok(Some(host(Some(snapshot("replacement", "running"))))), SERVICE),
            Observation::Connect(state) if state.business.as_ref().is_some_and(|business| business.instance == "replacement")
        ));
    }

    #[test]
    fn an_idle_old_service_is_detected_and_a_replaced_service_requires_a_new_decision() {
        let mut connection = ConnectionState::default();
        let revision = connection.observation_revision().unwrap();
        let mut service = host(None);
        service.revision = "old-revision".into();
        connection.last = Some(RestartTarget::from_status(&service));
        service.instance = "replacement-service".into();
        assert!(matches!(
            connection.observe(revision, Ok(Some(service)), SERVICE),
            Observation::Connect(host) if host.instance == "replacement-service" && host.business.is_none()
        ));
    }

    #[test]
    fn only_confirmed_stop_forgets_the_last_instance() {
        let mut connection = ConnectionState {
            last: Some(target("current")),
            view: View::UpdateAvailable(Some(target("current"))),
            ..ConnectionState::default()
        };
        let revision = connection.observation_revision().unwrap();

        assert!(matches!(
            connection.observe(revision, Err(anyhow::anyhow!("connection lost")), SERVICE),
            Observation::Ignore
        ));
        assert!(
            matches!(connection.view, View::UpdateAvailable(Some(ref update)) if update == &target("current"))
        );
        assert!(matches!(
            connection.observe(revision, Ok(Some(host(Some(snapshot("current", "failed"))))), SERVICE),
            Observation::ShowHome(status) if status == CardStatus::failure(StartupStage::Connecting, "后台未运行".into())
        ));
        assert!(matches!(connection.view, View::Home));
        assert_eq!(connection.last, Some(target("current")));

        connection.view = View::UpdateAvailable(Some(target("current")));
        assert!(matches!(
            connection.observe(revision, Ok(None), SERVICE),
            Observation::ShowHome(status) if status == CardStatus::stopped()
        ));
        assert!(matches!(connection.view, View::Home));
        assert_eq!(connection.last, None);
        assert!(matches!(
            connection.observe(revision, Ok(None), SERVICE),
            Observation::Ignore
        ));
    }

    #[test]
    fn operation_invalidates_an_in_flight_observation() {
        let mut connection = ConnectionState::default();
        let revision = connection.observation_revision().unwrap();

        assert!(connection.begin_operation());
        assert!(!connection.begin_operation());
        assert_eq!(connection.observation_revision(), None);
        assert!(matches!(
            connection.observe(revision, Ok(None), SERVICE),
            Observation::Ignore
        ));

        connection.busy = false;
        connection.last = Some(target("replacement"));
        connection.view = workspace("replacement");
        assert!(matches!(
            connection.observe(revision, Ok(None), SERVICE),
            Observation::Ignore
        ));
        assert_eq!(
            connection.workspace().unwrap().state.instance,
            "replacement"
        );
    }

    #[test]
    fn closing_window_defers_exit_during_backend_operation() {
        let mut connection = ConnectionState::default();
        assert!(!connection.defer_exit());
        assert!(connection.begin_operation());
        assert!(connection.defer_exit());
        assert!(connection.exit_pending);
        assert!(connection.operation_finished());
    }

    #[test]
    fn closing_window_waits_for_cleanup_after_workspace_is_available() {
        let mut connection = ConnectionState::default();
        assert!(connection.begin_operation());
        connection.busy = false;
        assert!(connection.observation_revision().is_some());
        assert!(connection.defer_exit());
        assert!(!connection.begin_operation());
        assert!(connection.operation_finished());
    }

    fn parse_quoted(mut text: &str) -> Vec<String> {
        let mut items = Vec::new();
        while let Some(start) = text.find('"') {
            let rest = &text[start + 1..];
            let end = rest.find('"').expect("unterminated double-quoted string");
            items.push(rest[..end].to_owned());
            text = &rest[end + 1..];
        }
        items
    }

    fn load_permissions(manifest_dir: &Path) -> BTreeMap<String, BTreeSet<String>> {
        let mut entries: Vec<PathBuf> = fs::read_dir(manifest_dir.join("permissions"))
            .expect("read src-tauri/permissions")
            .map(|entry| entry.expect("dir entry").path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "toml"))
            .collect();
        entries.sort();
        assert!(!entries.is_empty(), "no permission files found");

        let mut permissions = BTreeMap::new();
        for path in entries {
            let content = fs::read_to_string(&path).expect("read permission toml");
            for block in content.split("[[permission]]").skip(1) {
                let mut identifier = None;
                let mut allow_text = String::new();
                let mut collecting = false;
                for raw in block.lines() {
                    let line = raw.split('#').next().unwrap_or("").trim();
                    if line.is_empty() {
                        continue;
                    }
                    if let Some(rest) = line.strip_prefix("identifier") {
                        if let Some((_, value)) = rest.split_once('=') {
                            identifier = parse_quoted(value).into_iter().next();
                        }
                    } else if let Some(rest) = line.strip_prefix("commands.allow") {
                        if let Some((_, value)) = rest.split_once('=') {
                            let bracket = value.find('[').expect("commands.allow must contain '['");
                            let slice = &value[bracket + 1..];
                            if let Some(end) = slice.find(']') {
                                allow_text.push_str(&slice[..end]);
                            } else {
                                allow_text.push_str(slice);
                                collecting = true;
                            }
                        }
                    } else if collecting {
                        if let Some(end) = line.find(']') {
                            allow_text.push_str(&line[..end]);
                            collecting = false;
                        } else {
                            allow_text.push_str(line);
                        }
                    }
                }
                assert!(!collecting, "unterminated commands.allow in {path:?}");
                let id = identifier.unwrap_or_else(|| panic!("missing identifier in {path:?}"));
                let commands: BTreeSet<String> = parse_quoted(&allow_text).into_iter().collect();
                assert!(
                    !commands.is_empty(),
                    "permission {id} in {path:?} has empty commands.allow"
                );
                assert!(
                    permissions.insert(id.clone(), commands).is_none(),
                    "duplicate permission identifier: {id}"
                );
            }
        }
        permissions
    }

    fn extract_rust_permissions(path: &Path) -> BTreeSet<String> {
        let source = fs::read_to_string(path).expect("read rust source");
        let mut permissions = BTreeSet::new();
        let needle = ".permission(\"";
        let mut rest = source.as_str();
        while let Some(index) = rest.find(needle) {
            let after = &rest[index + needle.len()..];
            let end = after.find('"').expect("unterminated .permission string");
            permissions.insert(after[..end].to_owned());
            rest = &after[end + 1..];
        }
        assert!(
            !permissions.is_empty(),
            "no dynamic .permission(...) calls found in {path:?}"
        );
        permissions
    }

    fn load_capabilities(manifest_dir: &Path) -> BTreeMap<String, BTreeSet<String>> {
        let conf: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(manifest_dir.join("tauri.conf.json"))
                .expect("read tauri.conf.json"),
        )
        .expect("parse tauri.conf.json");
        let mut capabilities = BTreeMap::new();
        for cap in conf["app"]["security"]["capabilities"]
            .as_array()
            .expect("capabilities array")
        {
            let id = cap["identifier"]
                .as_str()
                .expect("capability identifier")
                .to_owned();
            let perms = cap["permissions"]
                .as_array()
                .expect("capability permissions")
                .iter()
                .map(|value| value.as_str().expect("permission string").to_owned())
                .collect();
            capabilities.insert(id, perms);
        }
        capabilities.insert(
            "wingmate-workspace".into(),
            extract_rust_permissions(&manifest_dir.join("src/desktop/bridge.rs")),
        );
        capabilities.insert(
            "remote-workbench".into(),
            extract_rust_permissions(&manifest_dir.join("src/desktop/remote.rs")),
        );
        capabilities
    }

    fn extract_invoked_commands(path: &Path, tauri_internals_only: bool) -> BTreeSet<String> {
        let source = fs::read_to_string(path).expect("read caller source");
        let mut commands = BTreeSet::new();
        let bytes = source.as_bytes();
        let mut offset = 0;
        let marker = if tauri_internals_only {
            "__TAURI_INTERNALS__"
        } else {
            "invoke("
        };
        while let Some(rel) = source[offset..].find(marker) {
            let start = offset + rel;
            let after = if tauri_internals_only {
                let mut rest = source[start + marker.len()..].trim_start();
                let Some(next) = rest.strip_prefix(".invoke(") else {
                    offset = start + marker.len();
                    continue;
                };
                rest = next;
                rest
            } else {
                let prev_is_ident = start > 0
                    && matches!(
                        bytes[start - 1],
                        b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'$'
                    );
                if prev_is_ident {
                    offset = start + marker.len();
                    continue;
                }
                &source[start + marker.len()..]
            };
            let trimmed = after.trim_start();
            if let Some(quote @ ('\'' | '"')) = trimmed.chars().next() {
                let body = &trimmed[1..];
                if let Some(end) = body.find(quote) {
                    commands.insert(body[..end].to_owned());
                }
            }
            offset = start + marker.len();
        }
        assert!(
            !commands.is_empty(),
            "no invoke(...) command literals found in {path:?}"
        );
        commands
    }

    #[test]
    fn registered_commands_and_acl_permissions_stay_in_sync() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let registered: BTreeSet<String> = desktop_commands!(collect_command_names)
            .iter()
            .map(|name| (*name).to_owned())
            .collect();
        let permissions = load_permissions(manifest_dir);
        let capabilities = load_capabilities(manifest_dir);

        let mut referenced_permissions = BTreeSet::new();
        for (capability, perms) in &capabilities {
            for perm in perms {
                assert!(
                    permissions.contains_key(perm),
                    "capability {capability} references unknown permission {perm}"
                );
                referenced_permissions.insert(perm.clone());
            }
        }
        let unused_permissions: Vec<_> = permissions
            .keys()
            .filter(|perm| !referenced_permissions.contains(*perm))
            .collect();
        assert!(
            unused_permissions.is_empty(),
            "unused permissions not bound to any capability: {unused_permissions:?}"
        );

        let allowed: BTreeSet<String> = permissions
            .values()
            .flat_map(|commands| commands.iter().cloned())
            .collect();
        let missing_from_acl: Vec<_> = registered.difference(&allowed).collect();
        assert!(
            missing_from_acl.is_empty(),
            "registered Tauri commands missing from src-tauri/permissions/*.toml: {missing_from_acl:?}"
        );
        let unknown_in_acl: Vec<_> = allowed.difference(&registered).collect();
        assert!(
            unknown_in_acl.is_empty(),
            "ACL commands not registered in desktop_commands!: {unknown_in_acl:?}"
        );
    }

    #[test]
    fn frontend_invocations_are_allowed_by_their_webview_capabilities() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir.parent().expect("repo root");
        let permissions = load_permissions(manifest_dir);
        let capabilities = load_capabilities(manifest_dir);

        let allowed_for = |capability: &str| -> BTreeSet<String> {
            capabilities
                .get(capability)
                .unwrap_or_else(|| panic!("missing capability {capability}"))
                .iter()
                .flat_map(|perm| permissions[perm].iter().cloned())
                .collect()
        };

        let checks: &[(&str, PathBuf, bool)] = &[
            (
                "wingmate-home",
                repo_root.join("apps/launcher/home.js"),
                true,
            ),
            (
                "wingmate-home",
                manifest_dir.join("src/desktop/titlebar.js"),
                true,
            ),
            (
                "wingmate-home",
                manifest_dir.join("src/desktop/remote_header.js"),
                true,
            ),
            (
                "wingmate-connections",
                repo_root.join("apps/desktop/connections.js"),
                false,
            ),
            (
                "wingmate-connections",
                repo_root.join("apps/desktop/transports.js"),
                false,
            ),
            (
                "wingmate-workspace",
                manifest_dir.join("src/desktop/bridge.rs"),
                false,
            ),
            (
                "wingmate-workspace",
                manifest_dir.join("src/desktop/titlebar.js"),
                true,
            ),
            (
                "wingmate-workspace",
                manifest_dir.join("src/desktop/remote_header.js"),
                true,
            ),
            (
                "remote-workbench",
                manifest_dir.join("src/desktop/remote.rs"),
                true,
            ),
        ];

        for (capability, path, tauri_internals_only) in checks {
            let allowed = allowed_for(capability);
            let invoked = extract_invoked_commands(path, *tauri_internals_only);
            let missing: Vec<_> = invoked.difference(&allowed).collect();
            assert!(
                missing.is_empty(),
                "commands invoked by {} are not allowed by capability {capability}: {missing:?}",
                path.display()
            );
        }
    }

    #[test]
    fn direct_workspace_only_applies_to_running_up_to_date_backend() {
        let state = ConnectionState::default();
        let mut running = snapshot("active", "running");
        running.runtime_revision = Some("rt-1".into());
        let ok_host = host(Some(running.clone()));

        assert_eq!(
            state
                .direct_workspace_target(&ok_host, SERVICE, Some("rt-1"))
                .map(|item| item.instance),
            Some("active".into())
        );

        // 服务、运行包或桌面有待更新组件时必须走首页更新提示。
        assert!(state
            .direct_workspace_target(&ok_host, "newer-service", Some("rt-1"))
            .is_none());
        assert!(state
            .direct_workspace_target(&ok_host, SERVICE, Some("rt-2"))
            .is_none());
        let desktop_update = ConnectionState {
            desktop_update: true,
            ..ConnectionState::default()
        };
        assert!(desktop_update
            .direct_workspace_target(&ok_host, SERVICE, Some("rt-1"))
            .is_none());

        // 后台未运行或尚在启动中时不能直连工作台。
        assert!(state
            .direct_workspace_target(&host(None), SERVICE, Some("rt-1"))
            .is_none());
        let mut starting = running;
        starting.phase = "starting".into();
        assert!(state
            .direct_workspace_target(&host(Some(starting)), SERVICE, Some("rt-1"))
            .is_none());
    }
}
