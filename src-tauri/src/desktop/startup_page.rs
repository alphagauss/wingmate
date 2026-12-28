use super::desktop_webview;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Url, Webview};
use wingmate_launcher::service::{RestartTarget, StartupStage, ToolchainBusy};

#[derive(Clone, PartialEq, Eq, serde::Serialize)]
pub(super) struct CardStatus {
    message: &'static str,
    hint: &'static str,
    waiting: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<u8>,
    error: Option<String>,
    actions: &'static str,
    target: Option<RestartTarget>,
    #[serde(rename = "delayCard")]
    delay_card: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocked: Option<ToolchainBusy>,
}

impl CardStatus {
    fn waiting(message: &'static str, hint: &'static str) -> Self {
        Self {
            message,
            hint,
            waiting: true,
            progress: None,
            error: None,
            actions: "",
            target: None,
            delay_card: false,
            blocked: None,
        }
    }

    fn delayed(message: &'static str) -> Self {
        Self {
            delay_card: true,
            ..Self::waiting(message, "")
        }
    }

    fn for_stage(stage: StartupStage) -> Self {
        match stage {
            StartupStage::Checking => Self::delayed("正在检查后台…"),
            StartupStage::Connecting => Self::delayed("正在连接已有后台…"),
            StartupStage::Extracting => Self::waiting(
                "正在解压运行文件…",
                "首次启动或更新组件时可能需要一点时间。",
            ),
            StartupStage::Starting => {
                Self::waiting("正在启动后台…", "后台就绪后将自动打开工作台。")
            }
            StartupStage::Stopping => Self::waiting("正在停止后台…", ""),
        }
    }

    fn extracting(percent: u8) -> Self {
        Self {
            progress: Some(percent.min(100)),
            ..Self::for_stage(StartupStage::Extracting)
        }
    }

    pub(super) fn failure(stage: StartupStage, error: String) -> Self {
        let message = match stage {
            StartupStage::Checking => "无法检查后台",
            StartupStage::Connecting => "无法连接已有后台",
            StartupStage::Extracting => "运行文件解压失败",
            StartupStage::Starting => "后台启动失败",
            StartupStage::Stopping => "后台停止失败",
        };
        let hint = match stage {
            StartupStage::Extracting => "检查磁盘空间和目录权限后再试。",
            StartupStage::Stopping => "重新连接后可再次管理后台。",
            _ => "可重试启动或连接已有后台。",
        };
        Self {
            message,
            hint,
            waiting: false,
            progress: None,
            error: Some(error),
            actions: "retry",
            target: None,
            delay_card: false,
            blocked: None,
        }
    }

    pub(super) fn stopped() -> Self {
        Self {
            message: "后台已停止",
            hint: "启动后将自动打开工作台。",
            waiting: false,
            progress: None,
            error: None,
            actions: "start",
            target: None,
            delay_card: false,
            blocked: None,
        }
    }

    pub(super) fn update_available(
        service: bool,
        runtime: bool,
        desktop: bool,
        target: Option<RestartTarget>,
    ) -> Self {
        let desktop_only = desktop && !service && !runtime;
        let running = target
            .as_ref()
            .is_some_and(|target| target.business.is_some());
        Self {
            message: match (service, runtime, desktop) {
                (false, false, true) => "桌面程序待更新",
                (_, _, true) => "桌面和后台组件待更新",
                (true, true, false) => "管理服务和 DSH 运行包待更新",
                (true, false, false) => "管理服务待更新",
                _ => "DSH 运行包待更新",
            },
            hint: if desktop_only {
                "更新桌面时，后台继续运行。"
            } else if running {
                "可继续使用当前后台，或重启并更新。"
            } else {
                "可用当前管理服务启动 DSH，或先更新管理服务。"
            },
            waiting: false,
            progress: None,
            error: None,
            actions: if desktop_only {
                "update-desktop"
            } else if running {
                "update"
            } else {
                "update-idle"
            },
            target,
            delay_card: false,
            blocked: None,
        }
    }

    pub(super) fn reopening(backend_updated: bool) -> Self {
        Self::waiting(
            if backend_updated {
                "后台已就绪，即将重开窗口…"
            } else {
                "即将重开窗口…"
            },
            "",
        )
    }

    pub(super) fn reopen_failure(error: String) -> Self {
        Self {
            message: "无法重开窗口",
            hint: "",
            waiting: false,
            progress: None,
            error: Some(error),
            actions: "retry-reopen",
            target: None,
            delay_card: false,
            blocked: None,
        }
    }

    pub(super) fn can_retry_reopen(&self) -> bool {
        self.actions == "retry-reopen"
    }

    pub(super) fn toolchain_busy(target: RestartTarget, blocked: ToolchainBusy) -> Self {
        Self {
            message: "随包 Node 正在使用",
            hint: "结束这些进程会中断它们正在执行的任务。",
            waiting: false,
            progress: None,
            error: Some(blocked.to_string()),
            actions: "force-toolchain",
            target: Some(target),
            delay_card: false,
            blocked: Some(blocked),
        }
    }
}

#[derive(Clone)]
pub(super) struct StartupPage {
    url: Url,
    status: Arc<Mutex<CardStatus>>,
}

impl StartupPage {
    pub(super) fn confirms_toolchain(
        &self,
        target: &RestartTarget,
        blocked: &ToolchainBusy,
    ) -> bool {
        let status = self.status.lock().unwrap();
        status.target.as_ref() == Some(target) && status.blocked.as_ref() == Some(blocked)
    }
    pub(super) fn new(dev_url: Option<&Url>) -> Self {
        // Tauri's bundled app protocol uses an HTTP origin on WebView2.
        let url = if cfg!(any(windows, target_os = "android")) {
            "http://tauri.localhost/"
        } else {
            "tauri://localhost"
        };
        Self {
            url: dev_url.cloned().unwrap_or_else(|| url.parse().unwrap()),
            status: Arc::new(Mutex::new(CardStatus::for_stage(StartupStage::Checking))),
        }
    }

    pub(super) fn loaded(&self, webview: &Webview, url: &Url) {
        if self.is_home(url) {
            self.render(webview);
        }
    }

    pub(super) fn is_home(&self, url: &Url) -> bool {
        url == &self.url
    }

    pub(super) fn url(&self) -> &Url {
        &self.url
    }

    pub(super) fn connections(&self) -> Url {
        self.url.join("connections.html").unwrap()
    }

    fn render_script(&self, status: &CardStatus) -> String {
        let args = serde_json::to_string(&(self.url.as_str(), status)).unwrap();
        format!(
            r#"(([url, status]) => {{
                if (location.href !== url) return;
                if (typeof window.renderWingmateHome === 'function') {{
                    delete window.__WINGMATE_HOME_STATUS__;
                    window.renderWingmateHome(status);
                }} else {{
                    window.__WINGMATE_HOME_STATUS__ = status;
                }}
            }})({args})"#
        )
    }

    fn render(&self, webview: &Webview) {
        let status = self.status.lock().unwrap().clone();
        let _ = webview.eval(&self.render_script(&status));
    }

    fn update(&self, webview: Option<&Webview>, status: CardStatus, show_card: bool) {
        let mut current = self.status.lock().unwrap();
        if *current == status {
            return;
        }
        *current = status;
        drop(current);

        let Some(webview) = webview else {
            return;
        };
        if webview.url().as_ref().ok() == Some(&self.url) {
            self.render(webview);
        } else if show_card {
            let _ = webview.navigate(self.url.clone());
        }
    }

    pub(super) fn show(&self, app: &AppHandle, status: CardStatus) {
        self.show_status(app, status, true);
    }

    pub(super) fn show_progress(&self, app: &AppHandle, stage: StartupStage) {
        // 仅检查或连接已有后台时，让当前工作台继续显示，直到连接结果确定。
        let show_card = !matches!(stage, StartupStage::Checking | StartupStage::Connecting);
        self.show_status(app, CardStatus::for_stage(stage), show_card);
    }

    pub(super) fn show_extract_progress(&self, app: &AppHandle, percent: u8) {
        self.show_status(app, CardStatus::extracting(percent), true);
    }

    fn show_status(&self, app: &AppHandle, status: CardStatus, show_card: bool) {
        let page = self.clone();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            page.update(desktop_webview(&handle).as_ref(), status, show_card);
        });
    }

    pub(super) fn open_workspace(&self, app: &AppHandle, url: Url) {
        let page = self.clone();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(webview) = desktop_webview(&handle) {
                if webview.url().as_ref().ok() == Some(&page.url) {
                    page.update(
                        Some(&webview),
                        CardStatus::delayed("正在打开工作台…"),
                        false,
                    );
                }
                if webview.navigate(url).is_err() {
                    page.update(
                        Some(&webview),
                        CardStatus {
                            message: "无法打开工作台",
                            hint: "可重试连接后台。",
                            waiting: false,
                            progress: None,
                            error: None,
                            actions: "retry",
                            target: None,
                            delay_card: false,
                            blocked: None,
                        },
                        true,
                    );
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wingmate_launcher::service::ToolchainProcess;

    #[test]
    fn toolchain_confirmation_rejects_a_reused_pid() {
        let page = StartupPage::new(None);
        let target = RestartTarget {
            service: "service".into(),
            business: None,
        };
        let blocked = |started: &str| {
            ToolchainBusy(vec![ToolchainProcess {
                pid: 42,
                started: started.into(),
            }])
        };
        *page.status.lock().unwrap() =
            CardStatus::toolchain_busy(target.clone(), blocked("01db2fded0000002"));
        assert!(!page.confirms_toolchain(&target, &blocked("01db2fded0000001")));
        assert!(page.confirms_toolchain(&target, &blocked("01db2fded0000002")));
    }

    #[test]
    fn local_pages_use_the_configured_dev_server() {
        let url = Url::parse("http://127.0.0.1:1431/").unwrap();
        let page = StartupPage::new(Some(&url));
        assert!(page.is_home(&url));
        assert_eq!(
            page.connections().as_str(),
            "http://127.0.0.1:1431/connections.html"
        );
        assert!(!page.is_home(&page.connections()));
        assert!(!StartupPage::new(None).is_home(&url));
    }

    #[test]
    fn card_status_serializes_extract_progress_only_when_measured() {
        let extracting = serde_json::to_value(CardStatus::extracting(120)).unwrap();
        assert_eq!(extracting["progress"], 100);
        assert_eq!(extracting["waiting"], true);

        let starting = serde_json::to_value(CardStatus::for_stage(StartupStage::Starting)).unwrap();
        assert!(starting.get("progress").is_none());
    }

    #[test]
    fn status_update_persists_before_webview_exists_and_buffers_until_home_module_loads() {
        let page = StartupPage::new(None);
        let status = CardStatus::update_available(true, true, false, None);
        page.update(None, status.clone(), true);
        assert!(*page.status.lock().unwrap() == status);

        let script = page.render_script(&status);
        assert!(script.contains("window.__WINGMATE_HOME_STATUS__ = status;"));
        assert!(script.contains("typeof window.renderWingmateHome === 'function'"));
        assert!(script.contains("delete window.__WINGMATE_HOME_STATUS__;"));
        assert!(script.contains("管理服务和 DSH 运行包待更新"));
    }
}
