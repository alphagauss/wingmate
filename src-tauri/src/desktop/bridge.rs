use super::Desktop;
use std::sync::Arc;
use tauri::{ipc::CapabilityBuilder, AppHandle, Manager, Url, Webview, WebviewWindow};
use wingmate_launcher::integration::{dsh_command as cli, login_startup as startup};

#[tauri::command]
pub(super) fn open_dsh_home(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    instance: String,
) -> Result<(), String> {
    let url = desktop.main_url(&webview)?;
    let path = desktop
        .connection
        .lock()
        .unwrap()
        .connected_workspace(&url, &instance)?
        .dsh_home
        .clone()
        .filter(|path| path.is_absolute() && path.is_dir())
        .ok_or("DSH 数据目录不存在或不可用")?;
    open::that(path).map_err(|error| format!("无法打开 DSH 数据目录：{error}"))
}

#[tauri::command]
pub(super) fn login_startup(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    instance: String,
    enabled: Option<bool>,
) -> Result<startup::Status, String> {
    let url = desktop.main_url(&webview)?;
    desktop
        .connection
        .lock()
        .unwrap()
        .connected_workspace(&url, &instance)?;
    startup::configure(enabled).map_err(|error| format!("无法访问登录启动项：{error:#}"))
}

#[tauri::command]
pub(super) async fn dsh_command(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    instance: String,
    enabled: Option<bool>,
) -> Result<cli::Status, String> {
    let url = desktop.main_url(&webview)?;
    let state = desktop
        .connection
        .lock()
        .unwrap()
        .connected_workspace(&url, &instance)?
        .clone();
    let home = desktop.home.clone();
    tauri::async_runtime::spawn_blocking(move || cli::configure(&home, Some(state), enabled))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("无法配置终端命令：{error:#}"))
}

pub(super) fn authorize(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    app.add_capability(
        CapabilityBuilder::new("wingmate-workspace")
            .webview(&app.state::<Arc<Desktop>>().window_label)
            .local(false)
            .remote(format!("{origin}/*"))
            .permission("allow-manage-backend")
            .permission("allow-backend-settings")
            .permission("allow-window-chrome")
            .permission("allow-open-connections")
            .permission("allow-workspace-connections")
            .permission("allow-local-share"),
    )
}

pub(super) fn expose(
    window: &WebviewWindow,
    url: &Url,
    workspace: &super::Workspace,
    service_update: bool,
    runtime_update: bool,
) {
    let origin = &workspace.origin;
    if &url.origin().ascii_serialization() != origin || url.path() == "/_wingmate/desktop" {
        return;
    }
    let state = &workspace.state;
    let dsh_origin = state
        .url
        .as_deref()
        .and_then(|url| Url::parse(url).ok())
        .map(|url| url.origin().ascii_serialization());
    let version = state.runtime.strip_prefix("dsh-").unwrap_or(&state.runtime);
    let data = serde_json::json!([
        origin,
        state.instance,
        version,
        state.dsh_home,
        runtime_update,
        service_update,
        startup::SUPPORTED,
        cli::SUPPORTED,
        dsh_origin,
        cfg!(windows),
    ]);
    // Recheck in the document: navigation can change between PageLoad and eval.
    let _ = window.eval(&format!(
        r#"(([origin, instance, dshVersion, dshHome, runtimeUpdate, serviceUpdate, canRegisterStartup, canRegisterDsh, dshOrigin, supportsWsl]) => {{
            if (window !== window.top || location.origin !== origin || window.__WINGMATE_BACKEND__) return;
            const invoke = window.__TAURI_INTERNALS__.invoke;
            Object.defineProperty(window, '__WINGMATE_BACKEND__', {{ value: Object.freeze({{
                dshVersion,
                runtimeUpdate,
                serviceUpdate,
                dshHome,
                dshOrigin,
                openDshHome: dshHome ? () => invoke('open_dsh_home', {{ instance }}) : undefined,
                loginStartup: canRegisterStartup ? enabled => invoke('login_startup', {{ instance, enabled }}) : undefined,
                dshCommand: canRegisterDsh ? enabled => invoke('dsh_command', {{ instance, enabled }}) : undefined,
                share: command => invoke('local_share', {{ command, instance }}),
                connectionHistory: () => invoke('connection_history', {{ instance }}),
                probeHostRoutes: hostId => invoke('probe_host_routes', {{ hostId, instance }}),
                forgetHost: key => invoke('forget_host', {{ key, instance }}),
                connectRemote: (link, password, requested, expectedHostId, mode) => invoke('connect_remote', {{ link, password, requested, expectedHostId, mode, instance }}),
                transportProfiles: () => invoke('transport_profiles', {{ instance }}),
                saveSshProfile: (id, label, target) => invoke('save_ssh_profile', {{ id, label, target, instance }}),
                deleteSshProfile: id => invoke('delete_ssh_profile', {{ id, instance }}),
                connectSsh: request => invoke('connect_ssh', {{ request, instance }}),
                checkSshUpdate: request => invoke('check_ssh_update', {{ request, instance }}),
                updateSsh: request => invoke('update_ssh', {{ request, instance }}),
                listWsl: supportsWsl ? () => invoke('list_wsl', {{ instance }}) : undefined,
                connectWsl: supportsWsl ? args => invoke('connect_wsl', {{ ...args, instance }}) : undefined,
                checkWslUpdate: supportsWsl ? args => invoke('check_wsl_update', {{ ...args, instance }}) : undefined,
                updateWsl: supportsWsl ? args => invoke('update_wsl', {{ ...args, instance }}) : undefined,
                transportStatus: () => invoke('transport_status', {{ instance }}),
                enterReadyTransport: jobId => invoke('enter_ready_transport', {{ jobId, instance }}),
                cancelTransport: arg => invoke('cancel_transport_connection', typeof arg === 'object' && arg !== null ? {{ ...arg, instance }} : {{ id: arg, instance }}),
                scanLan: scan => invoke('scan_lan', {{ scan, instance }}),
                cancelLanScan: scan => invoke('cancel_lan_scan', {{ scan, instance }}),
                manage: action => invoke('manage_backend', {{ action, instance }}),
                restartDsh: () => invoke('manage_backend', {{ action: 'restart_dsh', instance }}),
                update: runtimeUpdate || serviceUpdate ? () => invoke('manage_backend', {{ action: 'update', instance }}) : undefined,
            }}) }});
            window.dispatchEvent(new Event('wingmate:backend-bridge'));
        }})({data})"#
    ));
}
