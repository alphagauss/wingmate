use super::*;
use webview2_com::{
    take_pwstr, GetCookiesCompletedHandler,
    Microsoft::Web::WebView2::Win32::{ICoreWebView2CookieList, ICoreWebView2_2},
};
use windows_core::{Interface, HSTRING, PWSTR};

fn value(
    list: &ICoreWebView2CookieList,
    url: &Url,
    name: &str,
) -> windows_core::Result<Option<String>> {
    unsafe {
        let mut count = 0;
        list.Count(&mut count)?;
        for index in 0..count {
            let cookie = list.GetValueAtIndex(index)?;
            let mut field = PWSTR::null();
            cookie.Name(&mut field)?;
            if take_pwstr(field) != name {
                continue;
            }
            cookie.Domain(&mut field)?;
            if !take_pwstr(field)
                .trim_start_matches('.')
                .eq_ignore_ascii_case(url.host_str().unwrap_or_default())
            {
                continue;
            }
            cookie.Value(&mut field)?;
            return Ok(Some(take_pwstr(field)));
        }
        Ok(None)
    }
}

pub(super) async fn session_cookie(
    view: &Webview,
    label: &str,
    url: Url,
    name: String,
) -> Result<Option<String>> {
    // The synchronous Wry getter pumps focus messages while Tauri holds its window ID lock.
    // Let the UI thread return to its event loop before WebView2 completes the read.
    let result = with_cookie_store(view, label, move |store| {
        let (tx, rx) = tokio::sync::oneshot::channel();
        store.with_webview(move |native| unsafe {
            let Ok(manager) = native
                .controller()
                .CoreWebView2()
                .and_then(|web| web.cast::<ICoreWebView2_2>())
                .and_then(|web| web.CookieManager())
            else {
                return;
            };
            let uri = HSTRING::from(url.as_str());
            let callback = GetCookiesCompletedHandler::create(Box::new(move |status, list| {
                let found = status.and_then(|_| match list {
                    Some(list) => value(&list, &url, &name),
                    None => Ok(None),
                });
                let _ = tx.send(found);
                Ok(())
            }));
            let _ = manager.GetCookies(&uri, &callback);
        })?;
        Ok(rx)
    })
    .await?;
    Ok(result.await.context("无法读取远程会话")??)
}
