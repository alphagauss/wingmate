# Wingmate

Wingmate 是一个面向个人使用的 DeepSeek Harness（DSH）发行版。可以在自己的电脑或服务器上运行 Agent，再用浏览器、另一台电脑或 Android 手机接着做任务。

## 亮点

- **单文件交付**。桌面组件、DSH 和 Node.js 工具装在一个可执行文件里，首次启动可以离线准备本机后台。
- **自带远程访问**。可以用桌面端连接别的 Wingmate 主机，也可以把这台电脑的 DSH 工作台分享给自己的其他设备。支持局域网配对和 Cloudflare 公网隧道。[连接方式](crates/wingmate-service/README.md#web-入口)
- **关窗口，任务照跑**。后台独立运行，可以在界面或命令行查看状态、启动、停止和重启 DSH。服务器可用命令行启动后台。
- **Android 有两种版本**。两种版本都能通过网页地址或 SSH 连接 Wingmate 主机，也能通过 SSH 安装 Linux x64 发行包。本地版还可在 ARM64 手机上直接运行 DSH Agent。[Android 连接与构建](apps/mobile/README.md)
- **支持 DSH 和 Codex**。可以在工作台侧栏切换，原来的任务会继续运行。[Codex 接入说明](bundled-plugins/wingmate-backends/README.md)

项目以个人使用为主，不接受 Pull Request（PR）。欢迎按适用许可证 fork 后自行二次开发。

## 使用

> **Wingmate 0.x 仍处于开发初期，各版本之间不保证兼容。** 升级遇到兼容性问题时，可能需要先停止旧版后台，备份并清理默认管理目录 `~/.wingmate`，再重新安装。[数据存放位置](crates/wingmate-service/README.md#数据与管理边界)

发行目标为 Windows、macOS 和 Linux。请选择与系统和处理器架构对应的构建。Node.js、npm 和 pnpm 随发行版提供。桌面构建在 Windows 需要 WebView2，macOS 使用系统 WebKit，Linux 需要 WebKitGTK 4.1 及对应桌面运行库。无 GUI 构建不链接 Tauri 或 WebView。Zstd 解压库已内嵌。各平台系统依赖见 [Tauri 前提条件](https://v2.tauri.app/start/prerequisites/)。

Linux 上，DSH 在 XDG 文档目录下创建 `deepseek-harness/default-workspace`。最小系统或 WSL 没有启用 Documents，或缺少 `xdg-user-dir` 时，Wingmate 会使用用户家目录下的 `Documents`。

Linux x64 和 ARM64 发行均在 Ubuntu 24.04 上构建。赋予执行权限后，直接运行 `./wingmate-linux-x64` 或 `./wingmate-linux-arm64` 打开桌面。在服务器上，使用 `./wingmate-linux-x64 start` 或 `./wingmate-linux-arm64 start` 启动后台。

Word、PowerPoint 及部分扩展格式使用随包提供的 [File Viewer 侧栏预览](bundled-plugins/wingmate-file-viewer/README.md)，发行包已移除 LibreOffice 引擎。能力范围与相对原版的取舍见[运行时维护指南](docs/runtime-maintenance.md#去重与精简取舍)。

侧栏底部可在 DSH 和 Codex 间切换工作台，切换后原后端的任务继续运行。打开侧栏「插件 → 内置插件配置」可查看 Wingmate 的插件卡片，并在「Wingmate 执行后端」检查 Codex 连接。安装方式和能力范围见[执行后端插件](bundled-plugins/wingmate-backends/README.md)。

成品可单独复制运行，Windows 为 `target/release/wingmate.exe`，macOS 和 Linux 为 `target/release/wingmate`。打开桌面，在左下角账号菜单进入「设置 → 后台服务」，可查看、停止或重启 DSH，也可为当前用户启用 `wingmate` 和 `dsh` 终端命令。停止或重启 DSH 会中断运行任务。后台停止后管理服务继续存在，可在 Wingmate 首页或 CLI 再次启动。`service-stop` 仅在业务已停止后退出管理服务，`service-restart` 显式切换管理服务组件。

在浏览器或桌面工作台的「设置 → 后台服务 → Wingmate 版本」可检查当前主机的正式版更新。覆盖范围和首次部署要求见[主机更新](crates/wingmate-service/README.md#主机更新)。

在 Windows 标题栏点「连接」可粘贴另一台主机的链接，或复制供本机浏览器使用的配对链接。开启局域网访问后，还可分享局域网配对链接和二维码。详细分享设置位于「插件 → 内置插件配置 → Wingmate 后台服务」。见[桌面连接面板](apps/desktop/README.md)和 [Web 入口](crates/wingmate-service/README.md#web-入口)。

将发行文件放在固定位置，用完整或相对路径执行 `install`，为当前用户注册 `wingmate` 命令。安装时可以保持后台停止。要在安装成功后立即更新当前终端的 PATH，在 PowerShell 或 Bash/Zsh 中运行对应的命令。

```powershell
& ./target/release/wingmate.exe install --shell powershell | Invoke-Expression
```

```sh
wingmate_refresh=$(./target/release/wingmate install --shell sh) && eval "$wingmate_refresh"
```

用 `wingmate --help` 或 `wingmate -h` 查看后台管理命令。服务器可执行 `wingmate start` 启动业务，或执行 `wingmate service-start` 准备运行内容并只启动管理服务。需要 `dsh` 命令时，业务运行后可执行 `wingmate commands on`。`wingmate commands off` 可在后台停止时撤销注册。见[终端命令注册](crates/wingmate-launcher/README.md#终端命令注册)。

桌面和管理服务都从受管副本运行，外层可执行文件可在没有引导命令执行时替换，已有任务继续。打开新版先连接现有服务和业务，选择「重启并更新」或执行 `wingmate restart` 可切换待更新组件。管理服务也可在业务停止后通过 `service-restart` 单独切换。不提供旧后台协议迁移，请在使用此架构前显式停止旧版后台。数据位置见[服务模块](crates/wingmate-service/README.md)，组件规则见[运行时维护指南](docs/runtime-maintenance.md#释放与复用)。

## 开发入口

在目标平台和架构上使用同架构的 Node/npm、Rust 和 pnpm。开发准备与发行构建均只需本机 Node 与[随包 Node](runtime/locks/node.json) 使用相同的主版本，DSH 运行统一使用锁定的随包 Node（满足 `^24.22.3 || >=26.13.1`）。准备开发与发行运行包时需要 `curl` 和可解包目标 Node 发行档的 `tar`，构建桌面时另需平台 Tauri 构建工具。本地发行和验收规则见[运行时维护指南](docs/runtime-maintenance.md#打包范围与所有权)。

```powershell
pnpm install --frozen-lockfile
pnpm test
```

提交代码前执行[格式化流程](scripts/README.md#提交前格式化)。

日常开发按变更范围执行静态检查和相关自动化测试，通过即可结束验证。确需运行应用验证，或排查复杂问题需要运行时证据时，用 `pnpm dev` 启动开发版。开发目录和停机步骤见[本地开发与构建](docs/runtime-debugging.md#本地开发与构建)。

遇到明确的发行版问题或需要验收发行产物时，使用以下命令。本地构建无 GUI 版可用 `pnpm build --headless`。

```powershell
pnpm build
pnpm test:smoke
```

macOS 的 `pnpm build` 会在完整发行入口编译后自动生成 `.app` 和 `.dmg`；产物位置与单独打包命令见[打包范围与所有权](docs/runtime-maintenance.md#打包范围与所有权)。

验证范围见[验证约定](scripts/README.md)。测试专用目录按[收尾步骤](docs/runtime-debugging.md#收尾)清理。

在 GitHub Actions 构建试用包或发布 Windows x64、Linux x64 与 ARM64 单文件、macOS ARM64 DMG 及 Android APK，见[自动打包与发布](docs/runtime-maintenance.md#自动打包与发布)。

## 文档与模块

- [AGENTS.md](AGENTS.md)：按任务选择文档及维护文档的约定。
- [项目约定](docs/product.md)：产品边界、当前选择与未来方向。
- [临时架构与实施方案](ARCHITECTURE_PLAN.md)：已确定的多内核、远程和多端设计，模块归属及待实施任务；完成后迁移约定并移除。
- [运行时维护指南](docs/runtime-maintenance.md)：DSH 获取、升级、精简取舍、适配和插件集成。

| 模块 | 责任 |
| --- | --- |
| [src-tauri](src-tauri/README.md) | 桌面宿主与用户操作入口 |
| [wingmate-launcher](crates/wingmate-launcher/README.md) | 无 GUI 发行入口、资源释放、版本协调与命令注册 |
| [wingmate-service](crates/wingmate-service/README.md) | 独立管理服务与业务生命周期 |
| [apps/desktop](apps/desktop/README.md) | 自有桌面界面 |
| [runtime](runtime/README.md) | 发行运行内容 |
| [bundled-plugins](bundled-plugins/README.md) | 随包插件源码 |
| [plugins](plugins/README.md) | 独立插件开发与本地验证入口 |
| [upstream](upstream/README.md) | 外部源码与参考项目 |

[apps](apps/README.md)、[crates](crates/README.md)、[packages](packages/README.md) 分别承载前端应用、Rust 库和实际需要共享的前端/JavaScript 包。

## 上游项目与许可

Wingmate 是独立维护的社区发行版。Wingmate 自有代码默认采用 [MIT 许可证](LICENSE)。移植代码、按其他许可证发布的组合产物和随包依赖适用各自的许可条款。

- **DeepSeek Harness** 提供 Agent、Web 工作台和插件生态，所用版本采用 MIT 许可。[项目](https://github.com/deepseek-ai/deepseek-harness) · [版本许可](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/LICENSE)
- **dsh-Go** 是 Android 本地运行时的移植来源。采用的载荷构建脚本及本机引擎代码涉及 AGPLv3。[项目](https://github.com/ccch1mneyyy/dsh-Go) · [本地运行载荷](runtime/android/README.md) · [上游许可](https://github.com/ccch1mneyyy/dsh-Go/blob/288234ae52fdfcfc2b0a0388763c371d0b09ea7d/LICENSE)
- **cloudflared** 是 Cloudflare 的公网隧道连接器，按需下载，采用 Apache-2.0 许可。[许可](https://github.com/cloudflare/cloudflared/blob/master/LICENSE) · [公网隧道](crates/wingmate-service/README.md#公网隧道)
- **ds-harness-remote** 是外部 Agent 工作区与会话投影的参考，相关代码保留 MIT 声明。[项目](https://github.com/liguobao/ds-harness-remote) · [执行后端插件](bundled-plugins/wingmate-backends/README.md)
