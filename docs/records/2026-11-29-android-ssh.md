# Android SSH 构建与验证记录

2026-11-29，在 Windows 开发机以 JDK 17 和 Android SDK 36 验证。两种 Release APK 均完成构建和包内容检查。纯远程版保留 API 24 安装门槛，包内没有 `lib/` 和本地运行载荷。带本地 Agent 的版本保留 ARM64 运行载荷。两包均携带 SSH 依赖的许可声明。

Android 自动化覆盖密码和加密私钥登录、认证前校验服务器指纹、SSH 命令与网关 TCP 转发，以及 SFTP 上传。SSH 服务由 JVM 测试在开发机回环地址启动。中继测试覆盖 WebSocket 双向传输、Cookie 隔离、来源检查和重定向。缓存测试覆盖跨目标复用、替换、取消和校验失败。历史记录测试覆盖网页与 SSH 合并及旧网关升级。仓库测试 `pnpm test` 和格式检查通过。

官方 Linux x64 发行版 `v0.5.0` 的回环网关还未提供 `host_id`。已根据该版本网关的协议检查兼容分支。具有主机 ID 时使用 Android 安装身份配对，旧网关通过 SSH 配置识别，升级后可和网页入口归并。

ADB 未发现连接的 Android 设备。WebView 真机兼容、切网和切后台恢复、Keystore 保存与重读、任务持续运行，以及空白 Linux 主机从下载到打开工作台的全流程仍待按 [D3](../../ARCHITECTURE_PLAN.md#d3-android-ssh) 验收。
