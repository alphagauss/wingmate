//! The browser starts DSH sign-in only after the desktop has bound a loopback port.
//! A task ID can be seen by a protocol handler. It never authorizes a callback.
use super::*;
use std::num::NonZeroU16;

pub(super) struct Handoff {
    browser: Session,
    instance: String,
    created: Instant,
    stage: Stage,
}

enum Stage {
    Waiting,
    Paired(NonZeroU16),
    Verify {
        port: NonZeroU16,
        code: String,
        permit: String,
        failures: u8,
    },
    Authorized {
        port: NonZeroU16,
        permit: String,
    },
}

impl Handoff {
    fn active(&self) -> bool {
        let seconds = if matches!(self.stage, Stage::Authorized { .. }) {
            600
        } else {
            120
        };
        self.browser.active() && self.created.elapsed() < Duration::from_secs(seconds)
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Action {
    Start,
    Poll {
        task: Uuid,
        code: Option<String>,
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

fn expired() -> Response<Body> {
    response(StatusCode::GONE, "本次登录已失效，请重新登录")
}

impl Gateway {
    pub(super) async fn claim(&self, request: Request<Incoming>) -> Response<Body> {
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
        let Some(Claim { task, port }) = bounded(request.into_body(), 1024)
            .await
            .and_then(|body| serde_json::from_slice(&body).ok())
        else {
            return response(StatusCode::BAD_REQUEST, "登录请求无效");
        };
        let mut jobs = self.handoffs.lock().unwrap();
        let Some(job) = jobs
            .get_mut(&task)
            .filter(|job| job.active() && matches!(job.stage, Stage::Waiting))
        else {
            return expired();
        };
        let code = generate_short_code();
        let permit = Uuid::new_v4().to_string();
        let reply = json(serde_json::json!({"instance":job.instance,"code":code,"permit":permit}));
        job.stage = Stage::Verify {
            port,
            code,
            permit: digest(&permit),
            failures: 0,
        };
        reply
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
            let mut jobs = self.handoffs.lock().unwrap();
            jobs.retain(|_, job| job.active() && job.browser.key != session.key);
            let task = Uuid::new_v4();
            jobs.insert(
                task,
                Handoff {
                    browser: session,
                    instance: state.instance,
                    created: Instant::now(),
                    stage: Stage::Waiting,
                },
            );
            return json(serde_json::json!({"host":self.manager.host_id,"task":task}));
        }
        let mut jobs = self.handoffs.lock().unwrap();
        jobs.retain(|_, job| job.active());
        match action {
            Action::Connect {
                task,
                port,
                instance,
            } if session.grant.kind == DeviceKind::Desktop => {
                let Some(job) = jobs
                    .get_mut(&task)
                    .filter(|job| job.instance == instance && matches!(job.stage, Stage::Waiting))
                else {
                    return expired();
                };
                job.stage = Stage::Paired(port);
                response(StatusCode::NO_CONTENT, "")
            }
            Action::Poll { task, code } => {
                let Some(job) = jobs
                    .get_mut(&task)
                    .filter(|job| job.browser.key == session.key)
                else {
                    return expired();
                };
                let port = match &mut job.stage {
                    Stage::Waiting => return response(StatusCode::NO_CONTENT, ""),
                    Stage::Paired(port) => {
                        let port = *port;
                        jobs.remove(&task);
                        port
                    }
                    Stage::Verify {
                        port,
                        code: expected,
                        permit,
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
                        let port = *port;
                        job.stage = Stage::Authorized {
                            port,
                            permit: std::mem::take(permit),
                        };
                        job.created = Instant::now();
                        port
                    }
                    Stage::Authorized { .. } => return expired(),
                };
                json(serde_json::json!({"port":port}))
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

    fn consume(
        &self,
        task: Uuid,
        permit: &str,
        instance: &str,
        port: NonZeroU16,
    ) -> Option<Session> {
        let mut jobs = self.handoffs.lock().unwrap();
        let job = jobs.get(&task)?;
        let Stage::Authorized {
            port: expected,
            permit: hash,
        } = &job.stage
        else {
            return None;
        };
        if job.active()
            && job.instance == instance
            && *expected == port
            && constant_time_eq(&digest(permit), hash)
        {
            return jobs.remove(&task).map(|job| job.browser);
        }
        None
    }

    pub(super) async fn oauth_callback(
        &self,
        request: Request<Incoming>,
        session: Option<Session>,
    ) -> Response<Body> {
        #[derive(Deserialize)]
        struct Submission {
            host_id: Uuid,
            instance: String,
            port: NonZeroU16,
            callback: proxy::Callback,
            task: Option<Uuid>,
        }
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
        let session = match submission.task {
            Some(task) => parts
                .headers
                .get(header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok()?.strip_prefix("Bearer "))
                .and_then(|permit| {
                    self.consume(task, permit, &submission.instance, submission.port)
                }),
            None => session,
        };
        let Some(session) = session else {
            return response(StatusCode::UNAUTHORIZED, "授权已失效，请重新登录");
        };
        let Ok(Some(state)) = self.snapshot().await else {
            return response(StatusCode::SERVICE_UNAVAILABLE, "业务后台未就绪");
        };
        if submission.host_id != self.manager.host_id || state.instance != submission.instance {
            return response(StatusCode::CONFLICT, "主机或后台实例已变化，请重新登录");
        }
        // The browser port identifies the expected Host only. Never dial a supplied address.
        let authority = format!("127.0.0.1:{}", submission.port);
        tokio::select! {
            biased;
            _ = session.ended() => response(StatusCode::UNAUTHORIZED, "连接已撤销或过期"),
            reply = self.upstream.callback(&state, &authority, submission.callback) => reply,
        }
    }
}
