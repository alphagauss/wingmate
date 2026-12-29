# 桌面程序

负责桌面客户端与原生界面。资源准备、版本协调和命令注册交由[无 GUI 发行入口](../crates/wingmate-launcher/README.md)，后台所有权交由 [服务模块](../crates/wingmate-service/README.md)，窗口只消费服务能力；跨模块使用预期见 [项目约定](../docs/product.md)。

## 用户操作与权限边界

- 用户能区分关闭窗口、停止后台和重启后台。后两者会影响正在运行的任务，不能把关闭窗口隐式转换为停止。
- 启停或旧运行目录回收期间，窗口可以立即关闭，桌面进程会等这些操作结束再退出，避免重启或回收停在中间状态。
- 连接暂时中断不应立即刷新或销毁用户正在编辑的页面，也不能据此直接重启后台。
- 本机工作台通过[本机 Web 网关](../crates/wingmate-service/README.md#本机-web)打开。桌面桥接绑定主 WebView、网关来源和当前业务实例，用于本机窗口、系统目录（含添加工作区时的原生文件夹选择弹窗）和发行管理等能力。
- 当前 DSH 工作台直接请求新窗口打开普通 HTTP 或 HTTPS 链接时，Wingmate 校验协议且不含内嵌凭据后直接交给系统默认浏览器，并做短窗口频率限制（3 秒内最多 3 次）以防连续弹窗。DeepSeek 登录授权地址不计入频率限制，直接交给浏览器；登录使用的临时隐藏窗口只转交该授权地址，授权回调和凭据由 DSH 后台处理。
- 「设置 → 后台服务」从已验证的工作台请求停止、重启或更新，并绑定后台实例。普通重启和网关调用同一个 DSH 重启操作。检测到待切换组件时，本机的「重启并更新」通过发行入口执行。首页的启动、重试和组件切换使用独立的本地页面权限。
- 打开桌面时，管理服务或 DSH 运行包的指纹变化会在首页列出待更新组件。用户可继续使用或重启并更新。后台更新请求绑定当时的管理服务与业务实例；更新流程由[发行入口](../crates/wingmate-launcher/README.md)执行。
- 同一版本可以同时打开多个桌面窗口。发行版「重启并更新」在后台就绪后正常关闭同一管理目录下的旧窗口，再打开一个窗口。打开新版入口遇到桌面文件占用时，使用首页的更新卡片。只更新桌面时，正在运行的任务继续运行。关窗前的失败会在原窗口显示，重开请求失败可单独重试。关窗后的错误记录在管理目录的 `desktop-update.log`。
- 远程工作台使用独立 WebView，连接浮层由主窗口内单独的本地 WebView 承载。远程页面经当前主机的网关管理其后台；桌面允许当前远程工作台返回本机和申请临时 DeepSeek 授权回调。备用入口订阅与切换由原生宿主处理，连接策略见[桌面前端](../apps/desktop/README.md)。本机命令注册、系统目录与窗口权限只授予本地应用和经验证的本机工作台。
- SSH、WSL、局域网和公网共用客户端临时回环监听。登录使用当前工作台会话向[目标网关](../crates/wingmate-service/README.md#本机-web)交回授权结果，凭据由该主机的 DSH 保存。关闭工作台、切换连接、取消或超时会释放监听。旧版主机需要更新网关和随包 DSH 适配。
- 本机工作台的详情页可发起网页、SSH、WSL 连接和局域网搜索，也可操作共用的连接记录。桌面宿主复核来源和业务实例。查看、保存和停用本机局域网密码在标题栏连接浮窗的「局域网」页签执行。
- 正式版桌面默认允许浏览器用 `wingmate://authorize` 唤起应用，可在本机「设置 → 后台服务」关闭。Windows 和 Linux 由用户级入口转交给独立桌面进程，移动文件后重新启动以更新路径。macOS 由应用包声明协议，关闭时忽略唤起请求。开发版和无 GUI 入口不注册。
- 从远程网页唤起时，桌面先显示目标地址，请用户确认凭据保存位置。对已保存的同主机入口复用配对会话，主机身份变化则停止。未配对时按[一次性授权交接](../crates/wingmate-service/README.md#本机-web)核对，不保存主机或设备密钥。原浏览器标签页继续完成授权。未安装时可从登录窗口下载 Wingmate。
- Windows、macOS 及支持 XDG Autostart 的 Linux 桌面可在发行版的「设置 → 后台服务」为当前用户注册登录启动，默认关闭。登录时调用 Wingmate 的 `start`，由发行入口选择随包工具。请将可执行文件放在固定位置，移动后可从设置重新注册。
- Windows、macOS 和 Linux 的发行版可在「设置 → 后台服务」启用 `wingmate` 和 `dsh` 终端命令，默认关闭。移动 Wingmate 或切换运行包后，可在设置中重新注册。启动器和 PATH 的行为见[终端命令注册](../crates/wingmate-launcher/README.md#终端命令注册)。
- 后台和管理命令通过独立发行入口在没有窗口或 GUI 依赖时工作，界面层不复制一套后台生命周期策略。

自有界面的范围见 [桌面前端](../apps/desktop/README.md)。

开发窗口的原生标题和自绘标题栏均显示「Wingmate · 开发版」。WebView 数据保存在开发后台管理目录下，避免与发行窗口共用本机 Web 登录状态。后台与 DSH 数据的隔离见 [服务模块](../crates/wingmate-service/README.md#数据与管理边界)。

## 窗口启动与恢复

同一管理目录下，第一个打开的桌面窗口使用固定 ID `main`。关闭时保存窗口位置、尺寸和最大化状态，下次打开主窗口时恢复。主窗口打开期间再次启动会得到独立的临时窗口，按默认布局打开。主窗口关闭后，下次启动可以接任，已打开的临时窗口继续使用各自的 ID。

默认尺寸采用 [DSH 桌面配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/apps/desktop/src/main.ts#L269-L273)，默认 1280 × 820 DIP，最小 520 × 600 DIP。启动时按显示器工作区校正位置和大小。原显示器不可用时改用主显示器的默认定位，工作区太小时允许缩小到默认最小尺寸以下。

窗口走默认定位时优先居中。如果中心位置与同一管理目录下已打开窗口的左上角太接近，按 32 DIP 向右下层叠，到工作区边缘后检查其余候选位置。候选位置用尽时居中。窗口坐标只在运行期间登记，最小化的窗口不占位置，临时窗口的布局不用于恢复。异常退出留下的登记在下次启动时清理。

## 桌面标题栏

Windows 和 macOS 的首页与工作台共用 40 DIP 的 Web 顶栏，右侧「远程连接」入口左侧提供深浅主题切换按钮（深色主题下显示浅色图标，浅色主题下显示深色图标，点击直接切换并同步工作台与浮层）。首页初次打开跟随系统，返回首页时沿用本窗口上次收到的 DSH 明暗主题选择。Windows 使用 [DSH 桌面布局](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/client/ui-layout/README.zh.md#窗口-chrome-座) 的顶栏避让和主题颜色。窗口按钮参考 [Electron Windows 窗口按钮](https://github.com/electron/electron/blob/v44.7.0/shell/browser/ui/views/win_caption_button.cc)，拖动和双击使用 WebView2 的拖动区域。

macOS 在 Web 顶栏就绪后启用 `Overlay`，保留原生红黄绿按钮，并为它们和工作台内容留出空间。Linux 使用 GTK HeaderBar，沿用系统主题、标题栏手势和窗口按钮布局。当系统仅配置关闭按钮时，Wingmate 在关闭按钮同侧补上最小化和最大化，便于在只提供关闭按钮的桌面会话中操作窗口。各平台的标题栏都提供同一个「远程连接」入口。Linux 子 WebView 使用 GTK Overlay，使远程工作台填充连接栏以下的区域，连接浮层可以覆盖当前工作台。

Windows 首次打开时隐藏系统标题栏。页面导航时维持窗口样式，若新页面 5 秒内没有挂载 Web 顶栏，Windows 恢复系统标题栏，macOS 将原生标题栏移回内容上方。窗口操作权限仅授予桌面窗口的首页和已验证的工作台来源。

## 品牌与桌面图标

[品牌母版](icons/logo.svg)使用透明底蓝鲸。[桌面图标](icons/icon.svg)沿用同一鲸形，蓝色圆角底板为不同壁纸上的白鲸提供稳定对比，底板外保持透明。

Windows 桌面程序与[外层发行入口](../crates/wingmate-launcher/README.md)共用 `icon.ico`。Linux 窗口由 Tauri 加载 `icon.png`。macOS 另提供按系统图标规范留出安全边距的[macOS 图标](icons/icon-macos.svg)，应用包使用 `icon.icns`，非应用包兜底启动时由桌面进程加载 `icon-macos.png` 设置 Dock 图标。

更新轮廓或对齐时同步三份 SVG 和 Android 首页、矢量前景。用 `pnpm tauri icon src-tauri/icons/icon.svg --output <临时目录>` 生成 `icon.ico` 和 `icon.png`，用 `pnpm tauri icon src-tauri/icons/icon-macos.svg --output <临时目录>` 生成 `icon.icns` 和 `icon-macos.png`（取输出中的 `icon.png`）。Android 旧版系统图标取 `icon.svg` 生成目录中各密度下的 `ic_launcher.png`。
