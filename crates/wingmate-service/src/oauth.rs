//! Shared wire format and redirect allowlist. Both HTTP boundaries validate independently.
use hyper::{header, HeaderMap};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU16;
use std::time::Duration;
use uuid::Uuid;

pub const CALLBACK_PATH: &str = "/oauth/callback";
pub const HANDOFF_APPROVAL_TIMEOUT: Duration = Duration::from_secs(120);
pub const CALLBACK_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Serialize, Deserialize)]
pub struct Callback {
    pub code: String,
    pub state: String,
}

impl Callback {
    pub fn parse(query: Option<&str>) -> Option<Self> {
        serde_urlencoded::from_str::<Self>(query?)
            .ok()
            .filter(Self::valid)
    }
    pub(crate) fn valid(&self) -> bool {
        !self.code.is_empty() && !self.state.is_empty()
    }
}

#[derive(Serialize, Deserialize)]
pub struct Submission {
    pub host_id: Uuid,
    pub instance: String,
    pub port: NonZeroU16,
    pub callback: Callback,
    pub task: Option<Uuid>,
}

pub fn completion(headers: &HeaderMap) -> Option<header::HeaderValue> {
    let location = headers.get(header::LOCATION)?;
    (location.to_str().ok()?.split('?').next()
        == Some("https://platform.deepseek.com/dsh/authorized"))
    .then(|| location.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_platform_completion_redirects_are_forwarded() {
        let mut headers = HeaderMap::new();
        for url in [
            "https://platform.deepseek.com/dsh/authorized/other",
            "https://user@platform.deepseek.com/dsh/authorized",
            "https://example.org/dsh/authorized",
            "/dsh/authorized",
        ] {
            headers.insert(header::LOCATION, url.parse().unwrap());
            assert!(completion(&headers).is_none());
        }
        let valid = "https://platform.deepseek.com/dsh/authorized?result=ok";
        headers.insert(header::LOCATION, valid.parse().unwrap());
        assert_eq!(completion(&headers).unwrap(), valid);
    }
}
