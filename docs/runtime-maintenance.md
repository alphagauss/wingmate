# 运行时维护指南

用于调整 DSH 版本、发行依赖、裁剪与压缩规则，以及集成社区或自用插件。这里保存选择依据和维护责任；脚本表达具体步骤，配置和锁文件保存精确版本。

## 来源与版本

当前从官方 npm 发布包获取 DSH，不从参考仓库复制编译产物。发行依赖声明以 [runtime/package.json](../runtime/package.json) 为准，依赖解析结果以其 [锁文件](../runtime/package-lock.json) 为准。

准备 DSH 运行包时默认通过 `https://registry.npmmirror.com/` 获取 npm 发布包，并按锁文件校验完整性。需要切回官方源时，在构建环境中设置 `npm_config_registry=https://registry.npmjs.org/`。已有运行包命中构建缓存时会直接复用。安装阶段会显示所选源，并在交互终端单行更新 npm 下载请求和缓存检查的次数，重定向输出时定期打印摘要。设置 `npm_config_loglevel=http` 可查看 npm 的逐请求日志。

一次发行需要能对应到明确的上游版本与依赖内容。以后即使支持“拉取最新 tag”，也应先选定并记录具体版本，再准备发行包；不把漂移的 `latest` 当作已确定版本，也不在用户每次启动时重新选择上游。

改用源码构建或社区 fork 时，记录来源 URL、tag 对应的提交及必要补丁。正式发行不能只依赖被忽略的上游工作副本。来源改变不自动意味着接受该来源新增的默认功能或行为。

## 打包范围与所有权

无 GUI 的 `wingmate` 发行入口并列携带独立管理服务、所选 DSH 及其运行依赖，桌面构建另带桌面组件，系统前提见 [项目入口](../README.md#使用)。Node 工具和 Zstd 解压能力随应用交付。用户凭据、会话、个人设置、开发缓存不属于预装运行内容。

在目标系统和处理器架构上本机构建。准备阶段核对 Node 与 Rust 主机目标。桌面前端、插件构建和归档压缩使用本机 Node。安装 DSH 依赖时直接用[随包 Node](../runtime/locks/node.json) 执行其自带的 npm，让 npm 按实际运行版本检查依赖的 Node 版本要求。Cargo 只内嵌与目标一致的归档。发行前在对应平台和架构用单文件产物验收，原生依赖覆盖范围以锁文件及实际结果为准。

Windows ARM64 目前缺少 Sherpa-ONNX 原生包和 DSH 自动电脑操作的 ARM64 辅助程序。该组合作为完整发行前需补齐并验收两项原生依赖。

新增组件需要明确它属于“随包提供”“使用系统安装”还是“用户按需安装/下载”，以及是否增加了使用前提。组件名称和版本放在实际依赖声明中，文档记录为什么加入，不维护第二份版本清单。

生成内容统一放在 `work`。原始 npm 安装树位于 `work/cache/runtime-dependencies/dsh-<版本>`（目录内以 `.fingerprint` 校验锁文件、目标架构、Node 主版本与安装选项，升级随包 Node 小版本或调整下载源不触发 DSH 重装），npm 下载缓存位于 `work/cache/npm`。发行组件位于 `work/build/runtime`，开发组件位于 `work/dev/components`。Rust 二进制继续构建到 `target`，发行引导直接使用这些编译产物，不另建暂存副本。`runtime` 只保存受版本管理的声明、锁文件、补丁与控制代码。工作副本的缓存保留与清理边界见[缓存与构建目录清理](runtime-debugging.md#缓存与构建目录清理)。

各依赖包在桌面端和 Android 端均遵循独立缓存与白名单回收原则：按模块分目录存放上游归档并按锁文件校验复用，单个依赖升级只触发该依赖的重新下载；准备成功后在独占构建锁保护下按当前锁清单自动清理旧版本缓存、历史组件归档及中断残留（`work/cache/npm` 等包管理器全局缓存保留以供跨版本离线复用）。后续新增任意上游依赖或随包工具均沿用该机制。

`pnpm runtime:dev` 和 `pnpm runtime:prepare` 共用按依赖声明、依赖锁、随包 Node 锁、目标平台和安装规则确定的原始安装缓存，以及 `work/cache/node`、`work/cache/cli-tools` 随包工具缓存。插件或补丁变化不触发 `npm ci`。两种模式分别准备随包工具、DSH 基础包、各预装插件、代码补丁和启动配置的归档及清单。开发归档保留完整依赖，发行归档按下方规则裁剪。生成目录由工具管理，修改通过源文件进入。

插件组件需要重建时，先显式执行插件自己的 `build`（存在时），再用 `npm pack --ignore-scripts` 打包。开发准备按插件源码、共享源码和依赖锁判断是否复用已有组件，命中时跳过该插件的构建、打包和包内容检查。发行准备按实际打包产物做检查。插件负责产出自足的编译资源，解开插件包不安装其依赖。新插件需加入构建清单和启动配置。各组件分别判断缓存，基础包不受插件内容、启动配置和补丁文本变化影响。代码补丁在构建时对原始文件校验并生成最终文件，基础包排除由补丁包提供的路径。

准备命令通过发行入口的小型构建工具执行，以操作系统文件锁串行化插件构建和归档写入。开发准备与后台启停、旧目录回收共用操作锁。准备发布归档和目标清单，并构建独立服务。后台使用中的目录由启动流程在停机后更新。

生成预装插件组件时，实际 `.tgz` 会先在临时目录解包检查。检查覆盖 DSH 兼容版本、宿主入口、声明的客户端入口及各配置补丁文件。文件预览插件同时按资源清单校验归档内的离线资源。宿主模块由独立 Node 进程导入，关闭全局模块搜索及 `NODE_PATH`、`NODE_OPTIONS` 注入，避免开发环境补足遗漏。插件激活及浏览器行为由运行时验证覆盖。

当前预装插件要求运行产物自足，声明非空 `dependencies`、`optionalDependencies` 或 `peerDependencies` 会使检查失败，即使当前 DSH 安装树碰巧包含同名包。需要外部运行依赖时先实现明确的依赖部署和验证，再放开此约束。构建期 `devDependencies` 和客户端通过 DSH 模块系统共享的依赖沿用各自声明。

`pnpm build` 先准备运行归档并构建独立服务，再构建桌面，最后构建携带这些并列组件的发行入口。`pnpm build --headless` 跳过桌面及其系统构建前提。服务自身不携带 DSH 归档或解压依赖；桌面只携带运行清单元数据，资源仅在外层发行入口保存一份。服务构建不反向依赖发行入口或桌面，避免嵌套归档和构建循环。

Android 本地版与电脑端（开发版与正式版）共用 [Node 下载锁](../runtime/locks/node.json)及 [pnpm 锁](../runtime/locks/pnpm/package-lock.json)，统一提供 `node`、`npm`、`npx`、`pnpm` 和 `pnpx`，排除 `corepack`。Node 下载先校验指定平台产物的 SHA-256。电脑端另按 [CLI 工具锁](../runtime/locks/cli-tools.json)随包提供 `rg` 与 `jq` 兜底命令（与 Android 本地版的基础搜索与 JSON 处理能力对齐），一并组装为 `toolchains` 组件，保留命令、运行库和许可，跳过发行包中的头文件。Android Linux 来宾保留自己的基础环境和运行配置。

Android 本地版新增及升级随包 Ubuntu 系统依赖统一走 [Ubuntu `.deb` 锁定与打包流程](../runtime/android/README.md#ubuntu-系统依赖)。

macOS 的 `pnpm build` 在完整发行入口构建完成后继续生成 `target/release/bundle/macos/Wingmate.app` 和 `target/release/bundle/dmg/` 下包含版本与架构的 DMG，裸 `target/release/wingmate` 同时保留。无 GUI 构建和其他平台不执行此安装包步骤。应用包的主程序必须是携带全部发行组件的 `wingmate`，同时在 `Contents/MacOS/` 下并列放入 `wingmate-desktop` 供应用包内直接接管桌面界面，不能将仅含界面的 `wingmate-desktop` 设为主程序；因此安装包配置只在最后的 bundle 阶段显式加载，不作为 Tauri 自动合并的平台配置。

已有完整发行构建时，可单独重新打包：

```sh
pnpm tauri bundle --config src-tauri/tauri.bundle.macos.conf.json
```

`pnpm tauri build` 只构建内部桌面组件，完整发行仍使用 `pnpm build`。DMG 打包会通过访达设置安装窗口和图标位置，需及时允许运行构建命令的终端控制访达，授权超时会导致打包失败。

## 自动打包与发布

[Build and release Wingmate](../.github/workflows/release.yml) 在 Windows x64 上构建并冒烟测试桌面单文件，在 Ubuntu 24.04 的 x64 和 ARM64 runner 上各构建一个单文件并执行冒烟测试。Linux 单文件兼顾桌面启动和服务器 CLI。工作流在 macOS ARM64 上构建 DMG 并冒烟测试映像内的发行入口，在 Ubuntu 上构建、签名并检查 Android 远程版和 ARM64 本地版 APK。macOS 的 `wingmate-macos-arm64.dmg` 供 Apple Silicon 使用，挂载后可将 `Wingmate.app` 拖入「应用程序」。应用使用临时签名，未经 Apple 公证，首次打开可能需要在系统设置中手动允许。[Tauri 签名说明](https://v2.tauri.app/distribute/sign/macos/#ad-hoc-signing)

手动运行可在 Actions 的 Artifacts 分别下载两个 Android APK 以及各桌面试用包。每次手动运行都会为 APK 生成新的测试证书，覆盖安装需要与设备上已有 APK 的签名相同。

在仓库的 **Settings → Secrets and variables → Actions** 配置以下签名密钥，两个 APK 的后续版本都沿用同一密钥。正式发布时递增 Android `versionCode`，以便[应用内更新](../apps/mobile/README.md#应用更新)能够覆盖安装。

- `ANDROID_KEYSTORE_BASE64` 保存密钥库文件的 Base64 内容。
- `ANDROID_KEYSTORE_PASSWORD` 保存密钥库密码。
- `ANDROID_KEY_ALIAS` 保存签名密钥别名。
- `ANDROID_KEY_PASSWORD` 保存签名密钥密码。

将根 `package.json`、Rust 工作区、Tauri 配置和 Android 的 `versionName` 更新为同一版本。发布新版 APK 时递增 Android 的 `versionCode`。如需在 Release 顶部补充版本说明，将其写入 `.github/release-notes/<tag>.md`。在包含这些更新的提交上创建并推送对应 tag。

构建和检查通过后，发布任务把 Windows EXE、Linux 可执行文件、macOS DMG、两个 APK 和 `SHA256SUMS.txt` 上传到同一个 Release 草稿，上传成功后发布。Android 本地版的第三方运行时源码按底层输入指纹命名为 `wingmate-android-runtime-sources-<指纹>.tar`，仅在同仓库的 `android-runtime-sources` 预发布归档中尚不存在对应文件时生成并追加上传（不标为 latest，避免影响自动更新）。各版本说明链接到该提交的应用源码、[随包组件源码说明](../runtime/android/SOURCES.md)及对应的第三方运行时源码归档与校验值。带预发布后缀的版本标为预发布。上传失败可重跑，草稿继续使用，已发布的 Release 保留原有资产。发布任务使用工作流自带的 `GITHUB_TOKEN`。

电脑端[主机更新](../crates/wingmate-service/README.md#主机更新)和 SSH／WSL 安装信任官方 GitHub 仓库及其发布权限，使用 GitHub Releases API 提供的资产摘要。发布权限持有者能同时替换资产和摘要。随发布上传的 `SHA256SUMS.txt` 供手动下载时核验。

## 去重与精简取舍

| 当前选择 | 原因与保留边界 | 升级时重新判断 |
| --- | --- | --- |
| 将 `debug`、`ms` 的共享版本固定在运行时顶层 | 避免多个依赖重复嵌套同版本；保持上游声明的兼容范围，不使用强制 overrides 消除版本冲突（`zod` 已随上游统一为单份，不再额外固定） | 上游是否仍有重复；现有固定是否仍兼容；必要时调整或撤销额外固定，允许不兼容版本并存 |
| 排除 source map、PDB 及已知非运行测试/构建夹具 | 优先缩小发行体积，排除 `.js`/`.mjs`/`.cjs`/`.ts`/`.mts`/`.cts`/`.css` 的 `.map`、`*.pdb`、`node-pty/third_party` 与 CUA 包中 `native/(windows/)?tests/`；安装树仍保留 | 这些文件是否开始参与运行功能或新的调试交付需求 |
| 排除明确的异系统/异架构预编译与原生二进制 | 当前发行只需要目标平台代码，排除异平台 `prebuilds/*`、Windows/macOS CUA 与 `dsh-app-cast` 包中异架构的 `native/bin` 文件，以及非 Windows 目标上的 `@deepseek-ai/dsh-cua-windows`（保留许可证）；不能根据不认识的文件名猜测用途 | 上游平台命名和目录结构是否变化；目标架构与兼容后备实现是否被误排除 |
| 保留类型声明、TypeScript 源码、文档与许可证，排除 `@deepseek-ai/*/src` 下重复静态资源及 `@deepseek-ai/dsh/docs` 配图 | 兼顾离线创造模式查阅源码、插件开发与分发义务；`src/` 内的 `.webp`/`.png`/`.woff2` 等资源已在同包 `lib/assets/` 带哈希打包，DSH 文档教程截图（`.png`/`.webp` 等）不参与运行，均无需重复携带 | 新依赖的导出、加载方式和许可要求是否改变；确认上述资源是否变为直接运行入口 |
| 用 File Viewer 替换 Word、PowerPoint 侧栏预览，移除所有平台的 LibreOffice Kit 运行内容、WASM 后备引擎及仅 Electron 可用的 Office 帧转发预览包 | 以浏览器预览降低分发体积并扩展格式，保留许可证与声明。后台 Office 转换、渲染和重算随[内置 Office 组合](../bundled-plugins/wingmate-file-viewer/README.md#与上游的适配)一起禁用 | 新增消费者是否需要 LibreOffice，预览版式能否满足需求；恢复引擎时同步调整组合、补丁及验证 |
| 裁剪 `@deepseek-ai/dsh-experimental-inspector` 的内嵌 DevTools 前端及已禁用的 `@deepseek-ai/dsh-client-remote-connection` | 前者默认关闭，Web 调试可直接使用浏览器/WebView DevTools，配套版本补丁保留「会话数据诊断」与「统计」页签；后者已在共用启动补丁禁用，由 Wingmate 网关提供局域网/公网分享与设备管理；两者均保留许可证 | 上游是否拆分这些包、改变开发者工具组合或新增对其运行 API 的强依赖 |
| 排除 `@vscode/ripgrep*`，复用随包 `rg` | 桌面已在 `toolchains/fallback/` 携带 `rg`，Android 来宾已通过锁定包安装 `/usr/bin/rg`；通过版本补丁让 `@deepseek-ai/dsh-util-ripgrep` 优先解析上述路径，开发态仍回退 `@vscode/ripgrep`，保留许可证 | 上游 `dsh-util-ripgrep` 解析逻辑或随包工具布局变化时同步调整补丁；若上游原生支持环境变量或路径配置，可撤销补丁 |
| 保留图片、语音、Web 及其他现有 WASM 内容 | 保留已选择的功能与非 Office 后备实现 | 功能依赖是否变化；不能仅凭某次未调用就认定不需要 |

精确文件规则以 [裁剪规则](../scripts/runtime-files.mjs) 为准。未知内容先保留；许可证优先于裁剪。依赖升级后重新审视规则，不把某一版安装布局固化为永久前提。

## 压缩选择

发行包内嵌的 DSH 运行组件、管理服务和桌面程序统一使用 Zstd 9。运行组件由 Node 压缩，管理服务和桌面程序由发行入口的 Cargo 构建脚本压缩。开发运行组件使用 Zstd 1，开发可执行文件直接从构建产物复制。解压库随应用交付，构建和运行无需额外安装压缩工具。输入和归档指纹均一致时复用运行组件。`pnpm runtime:benchmark` 默认比较发行基础包。

调整格式或参数时，对同一份内容比较体积、构建成本、解压成本与额外工具要求。纯解压耗时不等于首次启动耗时，算法对比也不能代替发行产物的释放测试。测量属于有日期的证据，不作为永久体积或时延承诺，见[首次压缩对比记录](records/2026-11-05-runtime-size.md)。

## 释放与复用

发行引导持 `bootstrap.lock` 协调组件发布。服务和桌面分别安装到管理目录的 `services/wingmate-service` 与 `desktops/wingmate-desktop`，Windows 文件名带 `.exe`。开发服务也使用固定路径的副本。发行入口内嵌成品的完整 SHA-256，开发模式从构建产物计算。复用时校验已安装文件；需要更新时，先在同一目录写入并校验临时文件，确认组件闲置后再替换。固定的服务路径使 Windows 上同一管理目录的后续升级可以沿用局域网防火墙规则。桌面切换时机见[桌面程序](../src-tauri/README.md#用户操作与权限边界)。

启动优先复用已运行且协议兼容的服务。执行「重启并更新」或 `wingmate restart` 时，发行入口在停止当前 DSH 之前校验待替换的服务文件。服务指纹有变化时，再退出旧服务，Windows 等待进程退出后发布新文件。启动时核对进程身份和指纹，再由目标服务启动 DSH。管理服务的本机发现、认证和 `/rpc` 的 `status`、`stop`、`shutdown` 是跨版本的升级接口。业务已停止时，可用 `service-restart` 单独切换服务。旧指纹目录由用户在对应进程退出后自行处理。

发行入口负责以下业务组件的安装和回收，与服务启停共用 `operation.lock`。安装完成后原子发布 `runtime.json`，记录已安装目录、清单指纹、Node 路径与数据目录。管理服务只读取并校验这些内容，因此业务停止后可以在没有发行入口或客户端进程参与时再次启动。缺少或损坏的运行内容需由发行入口修复，不由服务自行释放。

随包工具单独释放到固定的 `toolchains/`，清单保存组件指纹。升级前把完整工具组解开并检查入口，切换时整组发布。发布运行配置后，重试使用该配置对应的工具，旧工具留到业务就绪再回收。Windows 强制更新前核对进程路径、同一用户和创建时间，通过同一进程句柄结束并等待退出。命令的查找范围与强制更新入口见[随包工具](../crates/wingmate-launcher/README.md#随包工具)。

开发和发行的安装目录均位于各自的[管理目录](../crates/wingmate-service/README.md#数据与管理边界)下，命名为 `runtimes/dsh-<固定版本>-<基础包 SHA-256 前 6 位>`。`.wingmate-base` 记录完整基础包指纹，`installed.json` 记录实际安装的组件及完整指纹。遇到同名目录且无法确认归属时，启动会报错，请检查并手动移走占用路径后重试。

构建时用整份目标清单生成运行指纹，用于现有版本提示和后台身份核对。打开新版时，正在运行的后台继续使用原文件。同一 DSH 版本下，发行入口在明确更新或准备启动已停止的后台时比较安装清单并替换变化的组件。插件按固定名称整个目录替换，旧内容先改名移入待清理目录。无需遍历和重新校验全部运行文件。文件损坏时，在后台停止后删除相应运行目录再启动。

基础包变化时使用新运行目录。补丁内容变化但目标文件集合不变时，只替换补丁文件。新增或撤销补丁导致文件归属变化时使用新基础包。每个发行文件只在其所属组件中保存一份。被补丁替换的原始文件仅留在构建用的 npm 安装缓存中。

首次释放在临时目录完成后发布。增量安装在替换前移除安装清单，安装完成后重新发布。若中断，后续启动在确认后台停止后重新释放缺少清单的受管目录。启动失败可修复后重试，或停止后台后删除运行目录并重装。

确认目标管理服务与 DSH 的身份、指纹和就绪状态后，发行入口才回收待清理内容和旧基础运行目录。桌面通过引导事件先打开工作台，清理在引导进程中继续。命令行启动和重启等待清理结束。清理失败时记录原因，下次成功启动或连接同版后台时重试。清理仅针对当前布局的受管内容。会话、设置和凭据独立存放。

## 升级时需要作出的判断

| 环节 | 需要确认并留下的结论 |
| --- | --- |
| 选择版本 | 获取来源及具体版本；上游变更是否改变 Node 前提、配置/数据兼容性、插件机制或默认行为 |
| 更新依赖 | 锁文件变化是否符合本次升级范围；额外顶层固定还有没有必要；有无新增原生库、下载步骤或系统依赖 |
| 调整适配 | 现有补丁和裁剪是否仍适用；上游已解决的问题是否可以撤销本地适配；是否引入行为差异 |
| 准备发行 | 是否仍能从受管理的输入准备单文件产物；新内容如何影响首次释放及已有版本目录 |
| 验证与交付 | 哪些能力受影响、做了哪些验证、还有哪些未验证；旧后台和既有数据如何继续使用或切换 |

验证入口在 [根 README](../README.md#开发入口)。DSH 升级及打包、释放或裁剪变更按[发行版验证条件](../scripts/README.md#验证边界)覆盖实际单文件释放、Web 连接、后台管理及受影响的原生组件。压缩参数变化也需检查解压内容一致和真实启动。

涉及插件加载、安装或配置变更，补充对应插件验证；涉及 Node 前提、系统或架构变化，针对目标环境验证。涉及数据格式变化，先使用隔离副本验证兼容性，不拿日常会话作为试验数据。

记录能力边界：语音库加载不等于模型推理通过，Web 打开不等于真实模型调用通过，Office 转换用例通过也不代表所有格式都已覆盖。具体验证原则见 [验证约定](../scripts/README.md)。

## 社区和自用插件集成

插件源码与当前预装范围见[随包插件模块](../bundled-plugins/README.md)。电脑端（含无 GUI 构建）和 Android 本地版分别用 [电脑端名单](../runtime/desktop/plugins.json)和 [Android 名单](../runtime/android/plugins.json)选择预装包。构建将[共用补丁](../runtime/cordis.shared.patch.yml)与对应的[电脑端补丁](../runtime/desktop/cordis.patch.yml)或 [Android 补丁](../runtime/android/cordis.patch.yml)合并为 Web 启动配置。开发版和发行版均将生成的补丁计入构建指纹。

执行后端插件内联 ACP SDK，并携带锁定版本的 Codex ACP 适配器。Agent 的主机依赖见[插件文档](../bundled-plugins/wingmate-backends/README.md#主机依赖)。选择 Codex 或检查连接时才启动适配器，缺少 Agent 不影响 DSH 启动。构建和发行使用依赖声明与锁文件中的适配器发布包。

第一次实际集成时建立简短记录：本项目维护的插件写在所属 `bundled-plugins/<名称>/README.md`；仅消费外部发布包的组件写在 `docs/integrations/<名称>.md`。后者目录在实际需要时创建。记录包含：

| 内容 | 要说明的问题 |
| --- | --- |
| 目的与来源 | 为什么集成、提供什么能力、上游地址；精确版本以哪个声明/锁文件为准 |
| 许可与发行 | 是否允许所选分发方式，需要保留什么声明；是否随包提供及是否默认启用 |
| 兼容与依赖 | 适配的 DSH 范围、Node/原生/系统依赖，有无额外下载和用户配置要求 |
| 客户端能力 | Web、TUI、移动端分别是已验证、未验证还是不支持；后端加载不能替代界面验证 |
| 本地适配 | 是否改动上游，改动原因、对应问题/提交、升级检查点和撤销条件 |
| 验收与退出 | 验证哪些用户可见能力；移除或禁用后配置、数据和已有工作流会怎样 |

预装和默认启用要分别决定；不携带个人凭据，不无记录地覆盖用户已有配置。开发目录中的插件要先形成可安装产物，再接入发行依赖，不依赖工作区链接。

各预装插件独立进入组件清单，整份清单决定运行指纹。

## 适配与升级记录

代码补丁保存在 `runtime/patches/dsh-<版本>.json`，按数组顺序在构建阶段生成最终文件。每项记录包版本、目标文件、原始 SHA-256、唯一匹配的替换内容及对应源码链接。版本、文件哈希或匹配次数不符时构建失败；升级 DSH 时需审查并提供对应版本清单，无补丁时显式使用空数组。补丁不直接修改已有运行目录，也不依赖本机 Git 命令。

配置组合优先使用 DSH 的 patch 和插件接口；代码补丁用于上游尚无扩展点的必要改动，原因和撤销条件放在对应插件文档。以后需要源码构建时，先从受管理的 URL、tag 与 commit 准备干净源码并应用补丁，再把编译包接入运行时组装，不能只修改 `stage` 或被忽略的参考仓库。

Wingmate 的 DSH 仅监听回环地址，由网关提供共享访问。DSH 的自动目录选择器在启动时为整个后台选定一种交互，有图形会话时可能选中宿主系统对话框，导致远程和网页端无法使用。电脑端启动配置禁用 `directory-picker` 并挂载 `directory-picker-browse` 宿主后端，`wingmate-web` 注册统一 `directory.browser` Factory 并以默认优先级把工作区目录流路由到常驻的 `directory.browser.web` 供浏览器、移动端和远程连接工作台使用；本机桌面主工作台由 `wingmate-web` 经桌面桥接以更高优先级覆盖目录选择插槽，直接调用桌面宿主的系统文件夹选择对话框。升级时如果上游能识别这种网关部署并支持按客户端区分交互，可以撤掉该配置或客户端覆盖。

DSH 账号界面默认把页面来源作为授权回调，无法表达远程工作台所在设备的回环地址。客户端补丁把授权发起和状态更新交给 Wingmate 协调。DSH 默认允许加入其他客户端已发起的登录，但那次登录的端口属于原设备。账号服务补丁在已有任务或并发发起时返回空的 attempt，避免第二个客户端拿到错误的授权地址。保留 DSH 的来源、state 和 PKCE 校验。上游支持客户端选择回调地址并能区分登录发起方后撤销对应补丁。

共用启动补丁禁用 DSH 内置的 `remote-connection`（设置页「远程连接」二维码/登录链接与设备管理），避免在非官方 Electron 宿主（Tauri WebView 与浏览器网关）中与 Wingmate 自有的局域网/公网分享和「已配对设备」重叠，同时防止向已配对客户端暴露无意义的回环原始登录链接。Android 本地版通过 `runtime/android/cordis.patch.yml` 为 `connection` 设置 `recovery.followBrowserNetwork: false`，替代原先针对回环离线状态的代码补丁，并将内置 `deepseek-chat-import` 的 `stagingDirectory` 指向 PRoot 私有目录 `/tmp/dsh-deepseek-chat-import`，避免在 Android 共享存储上对已打开的暂存文件执行 `unlink`。

Linux 首次创建默认工作区时，缺少 `xdg-user-dir` 或 Documents 未启用会触发随包补丁，使用 `~/Documents`。补丁保留显式 `documentsDirectory` 和已配置的 XDG 路径，因此 Android 仍使用它的共享工作区挂载点。上游支持可配置的 Documents 回退路径后可移除此补丁。[验证记录](records/2026-11-29-linux-default-workspace.md)

工作台使用浏览器原生的 `dvh` 和 `dsh-resource://file/…` 主机名解析。Chromium 130 开始支持该类自定义 URL 的标准解析。Android 门槛见[工作台要求](../apps/mobile/README.md#工作台要求)。

Android WebView 禁用了 `scrollbar-width`。目录选择器的分栏和路径面包屑、表格预览的工作表标签栏和公式栏在缺少该属性时使用 `::-webkit-scrollbar` 隐藏横向滚动条，保留横向滚动。DSH 升级时核对普通与延迟加载的样式。上游加入等效样式后可移除对应补丁。[Chromium 源码](https://chromium.googlesource.com/chromium/src.git/+/8eb52611bcb7d11aae6884aeda43b5290e9f0f3c/android_webview/browser/aw_field_trials.cc)

实际 DSH 升级、预装组件变化或兼容性调整时，在 `docs/records/` 新增有日期的简短记录：变更目标与前后版本、输入/来源、此次取舍及适配变化、验证环境和结论、已有安装的处理方式、未验证项。只记录发生的工作，不预建空台账。

Android 远程版的包体积、构建耗时和验收范围见 [2026-11-12 Android 远程版](records/2026-11-12-android-remote.md)。工作台兼容性调整见 [WebView 104 验证](records/2026-11-14-android-webview-104.md)、[WebView 130 真机验证](records/2026-11-14-android-webview-130.md)和[滚动条复核](records/2026-11-15-android-webview-scrollbars.md)。本地版预装与提示词调整见 [Android 本机环境插件](records/2026-11-17-android-environment-plugin.md)。

当前约定更新在本指南或所属模块；历史记录保留当时结论，不持续改写成最新状态。已有记录包括 [2026-11-05 运行时体积优化](records/2026-11-05-runtime-size.md)、[2026-11-08 Wingmate 后台服务插件](records/2026-11-08-wingmate-web.md)、[2026-11-10 文件预览与 LibreOffice 裁剪](records/2026-11-10-file-viewer.md)、[开发依赖复用与运行目录回收](records/2026-11-10-runtime-reuse.md)、[2026-11-11 独立管理服务与无 GUI 引导](records/2026-11-11-management-service.md)、[ACP 执行后端插件](records/2026-11-11-acp-backends.md)、[预装插件标签页](records/2026-11-11-preinstalled-plugins.md)、[2026-11-25 独立插件开发](records/2026-11-25-independent-plugins.md)、[2026-11-28 DSH 0.2.2-rc.5 升级](records/2026-11-28-dsh-rc5.md)、[2026-12-04 后台服务详情与侧栏首次打开](records/2026-12-04-plugin-details.md)和 [2026-12-25 DSH 0.3.0-rc.5 升级](records/2026-12-25-dsh-0.3.0-rc.5.md)。
