# 前端与 JavaScript 共享包

承载有实际复用需求的前端与 JavaScript 共享模块，仅在多个应用或随包插件确有共用需求时提取，不为设想提前建立 SDK。

- `motion`：桌面前端、启动/网关页与随包插件共用的零依赖动效核心（统一语义 Token、隐藏态暂停、可取消播放会话、横纵向布局平滑补位与有界裁剪揭示），规范见[UI 与动效约定](../docs/ui-motion.md)。
- `workbench-web`：工作台 Web 路由与页内恢复辅助。

共享包不依赖某个具体应用，也不因进入工作区就成为 DSH 插件；插件边界见 [plugins](../plugins/README.md)。
