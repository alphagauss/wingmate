//! 不链接 GUI 的发行、引导和命令入口。
#![cfg_attr(windows, windows_subsystem = "windows")]
use anyhow::{bail, Result};
use wingmate_launcher::{
    integration, management,
    service::{self, ShareCommand, TunnelMode},
};
fn main() {
    #[cfg(windows)]
    if std::env::args_os().len() > 1 {
        unsafe {
            windows_sys::Win32::System::Console::AttachConsole(u32::MAX);
        }
    }
    // A launcher may itself have been invoked by a desktop client.
    std::env::remove_var("WINGMATE_LAUNCHER");
    std::env::remove_var("WINGMATE_AUTHORIZE");
    if let Err(error) = run() {
        eprintln!("{error:#}");
        std::process::exit(1);
    }
}
fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let command = args.next();
    let remaining: Vec<_> = args.collect();
    let max = match command.as_deref() {
        Some("logs") => 3,
        #[cfg(feature = "desktop")]
        Some("internal-authorize") => 1,
        Some("install" | "internal-restart") => 2,
        Some(
            "commands" | "login-startup" | "restart" | "share-enable" | "share-revoke"
            | "tunnel-configure" | "tunnel-start" | "tunnel-pair" | "connect-info",
        ) => 1,
        _ => 0,
    };
    anyhow::ensure!(remaining.len() <= max, "命令参数过多");
    let mut args = remaining.into_iter();
    if matches!(command.as_deref(), Some("--help" | "-h")) {
        println!("用法: wingmate [命令]\n\n无参数         打开桌面\ninstall [--shell <powershell|sh|fish>] 为当前用户注册 wingmate，按需输出当前终端的 PATH 更新脚本\nstart          准备运行内容并启动业务后台\nstatus         查看业务后台状态\nstop           停止业务后台，保留管理服务\nrestart        重启业务后台并切换变更的服务和运行内容\nservice-status 查看管理服务状态\nservice-start  启动管理服务\nservice-stop   业务停止后退出管理服务\nservice-restart 业务停止后切换管理服务版本\nshare-status   查看 Web 入口及配对状态\nshare-enable [IPv4] 开启局域网分享\nshare-disable  关闭局域网分享\nshare-pair     生成局域网配对链接\nshare-pair-local 生成本机浏览器配对链接\nshare-revoke <设备 ID> 撤销已配对设备\ncommands [on|off] 注册或撤销终端命令\nlogin-startup [on|off] 设置登录启动\n-h, --help     显示帮助");
        println!("--version      显示 Wingmate 版本\nuninstall      撤销 wingmate 命令注册，保留 dsh\nconnect-info [--pair] 输出本机网关 JSON，按需生成一次性配对链接\ndoctor         检查 Node.js、管理目录、管理服务及网关\nlogs [host|service] [--tail <行数>] 查看管理服务或业务后台的最近日志");
        println!("restart --force-toolchain 在 Windows 结束占用随包工具的进程后更新");
        println!("\n局域网密码\nshare-password-set 从标准输入读取密码\nshare-password-disable 停用密码登录\n\n公网隧道\ntunnel-configure <域名> 从标准输入读取 Tunnel Token 并保存具名配置\ntunnel-start <quick|named> 启动或切换公网隧道\ntunnel-status  查看公网隧道状态\ntunnel-stop    关闭公网隧道\ntunnel-pair [5m|24h] 生成公网配对链接\ntunnel-revoke-invite 撤销未使用的具名隧道邀请");
        return Ok(());
    }
    if command.as_deref() == Some("--version") {
        println!("wingmate {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if command.as_deref() == Some("uninstall") {
        let status = integration::dsh_command::uninstall()?;
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    let home = wingmate_launcher::directory()?;
    let share = match command.as_deref() {
        Some("share-status") => Some(ShareCommand::Status),
        Some("share-enable") => Some(ShareCommand::Enable {
            address: args.next().map(|value| value.parse()).transpose()?,
        }),
        Some("share-disable") => Some(ShareCommand::Disable),
        Some("share-pair") => Some(ShareCommand::Pair),
        Some("share-pair-local") => Some(ShareCommand::PairLocal),
        Some("share-password-set") => {
            use std::io::{self, BufRead, Read};
            let mut password = String::new();
            io::stdin().lock().take(260).read_line(&mut password)?;
            if password.ends_with('\n') {
                password.pop();
                if password.ends_with('\r') {
                    password.pop();
                }
            }
            Some(ShareCommand::LanPasswordSet {
                password,
                recoverable: false,
            })
        }
        Some("share-password-disable") => Some(ShareCommand::LanPasswordDisable),
        Some("share-revoke") => Some(ShareCommand::Revoke {
            device_id: args
                .next()
                .ok_or_else(|| anyhow::anyhow!("缺少设备 ID"))?
                .parse()?,
        }),
        Some("tunnel-status") => Some(ShareCommand::Status),
        Some("tunnel-configure") => {
            use std::io::{self, BufRead, Read};
            let hostname = args.next().ok_or_else(|| anyhow::anyhow!("缺少公网域名"))?;
            let mut token = String::new();
            io::stdin().lock().take(4097).read_line(&mut token)?;
            anyhow::ensure!(token.len() <= 3500, "Tunnel Token 太长");
            Some(ShareCommand::TunnelConfigure {
                hostname,
                token: Some(token),
            })
        }
        Some("tunnel-start") => Some(ShareCommand::TunnelStart {
            mode: match args.next().as_deref() {
                Some("quick") => TunnelMode::Quick,
                Some("named") => TunnelMode::Named,
                _ => bail!("隧道模式应为 quick 或 named"),
            },
        }),
        Some("tunnel-stop") => Some(ShareCommand::TunnelStop),
        Some("tunnel-pair") => Some(ShareCommand::TunnelPair {
            long_lived: match args.next().as_deref() {
                None | Some("5m") => false,
                Some("24h") => true,
                _ => bail!("邀请有效期应为 5m 或 24h"),
            },
        }),
        Some("tunnel-revoke-invite") => Some(ShareCommand::TunnelRevoke),
        _ => None,
    };
    if let Some(command) = share {
        let mut status = service::share(&home, &command)?;
        status.pairings.clear();
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    if matches!(
        command.as_deref(),
        Some("internal-start" | "internal-restart")
    ) {
        use service::{BootstrapEvent, BootstrapProgress};
        let emit = |event| println!("{}", serde_json::to_string(&event).unwrap());
        let report = |progress| match progress {
            BootstrapProgress::Stage(stage) => emit(BootstrapEvent::Stage(stage)),
            BootstrapProgress::Extract(percent) => emit(BootstrapEvent::ExtractProgress(percent)),
        };
        let ready =
            |state: &service::Snapshot| emit(BootstrapEvent::Ready(Box::new(state.clone())));
        let result = if command.as_deref() == Some("internal-start") {
            service::start_with_progress(&home, report, ready)
        } else {
            let target = args
                .next()
                .map(|value| serde_json::from_str::<Option<service::RestartTarget>>(&value))
                .transpose()?
                .flatten();
            let force = args.next();
            let approved = force
                .as_deref()
                .filter(|value| *value != "--force-toolchain")
                .map(serde_json::from_str::<Vec<service::ToolchainProcess>>)
                .transpose()?;
            let approval = match (force.as_deref(), approved.as_deref()) {
                (Some("--force-toolchain"), _) => service::ToolchainApproval::All,
                (_, Some(list)) => service::ToolchainApproval::Listed(list),
                _ => service::ToolchainApproval::None,
            };
            service::restart_with_toolchain_approval(
                &home,
                target.as_ref(),
                approval,
                report,
                ready,
            )
        };
        if let Err(error) = result {
            if let Some(busy) = error.downcast_ref::<service::ToolchainBusy>() {
                emit(BootstrapEvent::ToolchainBusy(busy.clone()));
            }
            return Err(error);
        }
        return Ok(());
    }
    let value = match command.as_deref() {
        Some("internal-host-update") => return wingmate_launcher::run_host_update(&home),
        Some("internal-apply-host-update") => return wingmate_launcher::apply_host_update(&home),
        Some("internal-activate-host-update") => {
            return wingmate_launcher::activate_host_update(&home)
        }
        #[cfg(feature = "desktop")]
        Some("internal-authorize") => {
            let link = args.next().unwrap_or_default();
            anyhow::ensure!(
                integration::protocol::enabled(&home)
                    && integration::protocol::parse(&link).is_some(),
                "未启用浏览器唤起或链接无效"
            );
            std::env::set_var("WINGMATE_AUTHORIZE", link);
            return wingmate_launcher::open_desktop(&home);
        }
        #[cfg(feature = "desktop")]
        Some("internal-reopen-desktop") => return wingmate_launcher::reopen_desktop(&home),
        Some("install") => {
            let refresh = match (args.next().as_deref(), args.next().as_deref()) {
                (None, None) => None,
                (Some("--shell"), Some(shell)) => {
                    Some(integration::dsh_command::shell_path_update(shell)?)
                }
                _ => bail!("用法：wingmate install [--shell <powershell|sh|fish>]"),
            };
            let status = integration::dsh_command::install(&home)?;
            if let Some(refresh) = refresh {
                println!("{refresh}");
                return Ok(());
            }
            serde_json::to_value(status)?
        }
        Some("connect-info") => management::connect_info(
            &home,
            match args.next().as_deref() {
                None => false,
                Some("--pair") => true,
                _ => bail!("用法：wingmate connect-info [--pair]"),
            },
        )?,
        Some("doctor") => management::doctor(&home),
        Some("logs") => return management::logs(&home, args),
        Some("start") => public_state(Some(service::start(&home)?)),
        Some("status") => public_state(service::status(&home)?),
        Some("stop") => {
            service::stop(&home)?;
            public_state(None)
        }
        Some("restart") => {
            let approval = match args.next().as_deref() {
                None => service::ToolchainApproval::None,
                Some("--force-toolchain") => service::ToolchainApproval::All,
                _ => bail!("用法：wingmate restart [--force-toolchain]"),
            };
            public_state(Some(service::restart_with_toolchain_approval(
                &home,
                None,
                approval,
                |_| {},
                |_| {},
            )?))
        }
        Some("service-status") => match service::host_status(&home)? {
            Some(mut state) => {
                if let Some(business) = &mut state.business {
                    sanitize(business);
                }
                serde_json::to_value(state)?
            }
            None => serde_json::json!({"phase":"stopped"}),
        },
        Some("service-start") => {
            service::start_host(&home)?;
            serde_json::json!({"phase":"running"})
        }
        Some("service-stop") => {
            service::shutdown(&home)?;
            serde_json::json!({"phase":"stopped"})
        }
        Some("service-restart") => {
            service::restart_host(&home)?;
            serde_json::json!({"phase":"running"})
        }
        Some("commands") => {
            let enabled = setting(args.next())?;
            let state = if enabled == Some(false) {
                None
            } else {
                service::status(&home)?
            };
            serde_json::to_value(integration::dsh_command::configure(&home, state, enabled)?)?
        }
        Some("login-startup") => serde_json::to_value(integration::login_startup::configure(
            setting(args.next())?,
        )?)?,
        None => {
            #[cfg(feature = "desktop")]
            {
                return wingmate_launcher::open_desktop(&home);
            }
            #[cfg(not(feature = "desktop"))]
            bail!("此构建不包含桌面，请使用 wingmate --help 查看命令");
        }
        Some(_) => bail!("未知命令，请使用 wingmate --help"),
    };
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}
fn setting(value: Option<String>) -> Result<Option<bool>> {
    match value.as_deref() {
        None => Ok(None),
        Some("on") => Ok(Some(true)),
        Some("off") => Ok(Some(false)),
        _ => bail!("参数应为 on 或 off"),
    }
}
fn sanitize(state: &mut service::Snapshot) {
    state.url = state
        .url
        .as_ref()
        .and_then(|url| reqwest::Url::parse(url).ok())
        .map(|url| url.origin().ascii_serialization());
}
fn public_state(state: Option<service::Snapshot>) -> serde_json::Value {
    match state {
        None => serde_json::json!({"phase":"stopped"}),
        Some(mut state) => {
            sanitize(&mut state);
            serde_json::to_value(state).unwrap()
        }
    }
}
