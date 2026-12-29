//! 将 DSH 请求的新窗口和授权流程转交给系统浏览器。

use super::{desktop_window, Desktop};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse},
    AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder,
};

const POPUP_PREFIX: &str = "dsh-popup-";
const POPUP_TIMEOUT: Duration = Duration::from_secs(120);
const PLATFORM_ORIGIN: &str = "https://platform.deepseek.com";
const LINK_OPEN_WINDOW: Duration = Duration::from_secs(3);
const LINK_OPEN_LIMIT: usize = 3;
static NEXT_POPUP: AtomicU64 = AtomicU64::new(0);
static LINK_RATE_LIMITER: Mutex<LinkRateLimiter> = Mutex::new(LinkRateLimiter::new());

struct LinkRateLimiter {
    recent: VecDeque<Instant>,
}

impl LinkRateLimiter {
    const fn new() -> Self {
        Self {
            recent: VecDeque::new(),
        }
    }

    fn allow(&mut self, now: Instant) -> bool {
        while let Some(&oldest) = self.recent.front() {
            if now.saturating_duration_since(oldest) >= LINK_OPEN_WINDOW {
                self.recent.pop_front();
            } else {
                break;
            }
        }
        if self.recent.len() >= LINK_OPEN_LIMIT {
            return false;
        }
        self.recent.push_back(now);
        true
    }
}

fn allow_external_link() -> bool {
    let mut limiter = LINK_RATE_LIMITER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    limiter.allow(Instant::now())
}

fn workspace_instance(app: &AppHandle, remote_label: Option<&str>) -> Option<String> {
    if let Some(label) = remote_label {
        let origin = app
            .get_webview(label)?
            .url()
            .ok()?
            .origin()
            .ascii_serialization();
        let desktop = app.state::<Arc<Desktop>>();
        let connection = desktop.connection.lock().unwrap();
        let remote = connection.remote.as_ref()?;
        return (remote.view.label() == label && remote.origin == origin)
            .then(|| remote.host_id.clone());
    }
    let origin = desktop_window(app)?.url().ok()?.origin();
    let desktop = app.state::<Arc<Desktop>>();
    let connection = desktop.connection.lock().unwrap();
    let workspace = connection.workspace()?;
    (workspace.origin == origin.ascii_serialization()).then(|| workspace.state.instance.clone())
}

fn is_external_web_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
}

fn is_login_url(url: &Url) -> bool {
    url.scheme() == "https"
        && is_external_web_url(url)
        && url.origin().ascii_serialization() == PLATFORM_ORIGIN
        && url.path() == "/dsh/authorize"
}

fn open_in_browser(url: Url) {
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = open::that(url.as_str()) {
            eprintln!("无法在浏览器中打开 DSH 链接（{:?}）", error.kind());
        }
    });
}

fn forward_link(url: Url) {
    if !is_external_web_url(&url) {
        return;
    }
    if is_login_url(&url) || allow_external_link() {
        open_in_browser(url);
    }
}

pub(super) fn open(
    app: &AppHandle,
    remote_label: Option<String>,
    url: Url,
    features: NewWindowFeatures,
) -> NewWindowResponse<tauri::Wry> {
    let Some(instance) = workspace_instance(app, remote_label.as_deref()) else {
        return NewWindowResponse::Deny;
    };
    if url.as_str() != "about:blank" {
        forward_link(url);
        return NewWindowResponse::Deny;
    }
    if has_popup(app) {
        return NewWindowResponse::Deny;
    }
    let label = format!(
        "{POPUP_PREFIX}{}",
        NEXT_POPUP.fetch_add(1, Ordering::Relaxed)
    );
    let navigation_app = app.clone();
    let navigation_label = label.clone();
    let finished = AtomicBool::new(false);
    let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .window_features(features)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .on_navigation(move |url| {
            if url.as_str() == "about:blank" {
                return true;
            }
            if !finished.swap(true, Ordering::Relaxed) {
                close(&navigation_app, &navigation_label);
                if is_login_url(url)
                    && workspace_instance(&navigation_app, remote_label.as_deref()).as_deref()
                        == Some(instance.as_str())
                {
                    open_in_browser(url.clone());
                }
            }
            false
        })
        .build();
    let window = match window {
        Ok(window) => window,
        Err(error) => {
            eprintln!("无法创建 DSH 授权窗口：{error}");
            return NewWindowResponse::Deny;
        }
    };

    #[cfg(windows)]
    {
        use webview2_com::WindowCloseRequestedEventHandler;

        let app = app.clone();
        let label = label.clone();
        // Wry 只销毁 WebView2 的容器 HWND，Tauri 仍需回收外层窗口。
        let _ = window.with_webview(move |webview| unsafe {
            if let Ok(webview) = webview.controller().CoreWebView2() {
                let handler = WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                    close(&app, &label);
                    Ok(())
                }));
                let _ = webview.add_WindowCloseRequested(&handler, &mut 0);
            }
        });
    }

    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::*;

        let app = app.clone();
        let label = label.clone();
        // WebKitGTK 的 window.close() 会销毁 WebView，外层窗口仍由 Tauri 回收。
        let _ = window.with_webview(move |webview| {
            webview.inner().connect_destroy(move |_| {
                let app = app.clone();
                let label = label.clone();
                gtk::glib::idle_add_local_once(move || close(&app, &label));
            });
        });
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(POPUP_TIMEOUT).await;
        close(&app, &label);
    });
    NewWindowResponse::Create { window }
}

fn has_popup(app: &AppHandle) -> bool {
    app.webview_windows()
        .keys()
        .any(|label| label.starts_with(POPUP_PREFIX))
}

fn close(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.destroy();
    }
}

pub(super) fn close_all(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label.starts_with(POPUP_PREFIX) {
            let _ = window.destroy();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_links_accept_http_and_https_without_credentials() {
        for url in [
            "https://platform.deepseek.com/",
            "https://trtgsjkv6r.feishu.cn/share/base/form/shrcnlCoGElW7MQznGy9r3YYXcg?hide_uid=1",
            "https://example.org/docs",
            "http://127.0.0.1:12345/",
            "http://localhost:3000/docs",
        ] {
            assert!(is_external_web_url(&Url::parse(url).unwrap()), "{url}");
        }
        for url in [
            "https://user:password@platform.deepseek.com/dsh/authorize",
            "http://user@127.0.0.1:12345/",
            "file:///C:/example",
            "mailto:someone@example.org",
            "javascript:alert(1)",
            "blob:https://platform.deepseek.com/example",
            "vscode://file/C:/example",
        ] {
            assert!(!is_external_web_url(&Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn only_dsh_login_matches_login_url() {
        let login = Url::parse("https://platform.deepseek.com/dsh/authorize?state=test").unwrap();
        assert!(is_login_url(&login));
        for url in [
            "http://platform.deepseek.com/dsh/authorize?state=test",
            "https://platform.deepseek.com/",
            "https://platform.deepseek.com/dsh/authorize/other",
            "https://platform.deepseek.com:444/dsh/authorize",
            "https://platform.deepseek.com.example/dsh/authorize",
            "https://user@platform.deepseek.com/dsh/authorize",
        ] {
            assert!(!is_login_url(&Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn rate_limiter_caps_burst_and_recovers_after_window() {
        let mut limiter = LinkRateLimiter::new();
        let start = Instant::now();

        assert!(limiter.allow(start));
        assert!(limiter.allow(start + Duration::from_millis(200)));
        assert!(limiter.allow(start + Duration::from_millis(500)));
        assert!(!limiter.allow(start + Duration::from_millis(600)));
        assert!(!limiter.allow(start + Duration::from_millis(2999)));

        assert!(limiter.allow(start + LINK_OPEN_WINDOW));
        assert!(!limiter.allow(start + LINK_OPEN_WINDOW + Duration::from_millis(100)));
        assert!(limiter.allow(start + LINK_OPEN_WINDOW + Duration::from_millis(200)));
    }
}
