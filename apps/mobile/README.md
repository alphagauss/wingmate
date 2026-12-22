# Wingmate Android

连接首页、扫码、地址输入、应用设置和本机引擎管理使用 Android 原生控件，动效节奏、曲线与系统减少动态效果适配遵循[UI 与动效约定](../../docs/ui-motion.md)，错误语义与最近错误呈现遵循[统一错误机制约定](../../docs/ui-errors.md)。连接前检查 Wingmate 网关标识和主机 ID，扫码配对与局域网密码登录均由原生一步完成设备绑定。手动输入启用了局域网密码的主机地址时，首次连接在原生密码框中完成登录。会话确认后在 Android WebView 打开 DSH 工作台。「我的主机」按主机 ID 保存已确认的地址和用户命名，连接时优先尝试局域网，其次具名和临时隧道，同类地址优先最近成功的一项。

远程工作台在设置的「当前主机」显示实际连接方式。打开「主机管理」后，顶部高亮卡片显示当前连接状态、实际地址、返回工作台与断开操作，并对主机发布的备用入口并发探测可达性，仅展示当前实际可达的其他入口（超过两条时默认折叠），持有有效主机设备密钥时直接显示「切换」并无感换取会话切入目标入口，旧版主机或授权失效时回退为「配对」。主机详情面板同样置顶展示可达入口（当前主机标注「切换」，未连接主机标注「连接」），不可达入口默认折叠在「暂不可达」分组中。

使用 Web 入口时，工作台在前台接收入口变化，切网或断线后并发检查同一主机已公告的其他入口（纯蜂窝网络下跳过局域网探测），并在有效期内自动换取目标入口会话完成故障转移或切回局域网。切换前会核验目标主机身份和会话。有输入草稿、文件选择或进行中的交互时，工作台保留原页面并提供手动切换按钮。退到后台会取消入口订阅和自动探测。SSH 保持用户选定的转发，可在主机列表中主动切换其他入口。

首页提供「搜索局域网」「扫码连接」「最近连接」。搜索先检查已保存的局域网地址，再按[网关端口顺序](../../crates/wingmate-service/README.md#web-入口)并发探测手机 Wi-Fi 或有线网络的实际 IPv4 子网。对于比 `/20` 更大的子网，探测覆盖手机地址所在的 `/20`，其他地址可扫码或手输。调试 APK 也会探测开发版端口。先在候选地址上探测默认端口，再探测备用端口。找到主机即显示并标明认证状态（已配对、密码登录或需配对），点选即可连接，搜索期间可以返回。点选局域网主机后，有效会话可直接进入；启用密码时在该行下方展开密码输入框，未设密码时在该行下方展开 6 位一次性配对码输入框，并同时提供扫码和粘贴链接入口。公网和已知地址可扫码或粘贴配对链接。

点按工作台的可拖动浮动按钮，从右侧滑入全屏应用设置。子页同样从右侧滑入。点顶部返回、按系统返回键或右滑，当前页向右滑出，逐级回到设置首页和原工作台。设置首页的「当前主机」显示远程主机名或「本机工作台」，点按打开「主机管理」页。「我的主机」展示全部已保存主机（包含当前已连接主机并标注「当前」状态），标题栏提供检查状态按钮，每台主机均提供更多按钮（并兼容长按）以在底部面板查看主机 ID、切换 Web/SSH 入口、重命名或移除主机。主机管理页同时提供搜索局域网、扫码、手输新地址、SSH 连接与打开已就绪的本机工作台；未连接时不显示顶部当前主机卡片。设置首页右上角可直接扫码。启动页的「我的主机」也进入主机管理页。断开或移除当前主机后停在「主机管理」页，由用户选择下一次连接，返回时显示启动页。断开保留配对与连接记录，主机上的服务和任务继续运行。验收范围见 [D2](../../ARCHITECTURE_PLAN.md#d2-android-全屏应用设置)和 [C2](../../ARCHITECTURE_PLAN.md#c2-android-远程版)。

应用设置管理 APK 语言、任务通知、系统权限、启动时连接上次主机及诊断。模型、Agent 预设、主题和插件由当前主机的 DSH 工作台管理。手机窄屏使用 DSH 工作台自带的全屏设置页。

两种 APK 默认启动到连接首页。纯远程版开启「启动时连接上次主机」后，只尝试最近使用的远程主机。本地版的「开 App 时自动启动」控制已安装的引擎是否随应用启动。「启动时连接上次主机（本机优先）」控制是否自动打开工作台，优先使用已就绪或正在自动启动的本机引擎，其余情况尝试最近使用的远程主机。两个开关默认关闭。连接或本机启动失败时留在首页。本地版首页在引擎就绪时提供「本机工作台」快捷入口，其余状态显示「本机引擎」管理入口。

从连接首页按系统返回退出后，再点桌面图标会重新应用启动设置。按 Home 或从最近任务切回会恢复原页面。启动时选择本机且引擎尚未就绪时，工作台启动页先显示「正在启动 DSH」，引擎就绪后在同一页显示「正在进入 DSH」。等待期间可按返回回到连接首页，引擎继续启动。

包体积和首包验证见 [Android 远程版记录](../../docs/records/2026-11-12-android-remote.md)及 [Android 本地版首包记录](../../docs/records/2026-11-12-android-local.md)。

## 应用更新

两种 APK 在「设置 → 关于 Wingmate」显示当前版本，并可手动检查 GitHub 最新正式版。选择「下载并安装」后显示 APK 大小、下载百分比和速度。应用只下载与自己包名对应的 APK，校验大小、SHA-256、版本和当前签名后交给 Android 安装器。

Android 8.0 及以上首次安装时需允许来自 Wingmate 的安装请求。确认覆盖安装后，可在安装器点「打开」或从桌面重新打开 Wingmate。安装会关闭应用，本地版正在运行的手机任务可能中断。两版的连接记录和应用数据沿用原包名保留。下载重试可复用应用专用缓存中的已校验 APK，安装后的下次检查会清理缓存。

当前连接服务器的版本和更新仍在工作台的「设置 → 后台服务」。使用方式见[主机更新](../../crates/wingmate-service/README.md#主机更新)。

## SSH 连接

两种 APK 都从连接首页或「切换主机」打开 SSH。填写服务器、端口和账户，可选择密码或通过系统文件选择器导入私钥。首次登录先核对服务器指纹，已信任的指纹变化时中止。也可填写 Wingmate 在目标账户下的可执行文件绝对路径。目标需支持 POSIX Shell 和本地 TCP 转发，手机通过目标账户的回环入口打开工作台。

SSH 配置可编辑和删除。导入的私钥、选择保存的密码或口令，以及网关会话由 Android Keystore 加密保护。删除配置一并移除其中保存的凭据，服务器指纹继续保留。网页和 SSH 统一按主机 ID 归入同一台主机。长按主机可选其他连接入口。切换、断开和关闭应用会释放该连接的转发，服务器继续运行。切网恢复复用当前网关会话，原会话失效时需要用户确认重新配对。

目标未安装 Wingmate 时可确认「安装并连接」。目前提供官方 Linux x64 单文件，使用 SFTP 传输并在远端校验后发布到 `~/.wingmate/downloads/wingmate-linux-x64`。手机使用应用私有缓存 `cacheDir/remote-install/wingmate-linux-x64`，同一个 APK 的服务器共用一份已校验的包。更新下载期间最多多占一份临时文件。每份上限 512 MiB，取消、失败或下次重试会回收手机上的半包。清除应用缓存后按需重新下载。[桌面安装流程](../desktop/README.md)

## 工作台要求

本地版和远程版打开工作台均要求系统当前使用的 **Android WebView 130 或更新版本**。SSH 工作台还使用 WebView 的独立配置功能隔离各连接的站点数据。如果 WebView 缺少所需能力，应用会在连接前提示更新。可在「设置 → 诊断」查看当前使用的 WebView 版本。连接首页和本机引擎管理使用原生界面，仍可打开。见 [WebView 130 真机验证](../../docs/records/2026-11-14-android-webview-130.md)及[滚动条适配](../../docs/runtime-maintenance.md#适配与升级记录)。

## 工程布局

Android 工程沿用 Gradle 默认源码集，应用 Kotlin 源码在 `android/app/src/main/kotlin/` 下按功能组织，包名由源码声明。应用设置使用原生界面，布局参考 [dsh-Go 设置页](https://github.com/ccch1mneyyy/dsh-Go/tree/be885805dd69c66926970140f7f9fd15167bbec8/app/lib/ui/settings)。设置和工作台共用 Activity，保留原 WebView 和会话状态，颜色跟随当前 DSH 工作台主题。

`android/remote-ssh/` 为两种构建提供 SSH、网关中继和远端发行包安装，使用 JVM 依赖。`android/local-agent/` 提供本地运行时的安装、进程和前台服务，只有本地版依赖该模块。本机引擎页提供安装、启动、停止、重启、日志及后台运行指引。运行就绪后，应用通过 DSH 的回环地址和登录令牌打开工作台。返回首页、关闭工作台和切换远程连接都不会停止本机进程。

本机引擎运行时可以在引擎设置中开启局域网分享。手机前台服务持有 [Wingmate 网关](../../crates/wingmate-service/README.md#局域网分享)，其他设备可搜索手机或扫码配对。网关转发到 DSH 回环入口，切网后更新分享地址，停止本机引擎时结束分享连接。上次启用的分享设置会在引擎重新就绪后恢复。

`android/phone-control/` 提供 Android 手机操控与共用的 MCP 工具定义，可以独立构建。本机 DSH 的 MCP 启动配置、套接字桥接和技能保存由 `local-agent` 接入。应用的本地版装配两个模块，纯远程版均不打包。

本机引擎的「存储」显示工作区和 DSH 数据在手机和 DSH 中的路径。启动时如缺少共享存储权限，应用先请求该权限。两处挂载均通过检查后才启动 DSH。

| 手机共享目录 | DSH 路径 | 内容 |
| --- | --- | --- |
| `Documents/Wingmate/workspace` | `/root/workspace` | 默认工作区在其下的 `deepseek-harness/default-workspace`，「添加工作区」也从这里打开。 |
| `Documents/Wingmate/.dsh` | `/root/.dsh` | DSH 会话、设置、技能和保存的凭据。有相应共享存储权限的其他应用也可访问。 |

覆盖更新或卸载重装后，启动引擎会继续使用这两个共享目录。旧版在应用私有目录中的 DSH 数据以及直接放在 `Documents/Wingmate` 下的工作区不会自动搬迁。换机或需要保留副本时，先停止本机引擎，再用能够显示隐藏目录的文件管理器完整复制 `workspace` 和 `.dsh`。恢复时先停机，再把副本放回表中对应位置。

首次安装从 APK 释放完整环境。之后在基础环境身份相同的情况下，只更新 DSH、Node 和应用管理的文件，保留 Linux 环境、Python 用户包、会话和工作区。基础环境不兼容时报告原因，保留现有目录。载荷构建和移植来源见 [Android 本地运行载荷](../../runtime/android/README.md)，真机验收范围见 [D1](../../ARCHITECTURE_PLAN.md#d1-android-本地运行版)。

本机 Agent 可直接调用 [随包 Ubuntu 命令](../../runtime/android/README.md#ubuntu-系统依赖)。

## 手机操控

Android 本地版的「设置 → 手机操控」默认关闭。启用后，本机 DSH 可通过 `phone` MCP 工具读取主屏的无障碍元素、打开应用、点按、滚动、输入文字和按返回键。打开应用和其他写操作在手机上单独确认。测试读屏的结果只显示在手机上，Agent 调用读屏时的文字和所请求的截图可能进入已配置模型的请求。

Android 11 及以上可用 `screen(image: true)` 请求当前应用的截图。遇到受保护内容、重叠窗口或系统拒绝截取时，工具返回可用的文字及原因。元素无法定位时可用 `tap_xy` 点按最近截图中的像素坐标。每张图只能用于一次已批准的坐标操作，批准后会重新核对画面。

让本机 Agent 把已跑通的操作整理成手机技能时，`save_skill` 会在手机上显示名称、用途和步骤。确认后，技能以 `phone-` 开头的名称加入本机 DSH 技能目录。使用时从技能列表选择它，Agent 按当前页面重新定位，每次操作仍由手机端确认。

「独立后台屏」要求 Android 14 或更新版本、已启动并授权的 Shizuku 13 或更新版本，以及 Wingmate 无障碍服务。在「设置 → 手机操控」可查看状态、授权 Shizuku 和关闭后台屏。Agent 使用 `open(background: true)` 打开应用，用 `screen(background: true)` 读屏，也可同时传入 `image: true` 请求截图。省略 `background` 或传 `false` 时操作主屏。后台屏不可用时，显式请求后台屏会返回原因，操作不会转到主屏。

主屏读屏编号以 `s` 开头，后台屏以 `b` 开头。`tap`、`tap_xy`、`scroll` 和 `type` 按编号定位显示屏。应用启动及写操作仍需手机端确认。在设置中关闭后台屏后，可以打开另一应用。关手机操控、停本机引擎、熄屏、撤销无障碍或 Shizuku 断开会释放后台屏。

在手机操控页进入 Android 无障碍设置开启 Wingmate 服务，返回后可核对连接状态并测试读屏。相机和系统通知权限集中在「通用 → 系统权限」。部分手机在打开应用时会额外显示 Android 系统确认，可直接在手机上处理。运行时切换手机操控会刷新本机工具列表。关闭功能、熄屏或撤销无障碍会取消待确认操作。手机侧桥接随本机引擎启停，通过同应用 UID 的本地套接字连接。

手机操控移植自 [dsh-Go 0a15d4c](https://github.com/ccch1mneyyy/dsh-Go/tree/0a15d4cea9ea9a6e8b670f7c60fa50323b39f2e7/app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/phone)，沿用本地版的 [AGPLv3 许可](../../runtime/android/LICENSE.dsh-go)。原生执行与浮层参考 dsh-Go 中源于 Phase 的实现，[Phase 的 MIT 声明](android/phone-control/src/main/assets/licenses/LICENSE.phase)随本地版 APK 提供。

## 开发与构建

安装 JDK 17、Android SDK Platform 36、Build Tools 36 和 Platform Tools，并配置 `JAVA_HOME`、`ANDROID_HOME`。本地版先运行 `pnpm runtime:android` 准备载荷，再安装 Android NDK 27.1.12297006，并为 Rust 工具链添加 `aarch64-linux-android` 目标以构建分享网关。连接手机后可分别用 `:app:installRemoteDebug` 和 `:app:installLocalDebug` 安装。

```powershell
.\apps\mobile\android\gradlew.bat -p apps/mobile/android :app:assembleRemoteRelease
.\apps\mobile\android\gradlew.bat -p apps/mobile/android :app:assembleLocalRelease
node --test apps/mobile/test/*.test.mjs
.\apps\mobile\android\gradlew.bat -p apps/mobile/android :app:testRemoteDebugUnitTest :app:testLocalDebugUnitTest :local-agent:testDebugUnitTest :phone-control:testDebugUnitTest :remote-ssh:testDebugUnitTest
```

Release 产物分别在 `android/app/build/outputs/apk/remote/release/` 和 `android/app/build/outputs/apk/local/release/`，用 Android SDK 的 `apksigner` 签名后可安装。远程版延用 `dev.wingmate.mobile`、`targetSdk 36`，APK 只包含 DEX 和资源。本地版使用 `dev.wingmate.mobile.local`、`targetSdk 28` 和 ARM64 原生库，可与远程版并装。连接历史、Cookie 与本机运行数据归各自包名所有。同一应用覆盖安装需要沿用签名。

本地 APK 的安装门槛是 Android 8.0（`minSdk 26`）和 ARM64。

Windows 上可从仓库根目录一键构建并正式签名远程版。脚本使用 Python 3 标准库，需由能解密签名密码的 Windows 用户运行。签名配置放在 `%USERPROFILE%\.android\wingmate-release\`，其中 `wingmate-android.p12` 是密钥库，`password.dpapi` 是由该账户加密的密码。

```powershell
python apps/mobile/build_remote_release.py
```

脚本实时显示 Gradle 任务、签名与校验进度，并统计耗时。校验通过后将 APK 写到 `outputs/android/wingmate-android-remote.apk`，再次成功运行会替换此文件。

本机测试包可以使用 Debug 构建生成的默认测试密钥。签名命令从仓库根目录运行。

```powershell
$releaseDir = 'apps/mobile/android/app/build/outputs/apk/remote/release'
$apkSigner = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0/apksigner.bat'
& $apkSigner sign --v4-signing-enabled false --ks "$env:USERPROFILE/.android/debug.keystore" --ks-key-alias androiddebugkey --ks-pass pass:android --out "$releaseDir/wingmate-android.apk" "$releaseDir/app-remote-release-unsigned.apk"
```

Android Gradle 复用配置和任务输出，Kotlin 使用增量编译。工作台桥接在已连接来源的主页面读取主题和 DSH 会话状态事件，并在打开通知时定位会话。升级 DSH 时检查最低支持的 WebView、主题属性、会话事件、侧栏定位和移动端设置样式。

Debug 构建的工作台可通过 ADB 转发 WebView DevTools 端口，检查前端异常和 WebSocket 状态。

## 上游来源

本地版的 [`local-agent`](android/local-agent/) 从 dsh-Go 移植了部分运行时安装、升级、解压和进程管理代码。移植代码沿用 AGPLv3，许可文本随本地版 APK 分发。纯远程版不编入这个模块。[上游提交](https://github.com/ccch1mneyyy/dsh-Go/tree/288234ae52fdfcfc2b0a0388763c371d0b09ea7d/app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/runtime) · [许可文本](../../runtime/android/LICENSE.dsh-go)

连接首页、配对和发现、移动端文案与样式、工作台桥接采用 Wingmate 的实现。早期 APK 的移植范围和来源见[远程版历史记录](../../docs/records/2026-11-12-android-remote.md)。

本地版将 `local-agent` 与应用代码作为一个 AGPLv3 组合程序分发。[GitHub Releases](https://github.com/alphagauss/wingmate/releases) 随本地 APK 提供对应版本的源码、构建脚本和补丁。载荷中独立软件包按各自的许可证提供声明和对应源码。[AGPLv3 第 5、6 条](https://www.gnu.org/licenses/agpl-3.0.html) · [随包组件源码说明](../../runtime/android/SOURCES.md)
