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
    fs as std_fs,
    io::{ErrorKind, SeekFrom},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    fs::{File, OpenOptions},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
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

pub fn part_path(directory: &Path, asset: &Asset) -> PathBuf {
    directory.join(format!("{}.{}.part", asset.name, &asset.sha256[..16]))
}

pub fn partial_bytes(directory: &Path, asset: &Asset) -> u64 {
    std_fs::metadata(part_path(directory, asset))
        .ok()
        .filter(|meta| meta.is_file() && meta.len() <= asset.size)
        .map_or(0, |meta| meta.len())
}

pub fn cleanup_parts(directory: &Path, asset_name: &str, keep: Option<&Path>) {
    let prefix = format!("{asset_name}.");
    let Ok(entries) = std_fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if keep.is_some_and(|kept| kept == path) {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with(&prefix) && name.ends_with(".part") {
            let _ = std_fs::remove_file(&path);
        }
    }
}

fn valid_content_range(
    header: Option<&reqwest::header::HeaderValue>,
    offset: u64,
    total: u64,
) -> bool {
    let Some(value) = header.and_then(|value| value.to_str().ok()) else {
        return false;
    };
    let Some(rest) = value.strip_prefix("bytes ") else {
        return false;
    };
    let Some((range, size)) = rest.split_once('/') else {
        return false;
    };
    let Some((start, end)) = range.split_once('-') else {
        return false;
    };
    let Ok(start) = start.parse::<u64>() else {
        return false;
    };
    let Ok(end) = end.parse::<u64>() else {
        return false;
    };
    let size_matches = size == "*" || size.parse::<u64>().ok() == Some(total);
    start == offset && end >= start && end < total && size_matches
}

async fn hash_prefix(file: &mut File, len: u64, hash: &mut Sha256) -> Result<()> {
    file.seek(SeekFrom::Start(0)).await?;
    let mut remaining = len;
    let mut buffer = vec![0; 128 * 1024];
    while remaining > 0 {
        let want = (remaining as usize).min(buffer.len());
        let count = file.read(&mut buffer[..want]).await?;
        ensure!(count > 0, "临时下载文件已变化");
        hash.update(&buffer[..count]);
        remaining -= count as u64;
    }
    Ok(())
}

pub async fn download_resumable(
    tag: &str,
    asset: &Asset,
    part_path: &Path,
    report: impl FnMut(u64),
) -> Result<()> {
    download_resumable_with_client(
        &client()?,
        &download_url(tag, &asset.name),
        asset,
        part_path,
        report,
    )
    .await
}

async fn download_resumable_with_client(
    client: &reqwest::Client,
    url: &str,
    asset: &Asset,
    part_path: &Path,
    mut report: impl FnMut(u64),
) -> Result<()> {
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(part_path)
        .await?;
    let mut offset = file.metadata().await?.len();
    if offset > asset.size {
        file.set_len(0).await?;
        offset = 0;
    }

    let mut hash = Sha256::new();
    let mut size = offset;

    if offset < asset.size {
        let mut request = client.get(url).timeout(Duration::from_secs(900));
        if offset > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
        }
        let mut response = request.send().await?;
        if offset > 0 && response.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            file.set_len(0).await?;
            file.seek(SeekFrom::Start(0)).await?;
            offset = 0;
            size = 0;
            response = client
                .get(url)
                .timeout(Duration::from_secs(900))
                .send()
                .await?;
        }
        let mut response = response.error_for_status()?;
        if offset > 0 && response.status() == reqwest::StatusCode::PARTIAL_CONTENT {
            ensure!(
                valid_content_range(
                    response.headers().get(reqwest::header::CONTENT_RANGE),
                    offset,
                    asset.size
                ),
                "服务器返回的续传范围无效"
            );
            hash_prefix(&mut file, offset, &mut hash).await?;
            report(offset);
        } else if offset > 0 {
            file.set_len(0).await?;
            file.seek(SeekFrom::Start(0)).await?;
            size = 0;
        }
        while let Some(bytes) = response.chunk().await? {
            size += bytes.len() as u64;
            if size > asset.size {
                drop(file);
                let _ = tokio::fs::remove_file(part_path).await;
                anyhow::bail!("收到的发行包超过预期大小");
            }
            hash.update(&bytes);
            file.write_all(&bytes).await?;
            report(size);
        }
    } else {
        hash_prefix(&mut file, offset, &mut hash).await?;
        report(offset);
    }

    file.flush().await?;
    file.sync_all().await?;
    ensure!(size == asset.size, "更新包下载中断，请重试以继续下载");
    if format!("{:x}", hash.finalize()) != asset.sha256 {
        drop(file);
        let _ = tokio::fs::remove_file(part_path).await;
        anyhow::bail!("发行包的大小或 SHA-256 校验失败");
    }
    Ok(())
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

    #[test]
    fn resumable_download_supports_range_resume_fallback_and_cleanup() -> Result<()> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        rt.block_on(async {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            use tokio::net::TcpListener;

            let body = b"0123456789abcdef-wingmate-resumable-payload".to_vec();
            let sha256 = format!("{:x}", Sha256::digest(&body));
            let asset = Asset {
                name: "wingmate-test.bin".into(),
                size: body.len() as u64,
                sha256,
            };

            let spawn_server = |body: Vec<u8>, support_range: bool| async move {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                tokio::spawn(async move {
                    if let Ok((mut socket, _)) = listener.accept().await {
                        let mut buf = vec![0u8; 4096];
                        let n = socket.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let range_start = req.lines().find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            if !k.eq_ignore_ascii_case("range") {
                                return None;
                            }
                            v.trim()
                                .strip_prefix("bytes=")?
                                .strip_suffix('-')?
                                .parse::<usize>()
                                .ok()
                        });
                        if let (true, Some(start)) = (support_range, range_start) {
                            let slice = &body[start..];
                            let header = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body.len() - 1,
                                body.len(),
                                slice.len()
                            );
                            let _ = socket.write_all(header.as_bytes()).await;
                            let _ = socket.write_all(slice).await;
                        } else {
                            let header = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                body.len()
                            );
                            let _ = socket.write_all(header.as_bytes()).await;
                            let _ = socket.write_all(&body).await;
                        }
                    }
                });
                format!("http://{addr}/asset")
            };

            let dir = tempfile::tempdir()?;
            let part = part_path(dir.path(), &asset);
            let stale = dir.path().join("wingmate-test.bin.0000000000000000.part");
            std_fs::write(&stale, b"stale")?;
            cleanup_parts(dir.path(), &asset.name, Some(&part));
            assert!(!stale.exists());

            let client = reqwest::Client::new();

            // 1. Resume with 206 Partial Content
            std_fs::write(&part, &body[..10])?;
            assert_eq!(partial_bytes(dir.path(), &asset), 10);
            let url = spawn_server(body.clone(), true).await;
            let mut progress = Vec::new();
            download_resumable_with_client(&client, &url, &asset, &part, |n| progress.push(n))
                .await?;
            assert_eq!(std_fs::read(&part)?, body);
            assert_eq!(progress.first(), Some(&10));
            assert_eq!(progress.last(), Some(&(body.len() as u64)));

            // 2. Already complete .part skips HTTP entirely
            download_resumable_with_client(
                &client,
                "http://127.0.0.1:1/unused",
                &asset,
                &part,
                |_| {},
            )
            .await?;

            // 3. Server ignores Range (200 OK fallback)
            std_fs::write(&part, b"corrupt-prefix")?;
            let url = spawn_server(body.clone(), false).await;
            download_resumable_with_client(&client, &url, &asset, &part, |_| {}).await?;
            assert_eq!(std_fs::read(&part)?, body);

            // 4. Corrupt .part with Range resume fails SHA-256 and deletes .part
            std_fs::write(&part, b"corrupt-10")?;
            let url = spawn_server(body.clone(), true).await;
            assert!(
                download_resumable_with_client(&client, &url, &asset, &part, |_| {})
                    .await
                    .is_err()
            );
            assert!(!part.exists());

            Ok::<_, anyhow::Error>(())
        })
    }
}
