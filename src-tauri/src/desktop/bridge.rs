use super::Desktop;
use std::{path::PathBuf, sync::Arc};
use tauri::{ipc::CapabilityBuilder, AppHandle, Manager, Url, Webview, WebviewWindow};
use tokio::sync::{Mutex, MutexGuard};
use wingmate_launcher::{
    errors::ErrorInfo,
    integration::{dsh_command as cli, login_startup as startup},
};

const DEFAULT_PICKER_TITLE: &str = "选择工作区目录";

fn try_acquire_picker() -> Option<MutexGuard<'static, ()>> {
    static PICKER: Mutex<()> = Mutex::const_new(());
    PICKER.try_lock().ok()
}

#[tauri::command]
pub(super) async fn pick_workspace_directory(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    instance: String,
    title: Option<String>,
) -> Result<Option<String>, ErrorInfo> {
    let url = desktop.main_url(&webview)?;
    desktop
        .connection
        .lock()
        .unwrap()
        .connected_workspace(&url, &instance)?;
    let Some(_guard) = try_acquire_picker() else {
        return Ok(None);
    };
    let title = title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_PICKER_TITLE)
        .to_owned();
    let picked = pick_folder_dialog(&webview.window(), title).await?;
    let current_url = match desktop.main_url(&webview) {
        Ok(url) => url,
        Err(_) => return Ok(None),
    };
    if desktop
        .connection
        .lock()
        .unwrap()
        .connected_workspace(&current_url, &instance)
        .is_err()
    {
        return Ok(None);
    }
    picked
        .map(|path| {
            path.into_os_string()
                .into_string()
                .map_err(|_| ErrorInfo::new("invalid_path", "所选目录路径包含无法识别的字符"))
        })
        .transpose()
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
async fn pick_folder_dialog(
    parent: &tauri::Window,
    title: String,
) -> Result<Option<PathBuf>, String> {
    Ok(rfd::AsyncFileDialog::new()
        .set_parent(parent)
        .set_title(title)
        .pick_folder()
        .await
        .map(|handle| handle.path().to_path_buf()))
}

#[cfg(target_os = "macos")]
async fn pick_folder_dialog(
    parent: &tauri::Window,
    title: String,
) -> Result<Option<PathBuf>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let window = parent.clone();
    parent
        .run_on_main_thread(move || {
            if window.ns_window().is_err() {
                let _ = tx.send(Err("无法访问当前桌面窗口".into()));
                return;
            }
            let dialog = rfd::AsyncFileDialog::new()
                .set_parent(&window)
                .set_title(title)
                .set_can_create_directories(true)
                .pick_folder();
            tauri::async_runtime::spawn(async move {
                let _ = tx.send(Ok(dialog.await.map(|handle| handle.path().to_path_buf())));
            });
        })
        .map_err(|error| format!("无法打开系统目录选择器：{error}"))?;
    rx.await.map_err(|_| "目录选择已中断".to_owned())?
}

#[cfg(target_os = "linux")]
async fn pick_folder_dialog(
    parent: &tauri::Window,
    title: String,
) -> Result<Option<PathBuf>, String> {
    use gtk::prelude::*;
    use gtk::{FileChooserAction, FileChooserNative, ResponseType};
    use std::{cell::RefCell, rc::Rc};

    let (tx, rx) = tokio::sync::oneshot::channel();
    let window = parent.clone();
    parent
        .run_on_main_thread(move || {
            let Ok(parent) = window.gtk_window() else {
                let _ = tx.send(Err("无法访问当前桌面窗口".into()));
                return;
            };
            let dialog = FileChooserNative::builder()
                .transient_for(&parent)
                .modal(true)
                .action(FileChooserAction::SelectFolder)
                .title(&title)
                .build();
            let state = Rc::new(RefCell::new(Some((tx, dialog.clone()))));
            let on_parent_destroy = state.clone();
            let destroy_handler = Rc::new(RefCell::new(None));
            let destroy_handler_for_response = destroy_handler.clone();
            let parent_for_response = parent.clone();
            let parent_destroy_id = parent.connect_destroy(move |_| {
                if let Some((tx, dialog)) = on_parent_destroy.borrow_mut().take() {
                    dialog.destroy();
                    let _ = tx.send(Ok(None));
                }
            });
            *destroy_handler.borrow_mut() = Some(parent_destroy_id);
            dialog.connect_response(move |dialog, response| {
                if let Some(handler_id) = destroy_handler_for_response.borrow_mut().take() {
                    parent_for_response.disconnect(handler_id);
                }
                if let Some((tx, held)) = state.borrow_mut().take() {
                    let picked = (response == ResponseType::Accept)
                        .then(|| dialog.filename())
                        .flatten();
                    held.destroy();
                    let _ = tx.send(Ok(picked));
                }
            });
            dialog.show();
        })
        .map_err(|error| format!("无法打开系统目录选择器：{error}"))?;
    rx.await.map_err(|_| "目录选择已中断".to_owned())?
}

#[tauri::command]
pub(super) fn open_dsh_home(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    instance: String,
) -> Result<(), ErrorInfo> {
    let url = desktop.main_url(&webview)?;
    let path = desktop
        .connection
        .lock()
        .unwrap()
        .connected_workspace(&url, &instance)?
        .dsh_home
        .clone()
        .filter(|path| path.is_absolute() && path.is_dir())
        .ok_or_else(|| ErrorInfo::new("not_found", "DSH 数据目录不存在或不可用"))?;
    open::that(path).map_err(|error| {
        ErrorInfo::new("desktop_error", &format!("无法打开 DSH 数据目录：{error}"))
    })
}

#[tauri::command]
pub(super) async fn browser_protocol(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    instance: String,
    enabled: Option<bool>,
) -> Result<serde_json::Value, ErrorInfo> {
    let url = desktop.main_url(&webview)?;
    desktop
        .connection
        .lock()
        .unwrap()
        .connected_workspace(&url, &instance)?;
    let home = desktop.home.clone();
    tauri::async_runtime::spawn_blocking(move || {
        wingmate_launcher::integration::protocol::configure(&home, enabled)
    })
    .await
    .map_err(|_| ErrorInfo::new("desktop_error", "浏览器唤起设置失败"))?
    .map_err(|error| ErrorInfo::from_error(&error, "desktop_error"))
}

#[tauri::command]
pub(super) fn login_startup(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    instance: String,
    enabled: Option<bool>,
) -> Result<startup::Status, ErrorInfo> {
    let url = desktop.main_url(&webview)?;
    desktop
        .connection
        .lock()
        .unwrap()
        .connected_workspace(&url, &instance)?;
    startup::configure(enabled).map_err(|error| ErrorInfo::from_error(&error, "desktop_error"))
}

#[tauri::command]
pub(super) async fn dsh_command(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    instance: String,
    enabled: Option<bool>,
) -> Result<cli::Status, ErrorInfo> {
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
        .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))?
        .map_err(|error| ErrorInfo::from_error(&error, "desktop_error"))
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
                pickWorkspaceDirectory: title => invoke('pick_workspace_directory', {{ instance, title }}),
                browserProtocol: canRegisterStartup ? enabled => invoke('browser_protocol', {{ instance, enabled }}) : undefined,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejected_requests_do_not_release_the_active_picker() {
        let active = try_acquire_picker().unwrap();
        assert!(try_acquire_picker().is_none());
        assert!(try_acquire_picker().is_none());
        drop(active);
        assert!(try_acquire_picker().is_some());
    }
}
