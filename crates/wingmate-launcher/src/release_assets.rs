//! Official Wingmate release metadata, verification and streaming transfer.
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const ASSET: Option<&str> = match (
    cfg!(windows),
    cfg!(target_os = "linux"),
    cfg!(target_os = "macos"),
    cfg!(target_arch = "x86_64"),
    cfg!(target_arch = "aarch64"),
) {
    (true, _, _, true, _) => Some("wingmate-windows-x64.exe"),
    (_, true, _, true, _) => Some("wingmate-linux-x64"),
    (_, true, _, _, true) => Some("wingmate-linux-arm64"),
    (_, _, true, _, true) => Some("wingmate-macos-arm64.dmg"),
    _ => None,
};

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Asset {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

pub use semver::Version;

pub fn tag_version(tag: &str) -> Result<Version> {
    ensure!(tag.len() <= 64, "发行版本号过长");
    let version = Version::parse(tag.strip_prefix('v').context("发行标签缺少 v 前缀")?)?;
    ensure!(version.pre.is_empty(), "此更新入口仅支持正式版");
    Ok(version)
}

use sha2::{Digest, Sha256};
use std::{
    io::{ErrorKind, SeekFrom},
    path::Path,
    time::Duration,
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt},
};

const REPOSITORY: &str = "alphagauss/wingmate";

#[derive(Deserialize)]
pub struct Release {
    pub tag_name: String,
    pub assets: Vec<ReleaseAsset>,
}

#[derive(Deserialize)]
pub struct ReleaseAsset {
    pub name: String,
    pub size: u64,
    pub digest: Option<String>,
}

impl ReleaseAsset {
    pub fn verified_metadata(&self) -> Result<Asset> {
        let sha256 = self
            .digest
            .as_deref()
            .and_then(|value| value.strip_prefix("sha256:"))
            .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .context("官方资产没有有效的 SHA-256")?
            .to_ascii_lowercase();
        ensure!(
            (1..=512 * 1024 * 1024).contains(&self.size),
            "发行包大小超出支持范围"
        );
        Ok(Asset {
            name: self.name.clone(),
            size: self.size,
            sha256,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn official_asset_requires_size_and_sha256() {
        let mut asset = ReleaseAsset {
            name: "wingmate-windows-x64.exe".into(),
            size: 123,
            digest: Some(format!("sha256:{}", "A".repeat(64))),
        };
        assert_eq!(asset.verified_metadata().unwrap().sha256, "a".repeat(64));
        asset.size = 0;
        assert!(asset.verified_metadata().is_err());
        asset.size = 123;
        for digest in [None, Some("sha256:123".into())] {
            asset.digest = digest;
            assert!(asset.verified_metadata().is_err());
        }
    }

    #[test]
    fn update_tags_are_compared_as_stable_versions() {
        assert!(tag_version("v1.10.0").unwrap() > tag_version("v1.9.0").unwrap());
        assert!(tag_version("v1.10.0-rc.1").is_err());
    }
}

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent("wingmate-desktop")
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(45))
        .build()?)
}

pub async fn latest() -> Result<Release> {
    Ok(client()?
        .get(format!(
            "https://api.github.com/repos/{REPOSITORY}/releases/latest"
        ))
        .header("Accept", "application/vnd.github+json")
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

pub fn notes_url(tag: &str) -> String {
    format!("https://github.com/{REPOSITORY}/releases/tag/{tag}")
}

pub fn download_url(tag: &str, name: &str) -> String {
    format!("https://github.com/{REPOSITORY}/releases/download/{tag}/{name}")
}

pub async fn open_verified(path: &Path, asset: &Asset) -> Result<Option<File>> {
    let mut file = match File::open(path).await {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if file.metadata().await?.len() != asset.size {
        return Ok(None);
    }
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            if format!("{:x}", hash.finalize()) != asset.sha256 {
                return Ok(None);
            }
            file.seek(SeekFrom::Start(0)).await?;
            return Ok(Some(file));
        }
        hash.update(&buffer[..count]);
    }
}

pub async fn download(
    tag: &str,
    asset: &Asset,
    output: &mut (impl AsyncWrite + Unpin),
    mut report: impl FnMut(u64),
) -> Result<()> {
    let mut response = client()?
        .get(download_url(tag, &asset.name))
        .timeout(Duration::from_secs(900))
        .send()
        .await?
        .error_for_status()?;
    let mut size = 0u64;
    let mut hash = Sha256::new();
    while let Some(bytes) = response.chunk().await? {
        size += bytes.len() as u64;
        ensure!(size <= asset.size, "收到的发行包超过预期大小");
        hash.update(&bytes);
        output.write_all(&bytes).await?;
        report(size);
    }
    ensure!(
        size == asset.size && format!("{:x}", hash.finalize()) == asset.sha256,
        "发行包的大小或 SHA-256 校验失败"
    );
    output.flush().await?;
    Ok(())
}
