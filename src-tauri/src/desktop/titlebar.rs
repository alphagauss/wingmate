use super::{connection_panel, desktop_webview, remote, Desktop, StartupPage, Workspace};
use std::{cell::Cell, sync::Arc, time::Duration};
use tauri::{Manager, Url, Webview, WebviewWindow, Window, WindowEvent};

const WEB_TITLEBAR: bool = cfg!(any(windows, target_os = "macos"));

#[cfg(target_os = "linux")]
fn close_only_layout(layout: &str) -> Option<String> {
    let mut buttons = layout.split([',', ':']);
    if buttons
        .clone()
        .any(|button| matches!(button, "minimize" | "maximize"))
        || !buttons.any(|button| button == "close")
    {
        return None;
    }
    let mut expanded = String::new();
    for button in layout.split_inclusive([',', ':']) {
        if button.trim_end_matches([',', ':']) == "close" {
            expanded.push_str("minimize,maximize,");
        }
        expanded.push_str(button);
    }
    Some(expanded)
}

#[cfg(target_os = "linux")]
pub(super) fn install_native(window: &WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::*;

    let native = window.gtk_window()?;
    let header = gtk::HeaderBar::new();
    header.set_show_close_button(true);
    if let Some(settings) = native.settings() {
        settings
            .bind_property("gtk-decoration-layout", &header, "decoration-layout")
            .transform_to(|_, layout: Option<&str>| Some(layout.and_then(close_only_layout)))
            .sync_create()
            .build();
    }
    header.set_title(native.title().as_deref());
    let connections = gtk::Button::with_label("远程连接");
    let content = window.default_vbox()?;
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    connections.connect_clicked(move |button| {
        let anchor = button
            .translate_coordinates(
                &content,
                button.allocated_width(),
                button.allocated_height(),
            )
            .map(|(x, y)| connection_panel::Anchor {
                right: f64::from(content.allocated_width() - x),
                top: f64::from(y),
            });
        if let Some(webview) = app.get_webview(&label) {
            tauri::async_runtime::spawn_blocking(move || {
                let desktop = webview.app_handle().state::<Arc<Desktop>>();
                if let Err(error) = connection_panel::toggle(&webview, &desktop, anchor) {
                    eprintln!("无法切换远程连接：{error}");
                }
            });
        }
    });
    header.pack_end(&connections);
    native.set_titlebar(Some(&header));
    header.show_all();
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn close_only_titlebar_keeps_the_system_button_side() {
    assert_eq!(
        close_only_layout("menu:close").as_deref(),
        Some("menu:minimize,maximize,close")
    );
    assert_eq!(
        close_only_layout("close:menu").as_deref(),
        Some("minimize,maximize,close:menu")
    );
    assert_eq!(close_only_layout("close,minimize:maximize"), None);
    assert_eq!(close_only_layout(":maximize,close"), None);
    assert_eq!(close_only_layout("menu:"), None);
}

#[derive(Clone)]
pub(super) struct Source {
    address: String,
    instance: Option<String>,
}

impl Source {
    fn new(url: &Url, page: &StartupPage, workspace: Option<&Workspace>) -> Option<Self> {
        if page.is_home(url) {
            return Some(Self {
                address: url.as_str().to_owned(),
                instance: None,
            });
        }
        let workspace = workspace?;
        let source = Self {
            address: workspace.origin.clone(),
            instance: Some(workspace.state.instance.clone()),
        };
        source.matches(url).then_some(source)
    }

    fn matches(&self, url: &Url) -> bool {
        if self.instance.is_none() {
            url.as_str() == self.address
        } else {
            url.origin().ascii_serialization() == self.address
        }
    }
}

pub(super) fn expose(window: &WebviewWindow, source: &Source, theme: Theme, navigation: u32) {
    let args = serde_json::json!([
        source.address,
        source.instance,
        theme,
        wingmate_launcher::IS_DEV,
        navigation,
        cfg!(target_os = "macos")
    ]);
    let script = include_str!("titlebar.js");
    let _ = window.eval(&format!(
        "{{ const initTitlebar = {script}\ninitTitlebar({args}); }}"
    ));
}

#[derive(Default)]
pub(super) struct Frame {
    navigation: u32,
    ready: bool,
    source: Option<Source>,
}

impl Frame {
    pub(super) fn navigation(&self) -> u32 {
        self.navigation
    }

    pub(super) fn start(&mut self, window: &WebviewWindow) {
        self.navigation += 1;
        self.ready = false;
        self.source = None;
        watch(window.app_handle(), self.navigation);
    }

    pub(super) fn bind(
        &mut self,
        url: &Url,
        page: &StartupPage,
        workspace: Option<&Workspace>,
    ) -> Option<&Source> {
        if !WEB_TITLEBAR {
            return None;
        }
        if self.source.is_none() {
            self.source = Source::new(url, page, workspace);
        }
        self.source.as_ref().filter(|source| source.matches(url))
    }

    fn allows(&self, url: &Url, instance: Option<&str>, navigation: u32) -> bool {
        self.navigation == navigation
            && self
                .source
                .as_ref()
                .is_some_and(|source| source.instance.as_deref() == instance && source.matches(url))
    }
}

pub(super) fn watch(app: &tauri::AppHandle, navigation: u32) {
    if !WEB_TITLEBAR {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let desktop = handle.state::<Arc<Desktop>>();
            let current = desktop.connection.lock().unwrap();
            let needs_fallback =
                current.titlebar.navigation == navigation && !current.titlebar.ready;
            drop(current);
            if needs_fallback {
                if let Some(webview) = handle.get_webview(&desktop.window_label) {
                    let window = webview.window();
                    #[cfg(windows)]
                    let _ = window.set_decorations(true);
                    #[cfg(target_os = "macos")]
                    let _ = window.set_title_bar_style(tauri::TitleBarStyle::Transparent);
                    let _ = show_if_hidden(&window);
                }
            }
        });
    });
}

fn show_if_hidden(window: &Window) -> tauri::Result<()> {
    if !window.is_visible()? {
        window.show()?;
    }
    Ok(())
}

pub(super) fn observe(window: &WebviewWindow) {
    if !cfg!(windows) {
        return;
    }
    let main = window.clone();
    let last = Cell::new(None);
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Resized(_)) {
            if let Ok(maximized) = main.is_maximized() {
                if last.replace(Some(maximized)) != Some(maximized) {
                    let _ = main.eval(format!(
                        "window.__WINGMATE_TITLEBAR__?.setMaximized({maximized})"
                    ));
                }
            }
        }
    });
}

pub(super) fn sync_transport(
    app: &tauri::AppHandle,
    snapshot: Option<&super::remote::TransportSnapshot>,
) {
    if !WEB_TITLEBAR {
        return;
    }
    let payload = snapshot.filter(|state| state.installing).map(|state| {
        let percent = state
            .total
            .filter(|&total| total > 0)
            .map(|total| (state.completed.saturating_mul(100) / total).min(100));
        serde_json::json!({
            "id": state.id,
            "kind": state.kind,
            "target": state.target,
            "operation": state.operation,
            "version": state.version,
            "stage": state.stage,
            "percent": percent,
            "cancelling": state.cancelling,
            "error": state.error,
        })
    });
    let value = serde_json::json!(payload);
    if let Some(webview) = desktop_webview(app) {
        let _ = webview.eval(format!(
            "window.__WINGMATE_TITLEBAR__?.setTransport({value})"
        ));
    }
}

pub(super) fn connection_title(window: &Window, title: &str, disconnected: bool) {
    let title = if disconnected {
        format!("{title} · 后台连接暂时中断")
    } else {
        title.to_owned()
    };
    let main = window.clone();
    let _ = window.run_on_main_thread(move || {
        if main.title().ok().as_deref() != Some(title.as_str()) {
            let _ = main.set_title(&title);
            if WEB_TITLEBAR {
                if let Some(webview) = desktop_webview(main.app_handle()) {
                    let _ = webview.eval(format!(
                        "window.__WINGMATE_TITLEBAR__?.setDisconnected({disconnected})"
                    ));
                }
            }
        }
    });
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Action {
    Ready,
    Fallback,
    Drag,
    Minimize,
    ToggleMaximize,
    Close,
    Theme(Theme),
    ApplyTheme(Theme),
}

#[derive(Clone, Copy, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

use wingmate_launcher::errors::ErrorInfo;

#[tauri::command]
pub(super) fn window_chrome(
    webview: Webview,
    desktop: tauri::State<'_, Arc<Desktop>>,
    action: Action,
    instance: Option<String>,
    navigation: u32,
) -> Result<bool, ErrorInfo> {
    let url = webview
        .url()
        .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))?;
    if !WEB_TITLEBAR
        || webview.label() != desktop.window_label
        || !desktop.connection.lock().unwrap().titlebar.allows(
            &url,
            instance.as_deref(),
            navigation,
        )
    {
        return Err(ErrorInfo::new(
            "forbidden",
            "此页面不能操作 Wingmate 主窗口",
        ));
    }
    let window = webview.window();
    let result: tauri::Result<()> = match action {
        Action::Ready => {
            let ready = || -> tauri::Result<bool> {
                #[cfg(windows)]
                if window.is_decorated()? {
                    window.set_decorations(false)?;
                }
                #[cfg(target_os = "macos")]
                window.set_title_bar_style(tauri::TitleBarStyle::Overlay)?;
                let maximized = window.is_maximized()?;
                show_if_hidden(&window)?;
                let mut current = desktop.connection.lock().unwrap();
                if current.titlebar.navigation == navigation {
                    current.titlebar.ready = true;
                }
                Ok(maximized)
            };
            return ready().map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()));
        }
        Action::Fallback => {
            desktop.connection.lock().unwrap().titlebar.ready = false;
            watch(webview.app_handle(), navigation);
            return Ok(false);
        }
        Action::Theme(theme) => {
            if instance.is_none() {
                return Err("仅工作台可以同步主题".into());
            }
            desktop.connection.lock().unwrap().titlebar_theme = theme;
            connection_panel::sync_theme(webview.app_handle(), theme);
            remote::render_header(webview.app_handle());
            return Ok(false);
        }
        Action::ApplyTheme(theme) => {
            let remote_view = {
                let mut current = desktop.connection.lock().unwrap();
                current.titlebar_theme = theme;
                current.remote.as_ref().map(|remote| remote.view.clone())
            };
            connection_panel::sync_theme(webview.app_handle(), theme);
            remote::render_header(webview.app_handle());
            if let Some(view) = remote_view {
                let value = serde_json::json!(theme);
                let _ = view.eval(format!(
                    "window.dispatchEvent(new CustomEvent('wingmate:set-theme', {{ detail: {value} }}))"
                ));
            }
            return Ok(false);
        }
        Action::Drag if !cfg!(target_os = "macos") => return Err("此平台使用原生拖动区域".into()),
        Action::Drag => {
            return window
                .start_dragging()
                .map(|()| false)
                .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()));
        }
        Action::Minimize => window.minimize(),
        Action::ToggleMaximize if window.is_maximized().unwrap_or(false) => window.unmaximize(),
        Action::ToggleMaximize => window.maximize(),
        Action::Close => {
            return window
                .close()
                .map(|()| false)
                .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))
        }
    };
    result
        .and_then(|()| window.is_maximized())
        .map_err(|error| ErrorInfo::new("desktop_error", &error.to_string()))
}

#[cfg(all(test, any(windows, target_os = "macos")))]
mod tests {
    use super::*;

    #[test]
    fn window_controls_stay_bound_to_the_loaded_document_when_backend_stops() {
        let workspace = Url::parse("http://127.0.0.1:32123/").unwrap();
        let other_origin = Url::parse("http://127.0.0.1:32124/").unwrap();
        let mut frame = Frame {
            navigation: 2,
            source: Some(Source {
                address: workspace.origin().ascii_serialization(),
                instance: Some("loaded".into()),
            }),
            ..Frame::default()
        };

        assert!(frame
            .bind(&workspace, &StartupPage::new(None), None)
            .is_some());
        assert!(frame.allows(&workspace, Some("loaded"), 2));
        assert!(!frame.allows(&workspace, Some("loaded"), 1));
        assert!(!frame.allows(&workspace, Some("other"), 2));
        assert!(!frame.allows(&other_origin, Some("loaded"), 2));
    }
}
