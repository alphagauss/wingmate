//! Match a browser waiting to start sign-in with the desktop that will handle the return.
use super::*;
use std::num::NonZeroU16;

pub(super) struct Handoff {
    browser: Session,
    instance: String,
    created: Instant,
    port: Option<NonZeroU16>,
}

impl Handoff {
    fn active(&self) -> bool {
        self.browser.active() && self.created.elapsed() < Duration::from_secs(120)
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Action {
    Start,
    Poll {
        task: Uuid,
    },
    Connect {
        task: Uuid,
        port: NonZeroU16,
        instance: String,
    },
    Cancel {
        task: Uuid,
    },
}

impl Gateway {
    pub(super) async fn handoff(
        &self,
        request: Request<Incoming>,
        session: Session,
    ) -> Response<Body> {
        if self.access == Access::Local || !request.headers().contains_key(header::ORIGIN) {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let Some(action) = bounded(request.into_body(), 1024)
            .await
            .and_then(|bytes| serde_json::from_slice::<Action>(&bytes).ok())
        else {
            return response(StatusCode::BAD_REQUEST, "登录请求无效");
        };
        if matches!(action, Action::Start) {
            let Ok(Some(state)) = self.snapshot().await else {
                return response(StatusCode::SERVICE_UNAVAILABLE, "业务后台未就绪");
            };
            let mut pending = self.handoffs.lock().unwrap();
            pending.retain(|_, job| job.active() && job.browser.key != session.key);
            let task = Uuid::new_v4();
            pending.insert(
                task,
                Handoff {
                    browser: session,
                    instance: state.instance,
                    created: Instant::now(),
                    port: None,
                },
            );
            return json(serde_json::json!({"host":self.manager.host_id,"task":task}));
        }
        let mut pending = self.handoffs.lock().unwrap();
        pending.retain(|_, job| job.active());
        match action {
            Action::Connect {
                task,
                port,
                instance,
            } if session.grant.kind == DeviceKind::Desktop => {
                if let Some(job) = pending
                    .get_mut(&task)
                    .filter(|job| job.instance == instance && job.port.is_none())
                {
                    job.port = Some(port);
                    return response(StatusCode::NO_CONTENT, "");
                }
            }
            Action::Poll { task } => {
                if let Some(job) = pending
                    .get(&task)
                    .filter(|job| job.browser.key == session.key)
                {
                    let Some(port) = job.port else {
                        return response(StatusCode::NO_CONTENT, "");
                    };
                    pending.remove(&task);
                    return json(serde_json::json!({"port":port}));
                }
            }
            Action::Cancel { task }
                if pending
                    .get(&task)
                    .is_some_and(|job| job.browser.key == session.key) =>
            {
                pending.remove(&task);
                return response(StatusCode::NO_CONTENT, "");
            }
            _ => {}
        }
        response(StatusCode::GONE, "本次登录已失效，请重新登录")
    }
}
