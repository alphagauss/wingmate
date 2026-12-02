//! Official Wingmate release metadata, verification and streaming transfer.
use anyhow::{ensure, Context, Result};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};

pub const MANIFEST_NAME: &str = "wingmate-update.json";
pub const MANIFEST_LIMIT: u64 = 16 * 1024;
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

#[derive(Deserialize)]
struct Envelope {
    manifest: String,
    signature: String,
}

#[derive(Deserialize)]
struct Manifest {
    version: String,
    assets: Vec<Asset>,
}

pub use semver::Version;

pub fn tag_version(tag: &str) -> Result<Version> {
    ensure!(tag.len() <= 64, "发行版本号过长");
    let version = Version::parse(tag.strip_prefix('v').context("发行标签缺少 v 前缀")?)?;
    ensure!(version.pre.is_empty(), "此更新入口仅支持正式版");
    Ok(version)
}

pub fn has_public_key() -> bool {
    public_key().is_ok()
}

fn public_key() -> Result<VerifyingKey> {
    let key = option_env!("WINGMATE_UPDATE_PUBLIC_KEY")
        .filter(|key| !key.is_empty())
        .context("此构建没有配置主机更新签名公钥")?;
    Ok(VerifyingKey::from_bytes(&decode_hex(key)?)?)
}

fn decode_hex<const N: usize>(value: &str) -> Result<[u8; N]> {
    ensure!(
        value.len() == N * 2 && value.bytes().all(|b| b.is_ascii_hexdigit()),
        "更新签名数据格式无效"
    );
    let mut bytes = [0; N];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)?;
    }
    Ok(bytes)
}

pub fn verify_manifest(envelope: &str, tag: &str, name: &str) -> Result<Asset> {
    verify(envelope, tag, name, &public_key()?)
}

fn verify(envelope: &str, tag: &str, name: &str, key: &VerifyingKey) -> Result<Asset> {
    ensure!(envelope.len() as u64 <= MANIFEST_LIMIT, "更新清单过大");
    tag_version(tag)?;
    let envelope: Envelope = serde_json::from_str(envelope)?;
    let signature = Signature::from_bytes(&decode_hex(&envelope.signature)?);
    key.verify_strict(envelope.manifest.as_bytes(), &signature)
        .context("更新清单签名无效")?;
    let manifest: Manifest = serde_json::from_str(&envelope.manifest)?;
    ensure!(manifest.version == tag, "更新清单的版本与发行标签不一致");
    let mut matches = manifest
        .assets
        .into_iter()
        .filter(|asset| asset.name == name);
    let asset = matches
        .next()
        .context("签名清单缺少适用于当前平台的发行包")?;
    ensure!(matches.next().is_none(), "更新清单包含重复的发行包");
    ensure!(
        (1..=512 * 1024 * 1024).contains(&asset.size),
        "发行包大小超出支持范围"
    );
    decode_hex::<32>(&asset.sha256)?;
    Ok(asset)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn signed_manifest_binds_tag_asset_size_and_digest() {
        let signer = SigningKey::from_bytes(&[7; 32]);
        let asset = Asset {
            name: "wingmate-windows-x64.exe".into(),
            size: 123,
            sha256: "a".repeat(64),
        };
        let manifest = serde_json::json!({"version":"v1.10.0", "assets":[asset]}).to_string();
        let signature: String = signer
            .sign(manifest.as_bytes())
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let envelope =
            serde_json::json!({ "manifest": manifest, "signature": signature }).to_string();
        let key = signer.verifying_key();
        assert_eq!(
            verify(&envelope, "v1.10.0", &asset.name, &key).unwrap(),
            asset
        );
        assert!(verify(&envelope, "v1.9.0", &asset.name, &key).is_err());
        assert!(verify(&envelope, "v1.10.0", "another.exe", &key).is_err());
        assert!(verify(
            &envelope.replace("123", "124"),
            "v1.10.0",
            &asset.name,
            &key
        )
        .is_err());
        assert!(tag_version("v1.10.0").unwrap() > tag_version("v1.9.0").unwrap());
        assert!(tag_version("v1.10.0-rc.1").is_err());
    }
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
