use crate::{engine, gateway, host, network};
use anyhow::{Context, Result};
use jni::{
    objects::{JObject, JString},
    sys::jstring,
    JNIEnv,
};
use serde::Deserialize;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};

pub(super) struct Host {
    pub name: String,
    pub business: engine::Snapshot,
    pub interfaces: Mutex<Vec<network::Interface>>,
}

struct Gateway {
    manager: Arc<host::Manager>,
    control: Arc<gateway::Control>,
    _runtime: tokio::runtime::Runtime,
}

static GATEWAY: Mutex<Option<Gateway>> = Mutex::new(None);

#[derive(Deserialize)]
struct Start {
    home: PathBuf,
    name: String,
    login_url: String,
    interfaces: Vec<network::Interface>,
}

fn execute(request: &str) -> Result<gateway::ShareStatus> {
    let command: serde_json::Value = serde_json::from_str(request)?;
    let mut current = GATEWAY.lock().unwrap();
    match command.get("action").and_then(serde_json::Value::as_str) {
        Some("start") => {
            let start: Start = serde_json::from_value(command)?;
            let login = reqwest::Url::parse(&start.login_url)?;
            anyhow::ensure!(
                login.scheme() == "http"
                    && login.host_str() == Some("127.0.0.1")
                    && login.port().is_some(),
                "无效的本机工作台地址"
            );
            current.take();
            let manager = Arc::new(host::Manager::for_android(
                start.home,
                Host {
                    name: start.name,
                    interfaces: Mutex::new(start.interfaces),
                    business: engine::Snapshot {
                        product: "wingmate".into(),
                        protocol: 2,
                        instance: uuid::Uuid::new_v4().to_string(),
                        runtime: "android".into(),
                        runtime_revision: None,
                        dsh_home: None,
                        agents_home: None,
                        pid: std::process::id(),
                        engine_pid: None,
                        phase: "running".into(),
                        url: Some(start.login_url),
                        error: None,
                    },
                },
            )?);
            let (control, runtime) = gateway::Control::new(manager.clone(), host::WEB_PORTS)?;
            *current = Some(Gateway {
                manager,
                control,
                _runtime: runtime,
            });
        }
        Some("networks") => {
            let gateway = current.as_ref().context("本机引擎未就绪")?;
            let interfaces = command.get("interfaces").context("缺少网络接口")?;
            gateway
                .manager
                .update_networks(serde_json::from_value(interfaces.clone())?);
        }
        _ => {
            let gateway = current.as_ref().context("本机引擎未就绪")?;
            return gateway.control.call(serde_json::from_value(command)?);
        }
    }
    current
        .as_ref()
        .unwrap()
        .control
        .call(gateway::Command::Status)
}

#[no_mangle]
extern "system" fn Java_dev_wingmate_mobile_runtime_LocalShare_nativeCall(
    mut env: JNIEnv<'_>,
    _object: JObject<'_>,
    request: JString<'_>,
) -> jstring {
    let result = (|| -> Result<_> {
        let request: String = env.get_string(&request)?.into();
        execute(&request)
    })();
    let result = match result {
        Ok(status) => serde_json::json!({"status": status}),
        Err(error) => serde_json::json!({"error": format!("{error:#}")}),
    };
    env.new_string(result.to_string())
        .map_or(std::ptr::null_mut(), JString::into_raw)
}

#[no_mangle]
extern "system" fn Java_dev_wingmate_mobile_runtime_LocalShare_nativeClose(
    _env: JNIEnv<'_>,
    _object: JObject<'_>,
) {
    GATEWAY.lock().unwrap().take();
}
