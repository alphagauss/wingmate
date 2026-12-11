use super::{json, response, Body, Session};
use crate::{network, tunnel};
use hyper::{Response, StatusCode};
use serde_json::json;
use std::time::Duration;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct LanRoute {
    pub origin: String,
    pub interface_kind: network::Kind,
    pub interface_name: String,
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(super) struct Routes {
    pub lan: Vec<LanRoute>,
    pub tunnel: Option<(tunnel::Mode, String)>,
}

#[derive(Clone)]
pub(super) struct Catalog(watch::Sender<(Uuid, Routes)>);

impl Catalog {
    pub fn new() -> Self {
        Self(watch::channel((Uuid::new_v4(), Routes::default())).0)
    }

    pub fn update(&self, update: impl FnOnce(&mut Routes)) {
        self.0.send_if_modified(|(version, routes)| {
            let previous = routes.clone();
            update(routes);
            if *routes == previous {
                return false;
            }
            *version = Uuid::new_v4();
            true
        });
    }

    pub async fn poll(
        &self,
        host_id: Uuid,
        query: Option<&str>,
        session: &Session,
        closed: &CancellationToken,
    ) -> Response<Body> {
        let since = match query {
            None => None,
            Some(query) => match query
                .strip_prefix("since=")
                .and_then(|v| v.parse::<Uuid>().ok())
            {
                Some(version) => Some(version),
                None => return response(StatusCode::BAD_REQUEST, "入口版本无效"),
            },
        };
        let mut changes = self.0.subscribe();
        if Some(changes.borrow_and_update().0) == since {
            tokio::select! {
                biased;
                _ = session.ended() => return response(StatusCode::UNAUTHORIZED, "配对会话已失效"),
                _ = closed.cancelled() => return response(StatusCode::SERVICE_UNAVAILABLE, "分享入口已关闭"),
                _ = changes.changed() => {},
                _ = tokio::time::sleep(Duration::from_secs(55)) => return response(StatusCode::NO_CONTENT, ""),
            }
        }
        let snapshot = changes.borrow();
        let (version, routes) = &*snapshot;
        let mut entries: Vec<_> = routes
            .lan
            .iter()
            .map(|route| {
                let mut entry = json!({
                    "kind": "lan",
                    "origin": route.origin,
                    "interface_kind": route.interface_kind,
                });
                if !route.interface_name.is_empty() {
                    entry["interface_name"] = json!(route.interface_name);
                }
                entry
            })
            .collect();
        if let Some((mode, origin)) = &routes.tunnel {
            entries.push(json!({"kind":mode, "origin":origin}));
        }
        json(json!({"host_id":host_id, "version":version, "routes":entries}))
    }
}
