//! 统一拦截桌面端 WebView 发起的文件下载，改由临时暂存与系统原生保存对话框落盘。

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{webview::DownloadEvent, Manager};

const DEFAULT_DOWNLOAD_FILENAME: &str = "download";

#[derive(Debug, Clone)]
struct StagedDownload {
    url: String,
    staging_dir: PathBuf,
    staging_path: PathBuf,
    filename: String,
}

/// 跟踪 WebView 发起的暂存下载，待下载完成后弹出系统保存对话框并原子移动到目标路径。
pub(super) struct WebviewDownloadState {
    staging_root: PathBuf,
    pending: Mutex<Vec<StagedDownload>>,
    dialog_lock: Arc<tokio::sync::Mutex<()>>,
}

impl Default for WebviewDownloadState {
    fn default() -> Self {
        Self::with_root(std::env::temp_dir().join("wingmate-downloads"))
    }
}

impl WebviewDownloadState {
    fn with_root(staging_root: PathBuf) -> Self {
        Self {
            staging_root,
            pending: Mutex::new(Vec::new()),
            dialog_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    fn stage_request(
        &self,
        url: &str,
        destination: &mut PathBuf,
    ) -> Result<StagedDownload, String> {
        let filename = sanitize_download_filename(destination);
        let staging_dir = self
            .staging_root
            .join(uuid::Uuid::new_v4().simple().to_string());
        std::fs::create_dir_all(&staging_dir).map_err(|error| error.to_string())?;
        let staging_path = staging_dir.join(&filename);
        *destination = staging_path.clone();

        let entry = StagedDownload {
            url: url.to_string(),
            staging_dir,
            staging_path,
            filename,
        };
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(entry.clone());
        Ok(entry)
    }

    fn take_finished(&self, url: &str, path: Option<&Path>) -> Option<StagedDownload> {
        let normalized_path = path.map(normalize_download_path);
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let index = normalized_path
            .as_ref()
            .and_then(|target| {
                pending
                    .iter()
                    .position(|entry| is_same_staged_path(&entry.staging_path, target))
            })
            .or_else(|| pending.iter().position(|entry| entry.url == url))?;
        Some(pending.remove(index))
    }

    /// 进程退出时清理未完成的临时下载目录。
    pub(super) fn cleanup_pending(&self) {
        let entries = {
            let mut pending = self
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *pending)
        };
        for entry in entries {
            let _ = std::fs::remove_dir_all(entry.staging_dir);
        }
    }
}

struct StagedDirGuard(PathBuf);

impl Drop for StagedDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn sanitize_download_filename(destination: &Path) -> String {
    let raw = destination
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::trim)
        .unwrap_or("");
    let cleaned: String = raw
        .chars()
        .filter(|ch| {
            !ch.is_control() && !matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        DEFAULT_DOWNLOAD_FILENAME.to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_same_staged_path(staged: &Path, candidate: &Path) -> bool {
    if staged == candidate {
        return true;
    }
    // 兼容 Windows 8.3 短路径与 macOS /var -> /private/var 路径前缀差异：
    // 每个暂存目录均使用独立 UUID 命名，比对末两级目录与文件名即可唯一识别。
    staged.file_name().is_some()
        && staged.file_name() == candidate.file_name()
        && staged.parent().and_then(Path::file_name) == candidate.parent().and_then(Path::file_name)
}

fn normalize_download_path(path: &Path) -> PathBuf {
    if let Some(raw) = path.to_str() {
        if raw.starts_with("file://") {
            if let Ok(parsed) = tauri::Url::parse(raw) {
                if let Ok(file_path) = parsed.to_file_path() {
                    return file_path;
                }
            }
        }
    }
    path.to_path_buf()
}

fn copy_file_atomic(source: &Path, destination: &Path) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(source).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err("暂存下载文件无效".into());
    }
    let mut input = std::fs::File::open(source).map_err(|error| error.to_string())?;
    let parent = destination.parent().ok_or("目标路径缺少父目录")?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    std::io::copy(&mut input, temporary.as_file_mut()).map_err(|error| error.to_string())?;
    drop(input);
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temporary
        .persist(destination)
        .map_err(|error| error.error.to_string())?;
    Ok(())
}

fn finalize_staged_download(staging_path: &Path, destination: &Path) -> Result<(), String> {
    if staging_path == destination {
        return Ok(());
    }
    // 优先同卷原子重命名，跨盘或跨挂载点时回退为原子复制并移除暂存文件。
    if std::fs::rename(staging_path, destination).is_ok() {
        return Ok(());
    }
    copy_file_atomic(staging_path, destination)?;
    let _ = std::fs::remove_file(staging_path);
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
async fn save_file_dialog(
    parent: &tauri::Window,
    filename: &str,
) -> Result<Option<PathBuf>, String> {
    Ok(rfd::AsyncFileDialog::new()
        .set_parent(parent)
        .set_file_name(filename)
        .save_file()
        .await
        .map(|handle| handle.path().to_path_buf()))
}

#[cfg(target_os = "macos")]
async fn save_file_dialog(
    parent: &tauri::Window,
    filename: &str,
) -> Result<Option<PathBuf>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let window = parent.clone();
    let filename = filename.to_owned();
    parent
        .run_on_main_thread(move || {
            if window.ns_window().is_err() {
                let _ = tx.send(Err("无法访问当前桌面窗口".into()));
                return;
            }
            let dialog = rfd::AsyncFileDialog::new()
                .set_parent(&window)
                .set_file_name(&filename)
                .set_can_create_directories(true)
                .save_file();
            tauri::async_runtime::spawn(async move {
                let _ = tx.send(Ok(dialog.await.map(|handle| handle.path().to_path_buf())));
            });
        })
        .map_err(|error| format!("无法打开系统保存对话框：{error}"))?;
    rx.await.map_err(|_| "文件保存已中断".to_owned())?
}

#[cfg(target_os = "linux")]
async fn save_file_dialog(
    parent: &tauri::Window,
    filename: &str,
) -> Result<Option<PathBuf>, String> {
    use gtk::prelude::*;
    use gtk::{FileChooserAction, FileChooserNative, ResponseType};
    use std::{cell::RefCell, rc::Rc};

    let (tx, rx) = tokio::sync::oneshot::channel();
    let window = parent.clone();
    let filename = filename.to_owned();
    parent
        .run_on_main_thread(move || {
            let Ok(parent) = window.gtk_window() else {
                let _ = tx.send(Err("无法访问当前桌面窗口".into()));
                return;
            };
            let dialog = FileChooserNative::builder()
                .transient_for(&parent)
                .modal(true)
                .action(FileChooserAction::Save)
                .build();
            dialog.set_current_name(&filename);
            dialog.set_do_overwrite_confirmation(true);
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
        .map_err(|error| format!("无法打开系统保存对话框：{error}"))?;
    rx.await.map_err(|_| "文件保存已中断".to_owned())?
}

/// 统一拦截 WebView 浏览器下载，改由临时暂存 + 系统原生保存对话框落盘。
///
/// 不能在 WebView 主线程回调内同步弹出模态对话框，否则会触发主线程死锁或
/// WebView2 COM 重入异常；改为暂存到独立临时目录后在后台异步弹窗并移动文件。
pub(super) fn handle_webview_download(webview: tauri::Webview, event: DownloadEvent<'_>) -> bool {
    let Some(state) = webview.try_state::<WebviewDownloadState>() else {
        return false;
    };
    match event {
        DownloadEvent::Requested { url, destination } => {
            match state.stage_request(url.as_str(), destination) {
                Ok(_) => true,
                Err(error) => {
                    eprintln!("暂存 WebView 下载失败（{url}）：{error}");
                    false
                }
            }
        }
        DownloadEvent::Finished { url, path, success } => {
            let Some(entry) = state.take_finished(url.as_str(), path.as_deref()) else {
                return true;
            };
            let guard = StagedDirGuard(entry.staging_dir.clone());
            if !success || !entry.staging_path.is_file() {
                drop(guard);
                return true;
            }
            let dialog_lock = state.dialog_lock.clone();
            let window = webview.window();
            tauri::async_runtime::spawn(async move {
                let _guard = guard;
                let _dialog_guard = dialog_lock.lock().await;
                let destination = match save_file_dialog(&window, &entry.filename).await {
                    Ok(Some(path)) => path,
                    Ok(None) => return,
                    Err(error) => {
                        eprintln!("打开下载保存对话框失败：{error}");
                        return;
                    }
                };
                drop(_dialog_guard);
                let staging_path = entry.staging_path;
                let result = tauri::async_runtime::spawn_blocking(move || {
                    finalize_staged_download(&staging_path, &destination)
                })
                .await;
                match result {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => eprintln!("保存下载文件失败：{error}"),
                    Err(error) => eprintln!("保存下载文件任务异常：{error}"),
                }
            });
            true
        }
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staged_webview_download_redirects_out_of_downloads_and_matches_on_finish() {
        let staging_root = tempfile::tempdir().unwrap();
        let state = WebviewDownloadState::with_root(staging_root.path().to_path_buf());

        let mut destination = PathBuf::from("/Users/test/Downloads/report.docx");
        let entry = state
            .stage_request("blob:http://127.0.0.1:8749/abc", &mut destination)
            .unwrap();
        assert!(destination.starts_with(staging_root.path()));
        assert_eq!(entry.filename, "report.docx");
        assert_eq!(destination, entry.staging_path);

        std::fs::write(&entry.staging_path, b"docx-bytes").unwrap();
        // 模拟 macOS WKWebView 回调中 path 为 None 的场景，应按 url 匹配并取出暂存项。
        let finished = state
            .take_finished("blob:http://127.0.0.1:8749/abc", None)
            .unwrap();
        assert_eq!(finished.staging_path, entry.staging_path);

        let target_dir = tempfile::tempdir().unwrap();
        let saved_path = target_dir.path().join("final.docx");
        finalize_staged_download(&finished.staging_path, &saved_path).unwrap();
        assert_eq!(std::fs::read(&saved_path).unwrap(), b"docx-bytes");
    }

    #[test]
    fn staged_webview_download_sanitizes_invalid_filenames_and_cleans_up_pending() {
        let staging_root = tempfile::tempdir().unwrap();
        let state = WebviewDownloadState::with_root(staging_root.path().to_path_buf());

        let mut invalid = PathBuf::from("..");
        let entry = state
            .stage_request("blob:http://127.0.0.1:8749/invalid", &mut invalid)
            .unwrap();
        assert_eq!(entry.filename, DEFAULT_DOWNLOAD_FILENAME);
        assert!(entry.staging_dir.exists());

        let mut illegal = PathBuf::from("dir/a:b?c*.pdf.");
        let sanitized = state
            .stage_request("blob:http://127.0.0.1:8749/illegal", &mut illegal)
            .unwrap();
        assert_eq!(sanitized.filename, "abc.pdf");

        // 模拟符号链接或短路径前缀差异时，仍能通过唯一 UUID 目录与文件名命中。
        let aliased = PathBuf::from("/private/tmp/wingmate-downloads")
            .join(sanitized.staging_dir.file_name().unwrap())
            .join(&sanitized.filename);
        let matched = state
            .take_finished("blob:http://127.0.0.1:8749/other", Some(&aliased))
            .unwrap();
        assert_eq!(matched.staging_path, sanitized.staging_path);
        let _ = std::fs::remove_dir_all(&sanitized.staging_dir);

        state.cleanup_pending();
        assert!(!entry.staging_dir.exists());
    }

    #[test]
    fn normalize_download_path_decodes_file_urls_and_atomic_copy_preserves_target_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sample report.pdf");
        std::fs::write(&file, b"pdf-bytes").unwrap();
        let file_url = tauri::Url::from_file_path(&file).unwrap();
        assert_eq!(normalize_download_path(Path::new(file_url.as_str())), file);

        let existing = dir.path().join("existing.bin");
        std::fs::write(&existing, b"old").unwrap();
        assert!(copy_file_atomic(&dir.path().join("missing"), &existing).is_err());
        assert_eq!(std::fs::read(&existing).unwrap(), b"old");

        copy_file_atomic(&file, &existing).unwrap();
        assert_eq!(std::fs::read(&existing).unwrap(), b"pdf-bytes");
    }
}
