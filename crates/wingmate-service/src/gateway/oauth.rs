//! A browser hands one sign-in attempt to a desktop. Only the original browser may
//! release the callback port. A public task ID alone cannot submit a callback.
use super::*;
use crate::oauth::{Submission, CALLBACK_TIMEOUT, HANDOFF_APPROVAL_TIMEOUT};
use std::num::NonZeroU16;

pub(super) struct Handoff {
    browser: Session,
    instance: String,
    receiver: Option<Receiver>,
    deadline: Instant,
    closed: CancellationToken,
}

struct Receiver {
    port: NonZeroU16,
    proof: String,
    stage: Stage,
}

enum Stage {
    Verify { code: String, failures: u8 },
    Ready,
    Authorized,
    Submitting,
}

impl Drop for Handoff {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

impl Handoff {
    fn active(&self) -> bool {
        self.browser.active() && Instant::now() < self.deadline
    }

    fn awaiting_receiver(&self) -> bool {
        self.active() && self.receiver.is_none()
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Action {
    Start,
    Poll { task: Uuid, code: Option<String> },
    Cancel { task: Uuid },
}

fn expired() -> Response<Body> {
    response(StatusCode::GONE, "本次登录已失效，请重新登录")
}

impl Gateway {
    pub(super) async fn claim(
        &self,
        request: Request<Incoming>,
        session: Option<Session>,
    ) -> Response<Body> {
        #[derive(Deserialize)]
        struct Claim {
            task: Uuid,
            port: NonZeroU16,
        }
        if self.access == Access::Local
            || !request.headers().contains_key(header::ORIGIN)
            || !request.headers().contains_key("x-wingmate-host-id")
        {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        if request.headers().contains_key(header::COOKIE)
            && !session
                .as_ref()
                .is_some_and(|s| s.grant.kind == DeviceKind::Desktop)
        {
            return expired();
        }
        let Some(Claim { task, port }) = bounded(request.into_body(), 1024)
            .await
            .and_then(|body| serde_json::from_slice(&body).ok())
        else {
            return response(StatusCode::BAD_REQUEST, "登录请求无效");
        };
        // An anonymous request without a live task should not trigger a business status lookup.
        if !self
            .handoffs
            .lock()
            .unwrap()
            .get(&task)
            .is_some_and(Handoff::awaiting_receiver)
        {
            return expired();
        }
        let Ok(Some(state)) = self.snapshot().await else {
            return expired();
        };
        let mut jobs = self.handoffs.lock().unwrap();
        let Some(job) = jobs
            .get_mut(&task)
            .filter(|job| job.awaiting_receiver() && job.instance == state.instance)
        else {
            return expired();
        };
        let (proof, stage, reply) = match session {
            Some(session) if session.active() => (
                session.key,
                Stage::Ready,
                serde_json::json!({"instance":job.instance}),
            ),
            Some(_) => return expired(),
            None => {
                let code = generate_short_code();
                let permit = Uuid::new_v4().to_string();
                let reply =
                    serde_json::json!({"instance":job.instance,"code":code,"permit":permit});
                (digest(&permit), Stage::Verify { code, failures: 0 }, reply)
            }
        };
        job.receiver = Some(Receiver { port, proof, stage });
        json(reply)
    }

    fn start_handoff(&self, session: Session, instance: String) -> Response<Body> {
        let mut jobs = self.handoffs.lock().unwrap();
        if jobs
            .values()
            .any(|job| job.instance == instance && job.browser.key == session.key && job.active())
        {
            return response(StatusCode::CONFLICT, "此浏览器已有登录任务，请先完成或取消");
        }
        let task = Uuid::new_v4();
        let closed = CancellationToken::new();
        jobs.insert(
            task,
            Handoff {
                browser: session.clone(),
                instance,
                receiver: None,
                deadline: Instant::now() + HANDOFF_APPROVAL_TIMEOUT,
                closed: closed.clone(),
            },
        );
        let pending = Arc::clone(&self.handoffs);
        let shutdown = self.closed.clone();
        tokio::spawn(async move {
            // The browser can disappear without sending Cancel. Approval extends the deadline once.
            loop {
                let Some(deadline) = pending.lock().unwrap().get(&task).map(|job| job.deadline)
                else {
                    return;
                };
                tokio::select! {
                    _=closed.cancelled()=>return,
                    _=shutdown.cancelled()=>return,
                    _=session.ended()=>{},
                    _=tokio::time::sleep_until(deadline.into())=>{},
                }
                let mut jobs = pending.lock().unwrap();
                if jobs.get(&task).is_none_or(|job| !job.active()) {
                    jobs.remove(&task);
                    return;
                }
            }
        });
        json(serde_json::json!({"host":self.manager.host_id,"task":task}))
    }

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
            return self.start_handoff(session, state.instance);
        }
        let mut jobs = self.handoffs.lock().unwrap();
        match action {
            Action::Poll { task, code } => {
                let Some(job) = jobs
                    .get_mut(&task)
                    .filter(|job| job.active() && job.browser.key == session.key)
                else {
                    return expired();
                };
                let Some(receiver) = &mut job.receiver else {
                    return response(StatusCode::NO_CONTENT, "");
                };
                match &mut receiver.stage {
                    Stage::Ready => {}
                    Stage::Verify {
                        code: expected,
                        failures,
                    } => {
                        let Some(code) = code else {
                            return json(serde_json::json!({"verify":true}));
                        };
                        if !constant_time_eq(&code, expected) {
                            *failures += 1;
                            if *failures >= SHORT_CODE_MAX_FAILURES {
                                jobs.remove(&task);
                                return expired();
                            }
                            return json(serde_json::json!({"verify":true,"incorrect":true}));
                        }
                    }
                    _ => return expired(),
                }
                receiver.stage = Stage::Authorized;
                job.deadline = Instant::now() + CALLBACK_TIMEOUT;
                json(serde_json::json!({"port":receiver.port}))
            }
            Action::Cancel { task }
                if jobs
                    .get(&task)
                    .is_some_and(|job| job.browser.key == session.key) =>
            {
                jobs.remove(&task);
                response(StatusCode::NO_CONTENT, "")
            }
            _ => expired(),
        }
    }

    // The desktop waits on the same lifetime as the browser even after port delivery.
    pub(super) async fn watch_oauth(
        &self,
        request: Request<Incoming>,
        session: Option<Session>,
    ) -> Response<Body> {
        let (parts, body) = request.into_parts();
        if !parts.headers.contains_key(header::ORIGIN) {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let Some(task) = bounded(body, 64)
            .await
            .and_then(|b| Uuid::try_parse_ascii(&b).ok())
        else {
            return expired();
        };
        let Some(proof) = proof(&parts.headers, session.as_ref()) else {
            return expired();
        };
        let closed = {
            let jobs = self.handoffs.lock().unwrap();
            let Some(job) = jobs.get(&task).filter(|j| {
                j.active()
                    && j.receiver
                        .as_ref()
                        .is_some_and(|r| constant_time_eq(&r.proof, &proof))
            }) else {
                return expired();
            };
            job.closed.clone()
        };
        tokio::select! {
            _=closed.cancelled()=>expired(),
            _=tokio::time::sleep(Duration::from_secs(25))=>response(StatusCode::NO_CONTENT,""),
        }
    }

    pub(super) async fn oauth_callback(
        &self,
        request: Request<Incoming>,
        session: Option<Session>,
    ) -> Response<Body> {
        let (parts, body) = request.into_parts();
        if !parts.headers.contains_key(header::ORIGIN) {
            return response(StatusCode::FORBIDDEN, "不接受此来源的请求");
        }
        let Some(submission) = bounded(body, 16384)
            .await
            .and_then(|bytes| serde_json::from_slice::<Submission>(&bytes).ok())
        else {
            return response(StatusCode::BAD_REQUEST, "授权回调无效");
        };
        let mut closed = CancellationToken::new();
        let owner = if let Some(task) = submission.task {
            let mut jobs = self.handoffs.lock().unwrap();
            let job = jobs
                .get_mut(&task)
                .filter(|job| job.active() && job.instance == submission.instance);
            job.and_then(|job| {
                let receiver = job.receiver.as_mut()?;
                let key = proof(&parts.headers, session.as_ref())?;
                if receiver.port != submission.port
                    || !matches!(receiver.stage, Stage::Authorized)
                    || !constant_time_eq(&receiver.proof, &key)
                {
                    return None;
                }
                receiver.stage = Stage::Submitting;
                closed = job.closed.clone();
                Some(job.browser.clone())
            })
        } else {
            session.clone()
        };
        let Some(owner) = owner else {
            return response(StatusCode::UNAUTHORIZED, "授权已失效，请重新登录");
        };
        let reply = async {
            let Ok(Some(state)) = self.snapshot().await else {
                return response(StatusCode::SERVICE_UNAVAILABLE, "业务后台未就绪");
            };
            if submission.host_id != self.manager.host_id || state.instance != submission.instance {
                return response(StatusCode::CONFLICT, "主机或后台实例已变化，请重新登录");
            }
            let authority = format!("127.0.0.1:{}", submission.port);
            let desktop = session.as_ref().unwrap_or(&owner);
            tokio::select! {
                biased;
                _=closed.cancelled()=>expired(),
                _=owner.ended()=>expired(),
                _=desktop.ended()=>expired(),
                reply=self.upstream.callback(&state,&authority,submission.callback)=>reply,
            }
        }
        .await;
        if let Some(task) = submission.task {
            let mut jobs = self.handoffs.lock().unwrap();
            // Only a rejected input leaves DSH waiting. Never replay an uncertain exchange.
            if reply.status() == StatusCode::BAD_REQUEST {
                if let Some(receiver) = jobs.get_mut(&task).and_then(|job| job.receiver.as_mut()) {
                    receiver.stage = Stage::Authorized;
                }
            } else {
                jobs.remove(&task);
            }
        }
        reply
    }
}

fn proof(headers: &header::HeaderMap, session: Option<&Session>) -> Option<String> {
    if let Some(value) = headers.get(header::AUTHORIZATION) {
        return Some(digest(value.to_str().ok()?.strip_prefix("Bearer ")?));
    }
    session.map(|s| s.key.clone())
}
