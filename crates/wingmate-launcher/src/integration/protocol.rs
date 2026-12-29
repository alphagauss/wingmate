//! Desktop-only, per-user registration. The URL contains public routing identifiers only.
#[cfg(not(target_os = "macos"))]
use anyhow::Context;
use anyhow::{ensure, Result};
use reqwest::Url;
use std::{fs, path::Path};
use uuid::Uuid;

pub struct Authorization {
    pub origin: String,
    pub host: Uuid,
    pub task: Uuid,
}

pub fn parse(link: &str) -> Option<Authorization> {
    if link.len() > 1024 {
        return None;
    }
    let url = Url::parse(link).ok()?;
    let mut params = url.query_pairs();
    let (name, origin) = params.next()?;
    if name != "origin" || params.next().is_some() {
        return None;
    }
    let origin = Url::parse(&origin).ok()?.origin().ascii_serialization();
    let (host, task) = url.path().strip_prefix('/')?.split_once('/')?;
    let host = Uuid::parse_str(host).ok()?;
    let task = Uuid::parse_str(task).ok()?;
    let mut expected = Url::parse(&format!("wingmate://authorize/{host}/{task}")).ok()?;
    expected.query_pairs_mut().append_pair("origin", &origin);
    if expected.as_str() != link
        || !origin.starts_with("https://") && !origin.starts_with("http://")
    {
        return None;
    }
    Some(Authorization { origin, host, task })
}

pub fn enabled(home: &Path) -> bool {
    !crate::IS_DEV && matches!(home.join("protocol-disabled").try_exists(), Ok(false))
}

pub fn restore(home: &Path) -> Result<()> {
    if enabled(home) {
        register(&super::executable()?, true)?;
    }
    Ok(())
}

pub fn configure(home: &Path, change: Option<bool>) -> Result<serde_json::Value> {
    ensure!(!crate::IS_DEV, "开发版不注册浏览器唤起协议");
    let marker = home.join("protocol-disabled");
    let active = change.unwrap_or_else(|| enabled(home));
    if change.is_some() {
        register(&super::executable()?, active)?;
    }
    match change {
        Some(false) => fs::write(marker, b"")?,
        Some(true) if marker.try_exists()? => fs::remove_file(marker)?,
        _ => {}
    }
    Ok(serde_json::json!({"enabled":active}))
}

#[cfg(windows)]
fn register(exe: &Path, active: bool) -> Result<()> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    register_in(&RegKey::predef(HKEY_CURRENT_USER), exe, active)
}

#[cfg(windows)]
fn register_in(user: &winreg::RegKey, exe: &Path, active: bool) -> Result<()> {
    const KEY: &str = r"Software\Classes\wingmate";
    const COMMAND: &str = r"shell\open\command";
    let command = format!(
        r#""{}" internal-authorize "%1""#,
        exe.to_str().context("发行入口路径无效")?
    );
    match user.open_subkey(KEY) {
        Ok(key) => {
            ensure!(
                key.get_value::<String, _>("WingmateOwner").as_deref().ok() == Some("Wingmate"),
                "wingmate 协议已由其他程序注册"
            );
            if !active {
                user.delete_subkey_all(KEY)?;
                return Ok(());
            }
            if key
                .open_subkey(COMMAND)
                .and_then(|k| k.get_value::<String, _>(""))
                .ok()
                .as_ref()
                == Some(&command)
                && key.get_value::<String, _>("URL Protocol").is_ok()
            {
                return Ok(());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if !active {
                return Ok(());
            }
        }
        Err(e) => return Err(e.into()),
    }
    let (key, _) = user.create_subkey(KEY)?;
    key.set_value("WingmateOwner", &"Wingmate")?;
    key.set_value("", &"URL:Wingmate")?;
    key.set_value("URL Protocol", &"")?;
    key.create_subkey(COMMAND)?.0.set_value("", &command)?;
    Ok(())
}

#[cfg(target_os = "linux")]
fn register(exe: &Path, active: bool) -> Result<()> {
    const ID: &str = "dev.wingmate.authorize.desktop";
    let dir = dirs::data_dir()
        .context("找不到应用目录")?
        .join("applications");
    let path = dir.join(ID);
    if !active {
        if path.try_exists()? {
            fs::remove_file(path)?;
        }
        return Ok(());
    }
    let command = super::login_startup::unix::quoted_executable(exe)?;
    let content=format!("[Desktop Entry]\nType=Application\nName=Wingmate\nNoDisplay=true\nExec={command} internal-authorize %u\nMimeType=x-scheme-handler/wingmate;\n");
    if fs::read_to_string(&path).ok().as_ref() != Some(&content) {
        fs::create_dir_all(dir)?;
        fs::write(&path, content)?;
    }
    let mime = "x-scheme-handler/wingmate";
    let current = std::process::Command::new("xdg-mime")
        .args(["query", "default", mime])
        .output()?;
    if String::from_utf8_lossy(&current.stdout).trim() != ID {
        ensure!(
            std::process::Command::new("xdg-mime")
                .args(["default", ID, mime])
                .status()?
                .success(),
            "注册浏览器唤起失败"
        );
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn register(exe: &Path, _active: bool) -> Result<()> {
    ensure!(
        crate::components::is_app_bundle_executable(exe),
        "请使用 Wingmate.app 打开"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn links_carry_only_an_origin_and_public_ids() {
        let host = Uuid::new_v4();
        let task = Uuid::new_v4();
        let link = format!("wingmate://authorize/{host}/{task}?origin=https%3A%2F%2Fexample.org");
        let request = parse(&link).unwrap();
        assert_eq!(request.host, host);
        assert_eq!(request.task, task);
        assert_eq!(request.origin, "https://example.org");
        for invalid in [
            link.replace("authorize", "open"),
            link.replace("https", "file"),
            link.replace("example.org", "u%40example.org"),
            format!("{link}&token=test"),
            format!("{link}%2Fapi"),
            format!("{link}#extra"),
        ] {
            assert!(parse(&invalid).is_none());
        }
    }

    #[cfg(windows)]
    #[test]
    fn protocol_moves_with_executable_and_respects_ownership() -> Result<()> {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        let user = RegKey::predef(HKEY_CURRENT_USER);
        let root = format!(r"Software\WingmateProtocolTest-{}", Uuid::new_v4());
        let (test, _) = user.create_subkey(&root)?;
        let exe = Path::new(r"C:\Wingmate Test\wingmate.exe");
        register_in(&test, Path::new("old.exe"), true)?;
        register_in(&test, exe, true)?;
        let command: String = test
            .open_subkey(r"Software\Classes\wingmate\shell\open\command")?
            .get_value("")?;
        assert_eq!(
            command,
            r#""C:\Wingmate Test\wingmate.exe" internal-authorize "%1""#
        );
        register_in(&test, exe, false)?;
        let key = r"Software\Classes\wingmate";
        assert!(test.open_subkey(key).is_err());
        test.create_subkey(key)?;
        assert!(register_in(&test, exe, false).is_err());
        assert!(test.open_subkey(key).is_ok());
        user.delete_subkey_all(root)?;
        Ok(())
    }
}
