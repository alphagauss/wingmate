# Wingmate 文档入口

## 按任务阅读

先阅读 [项目约定](docs/product.md)，再阅读被修改模块的 README。使用与构建入口见 [README](README.md)。

| 任务 | 补充阅读 |
| --- | --- |
| 多内核、远程网关、独立服务宿主、TUI、Android 阶段任务 | [临时架构与实施方案](ARCHITECTURE_PLAN.md)；先核对任务依赖和当前状态 |
| DSH 版本获取、依赖、打包、裁剪、压缩、运行目录复用 | [运行时维护指南](docs/runtime-maintenance.md) |
| 开发或调试 DSH 插件 | [插件开发入口](plugins/README.md#开发-dsh-插件)及相关官方文档；涉及界面时读[UI 与动效约定](docs/ui-motion.md)、[统一错误机制约定](docs/ui-errors.md)、[插件 UI 与动效](plugins/dsh-plugin-demo/AGENTS.md#插件-ui-与动效)与[视图状态缓存](plugins/dsh-plugin-demo/AGENTS.md#视图状态缓存) |
| 社区插件或自用插件集成、预装 | [运行时维护指南](docs/runtime-maintenance.md#社区和自用插件集成)、[随包插件模块](bundled-plugins/README.md)及该插件的集成记录（已有时） |
| 后台、进程管理、服务发现 | [服务模块](crates/wingmate-service/README.md) |
| 桌面行为、本机权限、自有界面 | [桌面程序](src-tauri/README.md)、[桌面前端](apps/desktop/README.md)、[UI 与动效约定](docs/ui-motion.md)、[统一错误机制约定](docs/ui-errors.md) |
| 跨端前端、插件与 Android 动效及错误机制 | [UI 与动效约定](docs/ui-motion.md)、[统一错误机制约定](docs/ui-errors.md) |
| 验证范围和证据 | [验证约定](scripts/README.md)；涉及发行内容时再读运行时维护指南 |
| 缓存与构建目录清理 | [缓存与构建目录清理](docs/runtime-debugging.md#缓存与构建目录清理) |

## 代码规范

每次代码开发完成后，在提交前从仓库根目录运行 `pnpm format`，审阅差异，再运行 `pnpm format:check`。工具与范围见[格式化流程](scripts/README.md#提交前格式化)。

保留格式化器产生的纯格式改动，包括本次开发范围之外的文件。这些改动可随本次开发一并提交，也可单独提交。

## 调试与验证

功能代码完成后，按变更范围执行静态检查和相关自动化测试。日常开发在这些检查通过后即可结束验证。需要运行验收或发行验收的情形见[验证边界](scripts/README.md#验证边界)。

确需运行应用验证，或排查复杂问题需要运行时证据时，用 `pnpm dev` 启动开发进程。优先使用 Wingmate CLI、日志、进程证据和真实 Tauri WebView 的 CDP。Computer Use 仅在这些手段和人工反馈都无法提供必要的原生界面证据时兜底，使用前说明缺少的证据。具体步骤见[运行时调试](docs/runtime-debugging.md)。

## Git 提交约定

Git 提交标题沿用 DeepSeek Harness 的 `type(scope): 中文摘要` 格式。`type` 是英文提交类别，`scope` 是英文模块名。正文使用中文。例如 `fix(android): 恢复工作台自动连接`、`docs(repo): 更新提交约定`。

## 文档维护约定

- 区分产品约定、当前阶段选择和未来设想。未来设想不是现有能力，也不自动成为本次实现范围。
- 用户明确提出改变既有约定时，以当前需求为准，同步更新对应文档；文档不产生额外审批流程。
- 同一约定只在所属文档完整描述，其他地方链接引用。跨模块约定属于项目文档，局部约定属于模块，发行与适配取舍属于运行时维护指南。
- 保存代码不能表达的业务预期、选择理由、适配原因和撤销条件。不维护函数清单、文件逐项说明、通用开发教程或重复的依赖版本表；精确版本以配置和锁文件为准。
- 实测数字、测试数量和升级结果放在有日期的记录中；历史记录不作为当前能力或永久约束。记录入口见运行时维护指南。
