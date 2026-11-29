# 2026-11-29 Linux 默认工作区

Wingmate 0.5.0 随包的 DSH 0.2.2-rc.5 在 Ubuntu 26.04 WSL 中无法创建首次工作区。运行用户可写家目录，但未启用 XDG Documents 时，`xdg-user-dir DOCUMENTS` 返回家目录，DSH 将此视为 Documents 不可用。补丁在首次创建时提供 `~/Documents` 回退，并沿用 DSH 的目录创建和注册流程。

在 Ubuntu 26.04 WSL 中给现有随包运行时的隔离副本应用补丁，使用独立用户目录、配置和数据启动 DSH Web。未配置 XDG 和缺少查询命令时，工作区均创建在 `~/Documents` 下。配置自定义 XDG 或显式指定 `documentsDirectory` 时，工作区创建在指定目录下。每种场景重复调用创建接口都返回同一个工作区。

已有安装在更新运行组件并重启后台后应用补丁。已有工作区沿用原注册路径。本次验证覆盖隔离副本，发行单文件的 Linux 网关检查由后续发行构建执行。
