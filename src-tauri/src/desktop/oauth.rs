//! Browser callback for an authenticated remote workbench, including SSH and WSL.
use super::*;
use http_body_util::Full;
use hyper::{body::Bytes, header, service::service_fn, Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::{convert::Infallible, num::NonZeroU16};
use tokio::net::TcpListener;
use wingmate_launcher::integration::protocol::{self, Authorization};
use wingmate_launcher::oauth::{completion, Callback, Submission, CALLBACK_PATH};

pub(super) struct Listener {
    cancel: CancellationToken,
    port: u16,
    instance: String,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

fn parse(request: &Request<impl Sized>, port: u16) -> Option<Callback> {
    let headers = request.headers();
    if request.method() != Method::GET
        || request.uri().path() != CALLBACK_PATH
        || request.uri().authority().is_some()
        || headers.get(header::HOST)? != format!("127.0.0.1:{port}").as_str()
        || headers.contains_key(header::UPGRADE)
        || headers.contains_key(header::ORIGIN)
        || headers
            .get("sec-fetch-mode")
            .is_some_and(|mode| mode != "navigate")
    {
        return None;
    }
    Callback::parse(request.uri().query())
}

fn reply(status: StatusCode, message: &'static str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Full::new(Bytes::from_static(message.as_bytes())))
        .unwrap()
}

struct Target {
    client: reqwest::Client,
    origin: String,
    host_id: uuid::Uuid,
    instance: String,
    credential: (header::HeaderName, String),
    task: Option<uuid::Uuid>,
}

impl Target {
    async fn wait_for_end(&self) {
        let Some(task) = self.task else {
            return std::future::pending().await;
        };
        loop {
            let reply = self
                .client
                .post(format!("{}/_wingmate/oauth/watch", self.origin))
                .header(header::ORIGIN, &self.origin)
                .header(&self.credential.0, &self.credential.1)
                .timeout(Duration::from_secs(35))
                .body(task.to_string())
                .send()
                .await;
            if !reply.is_ok_and(|r| r.status() == StatusCode::NO_CONTENT) {
                return;
            }
        }
    }

    async fn submit(&self, port: u16, callback: Callback) -> Response<Full<Bytes>> {
        let result = self
            .client
            .post(format!("{}/_wingmate/oauth/callback", self.origin))
            .header(header::ORIGIN, &self.origin)
            .header(&self.credential.0, &self.credential.1)
            .timeout(Duration::from_secs(65))
            .json(&Submission {
                host_id: self.host_id,
                instance: self.instance.clone(),
                port: NonZeroU16::new(port).expect("bound port"),
                callback,
                task: self.task,
            })
            .send()
            .await;
        if let Ok(result) = result {
            if result.status() == StatusCode::FOUND {
                if let Some(location) = completion(result.headers()) {
                    let mut response = reply(StatusCode::FOUND, "");
                    response.headers_mut().insert(header::LOCATION, location);
                    return response;
                }
            }
            if result.status() == StatusCode::BAD_REQUEST {
                return reply(StatusCode::BAD_REQUEST, "授权回调无效");
            }
        }
        reply(StatusCode::BAD_GATEWAY, "授权未完成，请返回工作台重试")
    }
}

impl Listener {
    fn bind() -> Result<TcpListener> {
        let socket = tokio::net::TcpSocket::new_v4()?;
        socket.bind((Ipv4Addr::LOCALHOST, 0).into())?;
        Ok(socket.listen(8)?)
    }

    fn listen(socket: TcpListener, target: Target) -> Result<Self> {
        let port = socket.local_addr()?.port();
        let cancel = CancellationToken::new();
        let listener = Self {
            port,
            cancel: cancel.clone(),
            instance: target.instance.clone(),
        };
        tokio::spawn(async move {
            let done = CancellationToken::new();
            let serve = async {
                let end = target.wait_for_end();
                tokio::pin!(end);
                while !done.is_cancelled() {
                    // Do not interrupt a callback while flushing the final browser redirect.
                    let accepted = tokio::select! {
                        _=&mut end=>break,
                        result=socket.accept()=>result,
                    };
                    let Ok((stream, _)) = accepted else {
                        break;
                    };
                    let (target, done) = (&target, &done);
                    let handler = service_fn(|request| async move {
                        let response = match parse(&request, port) {
                            Some(callback) => {
                                let result = target.submit(port, callback).await;
                                if result.status() != StatusCode::BAD_REQUEST {
                                    done.cancel();
                                }
                                result
                            }
                            None => reply(StatusCode::BAD_REQUEST, "授权回调无效"),
                        };
                        Ok::<_, Infallible>(response)
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .keep_alive(false)
                        .timer(TokioTimer::new())
                        .header_read_timeout(Duration::from_secs(5))
                        .serve_connection(TokioIo::new(stream), handler)
                        .await;
                }
            };
            let _ = cancel
                .run_until_cancelled(tokio::time::timeout(Duration::from_secs(600), serve))
                .await;
            cancel.cancel();
        });
        Ok(listener)
    }
}

#[tauri::command]
pub(in crate::desktop) async fn oauth_origin(
    webview: Webview,
    cancel: bool,
) -> Result<String, ErrorInfo> {
    let origin = webview
        .url()
        .map_err(|_| "工作台已关闭")?
        .origin()
        .ascii_serialization();
    let (host_id, name) = routes::with_current(&webview, |remote| {
        if remote.origin != origin {
            return None;
        }
        if cancel {
            remote.oauth = None;
        }
        Some((remote.host_id.clone(), remote.cookie_name.clone()))
    })
    .flatten()
    .ok_or("工作台已切换")?;
    if cancel {
        return Ok(String::new());
    }
    let url = Url::parse(&origin).map_err(|_| "无效的网关地址")?;
    let cookie = cookie_header(&webview, webview.label(), &url, &name)
        .await?
        .ok_or("请重新连接主机")?;
    let http = client(url.scheme() == "http")?;
    let target = paired_target(&webview, http, origin, host_id, cookie).await?;
    routes::with_current(&webview, |remote| -> Result<String, ErrorInfo> {
        if let Some(listener) = remote.oauth.as_ref().filter(|listener| {
            !listener.cancel.is_cancelled() && listener.instance == target.instance
        }) {
            return Ok(format!("http://127.0.0.1:{}", listener.port));
        }
        let listener = Listener::listen(Listener::bind()?, target)?;
        let origin = format!("http://127.0.0.1:{}", listener.port);
        remote.oauth = Some(listener);
        Ok(origin)
    })
    .ok_or("工作台已切换")?
}

async fn paired_target(
    webview: &Webview,
    http: reqwest::Client,
    origin: String,
    host_id: String,
    cookie: String,
) -> Result<Target, ErrorInfo> {
    #[derive(Deserialize)]
    struct Status {
        instance: String,
        #[serde(default)]
        oauth_callback: bool,
    }
    let status = http
        .get(format!("{origin}/_wingmate/status"))
        .header(header::COOKIE, &cookie)
        .header("x-wingmate-host-id", &host_id)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "无法读取主机状态")?
        .json::<Status>()
        .await
        .map_err(|_| "业务后台未就绪")?;
    if !status.oauth_callback {
        let message = "请更新目标主机的 Wingmate 后重新登录";
        routes::notice(webview, None, message);
        return Err(message.into());
    }
    Ok(Target {
        client: http,
        origin,
        host_id: host_id.parse().map_err(|_| "无效的主机标识")?,
        instance: status.instance,
        credential: (header::COOKIE, cookie),
        task: None,
    })
}

pub(in crate::desktop) fn open_link(app: &AppHandle, link: String, standalone: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let desktop = app.state::<Arc<Desktop>>();
        if protocol::enabled(&desktop.home) {
            if let (Some(view), Some(request)) = (
                app.get_webview(&desktop.window_label),
                protocol::parse(&link),
            ) {
                if let Err(error) = accept(&view, &desktop, request).await {
                    message(&view, &error.to_string(), false).await;
                }
            }
        }
        if standalone {
            app.exit(0);
        }
    });
}

async fn accept(view: &Webview, desktop: &Desktop, request: Authorization) -> Result<()> {
    let url = target(&request.origin)?;
    anyhow::ensure!(
        url.scheme() == "https"
            || url
                .host_str()
                .and_then(|host| host.parse().ok())
                .is_some_and(lan::is_lan_ip),
        "登录仅支持局域网或 HTTPS 入口"
    );
    let host_id = request.host.to_string();
    let history = read_history(&desktop.home)?;
    let known = history
        .iter()
        .find(|entry| entry.origins().any(|origin| origin == request.origin));
    anyhow::ensure!(
        known.is_none_or(|entry| entry.host_id == host_id),
        HOST_CHANGED
    );
    if !message(
        view,
        &format!(
            "请核对浏览器中的目标主机\n{}\n\nDeepSeek 账号凭据将保存在该主机上。是否继续？",
            request.origin
        ),
        true,
    )
    .await
    {
        return Ok(());
    }
    let http = client(url.scheme() == "http")?;
    let identity = probe(&http, &url, Duration::from_secs(5))
        .await
        .context("无法确认目标主机")?;
    anyhow::ensure!(identity.host_id == host_id, "主机身份已变化，请重新连接");
    let cookie = if known.is_some() {
        web_session(view, desktop, &http, &url, &identity, None)
            .await
            .map_err(|_| anyhow::anyhow!("无法验证配对状态"))?
    } else {
        None
    };
    let Some(cookie) = cookie else {
        return temporary(view, request, http).await;
    };
    let connect = http
        .post(format!("{}/_wingmate/oauth/handoff", request.origin))
        .header(header::ORIGIN, &request.origin)
        .header(header::COOKIE, &cookie);
    let mut target = paired_target(view, http, request.origin, host_id, cookie).await?;
    target.task = Some(request.task);
    let socket = Listener::bind()?;
    let response = connect
        .json(&serde_json::json!({
            "action":"connect","task":request.task,"port":socket.local_addr()?.port(),"instance":target.instance
        }))
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("无法交接登录"))?;
    anyhow::ensure!(
        response.status() == StatusCode::NO_CONTENT,
        "登录请求已失效，请返回浏览器重试"
    );
    let listener = Listener::listen(socket, target)?;
    listener.cancel.cancelled().await;
    Ok(())
}

async fn temporary(view: &Webview, request: Authorization, http: reqwest::Client) -> Result<()> {
    #[derive(Deserialize)]
    struct Claim {
        code: String,
        permit: uuid::Uuid,
        instance: String,
    }
    let socket = Listener::bind()?;
    let host_id = request.host.to_string();
    let claim = http
        .post(format!("{}/_wingmate/oauth/claim", request.origin))
        .header(header::ORIGIN, &request.origin)
        .header("x-wingmate-host-id", &host_id)
        .json(&serde_json::json!({"task":request.task,"port":socket.local_addr()?.port()}))
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|_| anyhow::anyhow!("临时登录请求已失效，请返回浏览器重试"))?
        .json::<Claim>()
        .await
        .map_err(|_| anyhow::anyhow!("临时登录响应无效"))?;
    anyhow::ensure!(
        claim.code.len() == 6 && claim.code.bytes().all(|b| b.is_ascii_digit()),
        "核对码无效"
    );
    let listener = Listener::listen(
        socket,
        Target {
            client: http,
            origin: request.origin.clone(),
            host_id: request.host,
            instance: claim.instance,
            credential: (header::AUTHORIZATION, format!("Bearer {}", claim.permit)),
            task: Some(request.task),
        },
    )?;
    message(
        view,
        &format!(
            "请在 {} 的登录窗口中输入核对码\n\n{}\n\n仅用于本次登录，不会配对设备。",
            request.origin, claim.code
        ),
        false,
    )
    .await;
    listener.cancel.cancelled().await;
    Ok(())
}

#[cfg(not(target_os = "linux"))]
async fn message(view: &Webview, text: &str, confirm: bool) -> bool {
    use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult};
    let buttons = if confirm {
        MessageButtons::OkCancel
    } else {
        MessageButtons::Ok
    };
    let mut dialog = AsyncMessageDialog::new();
    if view.window().is_visible().unwrap_or(false) {
        dialog = dialog.set_parent(&view.window());
    }
    dialog
        .set_title("登录 DeepSeek")
        .set_description(text)
        .set_buttons(buttons)
        .show()
        .await
        == MessageDialogResult::Ok
}

#[cfg(target_os = "linux")]
async fn message(view: &Webview, text: &str, confirm: bool) -> bool {
    use gtk::prelude::*;
    let window = view.window();
    let text = text.to_owned();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = view.app_handle().run_on_main_thread(move || {
        let Ok(parent) = window.gtk_window() else {
            return;
        };
        let mut builder = gtk::MessageDialog::builder();
        if parent.is_visible() {
            builder = builder.transient_for(&parent);
        }
        let dialog = builder
            .modal(true)
            .text("登录 DeepSeek")
            .secondary_text(text)
            .buttons(if confirm {
                gtk::ButtonsType::OkCancel
            } else {
                gtk::ButtonsType::Ok
            })
            .build();
        let tx = std::cell::Cell::new(Some(tx));
        dialog.connect_response(move |dialog, response| {
            if let Some(tx) = tx.take() {
                let _ = tx.send(response == gtk::ResponseType::Ok);
            }
            dialog.close();
        });
        dialog.show();
    });
    rx.await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn submit_once_and_close_on_disconnect() {
        let gateway = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let origin = format!("http://{}", gateway.local_addr().unwrap());
        let target = || Target {
            client: client(true).unwrap(),
            origin: origin.clone(),
            host_id: uuid::Uuid::nil(),
            instance: "instance".into(),
            credential: (header::COOKIE, "session=test".into()),
            task: None,
        };
        let listener = Listener::listen(Listener::bind().unwrap(), target()).unwrap();
        let port = listener.port;
        let server = tokio::spawn(async move {
            let (socket, _) = gateway.accept().await.unwrap();
            let handler = service_fn(move |request: Request<hyper::body::Incoming>| async move {
                use http_body_util::BodyExt;
                assert_eq!(request.uri().path(), "/_wingmate/oauth/callback");
                assert_eq!(request.headers()["cookie"], "session=test");
                let bytes = request.into_body().collect().await.unwrap().to_bytes();
                let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(
                    body,
                    serde_json::json!({"host_id":uuid::Uuid::nil(),"instance":"instance","port":port,"callback":{"code":"a+b","state":"ok"},"task":null})
                );
                Ok::<_, Infallible>(
                    Response::builder()
                        .status(302)
                        .header(
                            "location",
                            "https://platform.deepseek.com/dsh/authorized?result=test",
                        )
                        .body(Full::new(Bytes::new()))
                        .unwrap(),
                )
            });
            hyper::server::conn::http1::Builder::new()
                .keep_alive(false)
                .serve_connection(TokioIo::new(socket), handler)
                .await
                .unwrap();
        });
        let http = client(true).unwrap();
        let url = format!("http://127.0.0.1:{port}/oauth/callback?code=a%2Bb&state=ok");
        let response = http
            .get(&url)
            .header("Cookie", "ignore=me")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 302);
        assert_eq!(response.headers()["cache-control"], "no-store");
        server.await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), listener.cancel.cancelled())
            .await
            .unwrap();
        assert!(http.get(url).send().await.is_err());
        let other = Listener::listen(Listener::bind().unwrap(), target()).unwrap();
        let token = other.cancel.clone();
        drop(other);
        assert!(token.is_cancelled());
    }

    #[test]
    fn only_browser_callbacks_for_this_listener() {
        let build = |uri: &str| Request::get(uri).header("host", "127.0.0.1:52681");
        let path = "/oauth/callback?code=a%2Bb&state=xyz";
        let request = build(path)
            .header("sec-fetch-site", "cross-site")
            .header("sec-fetch-mode", "navigate")
            .body(())
            .unwrap();
        assert_eq!(parse(&request, 52681).unwrap().code, "a+b");
        assert!(parse(&request, 52682).is_none());
        for uri in [
            "/",
            "/oauth/callback?code=a",
            "/oauth/callback?code=a&state=b&state=c",
        ] {
            assert!(parse(&build(uri).body(()).unwrap(), 52681).is_none());
        }
        assert!(parse(
            &build(path).header("upgrade", "websocket").body(()).unwrap(),
            52681
        )
        .is_none());
    }
}
