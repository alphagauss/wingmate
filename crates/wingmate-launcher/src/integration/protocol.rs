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

pub use super::Status;

pub fn restore(home: &Path) -> Result<()> {
    if enabled(home) {
        registration(&super::executable()?, Some(true))?;
    }
    Ok(())
}

pub fn configure(home: &Path, change: Option<bool>) -> Result<Status> {
    ensure!(!crate::IS_DEV, "开发版不注册浏览器唤起协议");
    let marker = home.join("protocol-disabled");
    let (registered, current) = registration(&super::executable()?, change)?;
    match change {
        Some(false) => fs::write(&marker, b"")?,
        Some(true) if marker.try_exists()? => fs::remove_file(&marker)?,
        _ => {}
    }
    let allowed = enabled(home);
    Ok(Status {
        registered,
        enabled: allowed && current,
        needs_update: allowed && !current,
    })
}

#[cfg(windows)]
fn registration(exe: &Path, change: Option<bool>) -> Result<(bool, bool)> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    register_in(&RegKey::predef(HKEY_CURRENT_USER), exe, change)
}

#[cfg(windows)]
fn register_in(user: &winreg::RegKey, exe: &Path, change: Option<bool>) -> Result<(bool, bool)> {
    const KEY: &str = r"Software\Classes\wingmate";
    const COMMAND: &str = r"shell\open\command";
    const CHOICE: &str =
        r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\wingmate\UserChoice";
    let expected = format!(
        r#""{}" internal-authorize "%1""#,
        exe.to_str().context("发行入口路径无效")?
    );
    let key = super::optional(user.open_subkey(KEY))?;
    if let Some(key) = &key {
        if key.get_value::<String, _>("WingmateOwner").as_deref().ok() != Some("Wingmate") {
            ensure!(change != Some(true), "wingmate 协议已由其他程序注册");
            return Ok((false, false));
        }
    }
    if change == Some(false) {
        if key.is_some() {
            user.delete_subkey_all(KEY)?;
        }
        return Ok((false, false));
    }
    let matches = key.as_ref().is_some_and(|key| {
        key.open_subkey(COMMAND)
            .and_then(|k| k.get_value::<String, _>(""))
            .ok()
            .as_ref()
            == Some(&expected)
            && key.get_value::<String, _>("URL Protocol").is_ok()
    });
    let selected = super::optional(
        user.open_subkey(CHOICE)
            .and_then(|k| k.get_value::<String, _>("ProgId")),
    )?
    .is_none_or(|id| id.eq_ignore_ascii_case("wingmate"));
    if matches || change.is_none() {
        return Ok((key.is_some(), matches && selected));
    }
    let (key, _) = user.create_subkey(KEY)?;
    key.set_value("WingmateOwner", &"Wingmate")?;
    key.set_value("", &"URL:Wingmate")?;
    key.set_value("URL Protocol", &"")?;
    key.create_subkey(COMMAND)?.0.set_value("", &expected)?;
    Ok((true, selected))
}

#[cfg(target_os = "linux")]
fn registration(exe: &Path, change: Option<bool>) -> Result<(bool, bool)> {
    let dir = dirs::data_dir()
        .context("找不到应用目录")?
        .join("applications");
    let path = dir.join(DESKTOP_ID);
    let command = super::login_startup::unix::quoted_executable(exe)?;
    let content=format!("[Desktop Entry]\nType=Application\nName=Wingmate\nNoDisplay=true\nExec={command} internal-authorize %u\nMimeType={MIME};\n");
    let file = super::optional(fs::read_to_string(&path))?;
    if change == Some(false) {
        let config = dirs::config_dir().context("找不到用户配置目录")?;
        let mut lists = vec![
            config.join("mimeapps.list"),
            dir.join("mimeapps.list"),
            dir.join("defaults.list"),
        ];
        if let Ok(desktops) = std::env::var("XDG_CURRENT_DESKTOP") {
            for desktop in desktops
                .split(':')
                .filter(|name| !name.is_empty() && !name.contains('/'))
            {
                let name = format!("{}-mimeapps.list", desktop.to_ascii_lowercase());
                lists.extend([config.join(&name), dir.join(name)]);
            }
        }
        for file in lists {
            if let Some(old) = super::optional(fs::read_to_string(&file))? {
                let cleaned = remove_association(&old);
                if old != cleaned {
                    let temp = tempfile::NamedTempFile::new_in(file.parent().unwrap())?;
                    fs::write(temp.path(), cleaned)?;
                    temp.persist(file)?;
                }
            }
        }
        super::optional(fs::remove_file(path))?;
        return Ok((false, false));
    }
    let query = || -> Result<String> {
        let reply = std::process::Command::new("xdg-mime")
            .args(["query", "default", MIME])
            .output()?;
        ensure!(reply.status.success(), "无法读取浏览器唤起设置");
        Ok(String::from_utf8_lossy(&reply.stdout).trim().to_owned())
    };
    let current = query()?;
    let matches = file.as_ref() == Some(&content);
    if change.is_none() || matches && current == DESKTOP_ID {
        return Ok((file.is_some(), matches && current == DESKTOP_ID));
    }
    if !matches {
        fs::create_dir_all(&dir)?;
        fs::write(path, content)?;
    }
    if current.is_empty() {
        ensure!(
            std::process::Command::new("xdg-mime")
                .args(["default", DESKTOP_ID, MIME])
                .status()?
                .success(),
            "注册浏览器唤起失败"
        );
    }
    Ok((true, query()? == DESKTOP_ID))
}

#[cfg(any(target_os = "linux", test))]
const DESKTOP_ID: &str = "dev.wingmate.authorize.desktop";
#[cfg(any(target_os = "linux", test))]
const MIME: &str = "x-scheme-handler/wingmate";

#[cfg(any(target_os = "linux", test))]
fn remove_association(text: &str) -> String {
    let mut result = String::new();
    let mut associations = false;
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            associations = matches!(trimmed, "[Default Applications]" | "[Added Associations]");
        }
        if let Some((key, items)) = trimmed
            .split_once('=')
            .filter(|(key, _)| associations && key.trim() == MIME)
        {
            let ids = items.split(';').map(str::trim).filter(|id| !id.is_empty());
            if ids.clone().any(|id| id == DESKTOP_ID) {
                let rest = ids.filter(|id| *id != DESKTOP_ID).collect::<Vec<_>>();
                if !rest.is_empty() {
                    result.push_str(&format!("{key}={};\n", rest.join(";")));
                }
                continue;
            }
        }
        result.push_str(line);
    }
    result
}

#[cfg(target_os = "macos")]
fn registration(exe: &Path, change: Option<bool>) -> Result<(bool, bool)> {
    if !crate::components::is_app_bundle_executable(exe) {
        ensure!(change != Some(true), "请使用 Wingmate.app 打开");
        return Ok((false, false));
    }
    let info = plist::Value::from_file(exe.parent().unwrap().join("../Info.plist"))?;
    let declared = info
        .as_dictionary()
        .and_then(|info| info.get("CFBundleURLTypes"))
        .and_then(plist::Value::as_array)
        .is_some_and(|types| {
            types.iter().any(|entry| {
                entry
                    .as_dictionary()
                    .and_then(|entry| entry.get("CFBundleURLSchemes"))
                    .and_then(plist::Value::as_array)
                    .is_some_and(|schemes| {
                        schemes.iter().any(|v| v.as_string() == Some("wingmate"))
                    })
            })
        });
    Ok((declared, declared))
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

    #[test]
    fn remove_only_wingmate_associations() {
        let before=format!("[Default Applications]\n{MIME}=other.desktop;{DESKTOP_ID};\ntext/plain={DESKTOP_ID};\n[Added Associations]\n{MIME}={DESKTOP_ID};\n[Removed Associations]\n{MIME}={DESKTOP_ID};\n");
        let after=format!("[Default Applications]\n{MIME}=other.desktop;\ntext/plain={DESKTOP_ID};\n[Added Associations]\n[Removed Associations]\n{MIME}={DESKTOP_ID};\n");
        assert_eq!(remove_association(&before), after);
        assert_eq!(remove_association(&after), after);
    }

    #[cfg(windows)]
    #[test]
    fn protocol_moves_with_executable_and_respects_ownership() -> Result<()> {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        let user = RegKey::predef(HKEY_CURRENT_USER);
        let root = format!(r"Software\WingmateProtocolTest-{}", Uuid::new_v4());
        let (test, _) = user.create_subkey(&root)?;
        let exe = Path::new(r"C:\Wingmate Test\wingmate.exe");
        assert_eq!(register_in(&test, exe, None)?, (false, false));
        register_in(&test, Path::new("old.exe"), Some(true))?;
        assert_eq!(register_in(&test, exe, None)?, (true, false));
        register_in(&test, exe, Some(true))?;
        assert_eq!(register_in(&test, exe, None)?, (true, true));
        let command: String = test
            .open_subkey(r"Software\Classes\wingmate\shell\open\command")?
            .get_value("")?;
        assert_eq!(
            command,
            r#""C:\Wingmate Test\wingmate.exe" internal-authorize "%1""#
        );
        let choice =
            r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\wingmate\UserChoice";
        test.create_subkey(choice)?
            .0
            .set_value("ProgId", &"other")?;
        assert_eq!(register_in(&test, exe, None)?, (true, false));
        register_in(&test, exe, Some(false))?;
        assert_eq!(register_in(&test, exe, None)?, (false, false));
        let key = r"Software\Classes\wingmate";
        assert!(test.open_subkey(key).is_err());
        test.create_subkey(key)?;
        assert!(register_in(&test, exe, Some(true)).is_err());
        register_in(&test, exe, Some(false))?;
        assert!(test.open_subkey(key).is_ok());
        user.delete_subkey_all(root)?;
        Ok(())
    }
}
