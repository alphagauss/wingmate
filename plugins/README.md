# 独立 DSH 插件

本目录是独立插件仓库的便利存放位置。各插件自行管理源码、依赖和开发命令，不加入 Wingmate 的 pnpm 工作区，也不自动随包分发。随包源码位于 [bundled-plugins](../bundled-plugins/README.md)。

主仓库只跟踪本说明与 `dsh-plugin-demo` 示例；其他目录由各自的 Git 管理。示例暂不创建独立 Git。每个插件根目录用 `AGENTS.md` 保存独立完整的开发约定，在 Wingmate 或外部智能体中直接选择该目录作为工作区。源码也可以放在本仓库之外。

源码安装与手动更新先构建，再通过 DSH 官方插件管理链接项目根目录或重载已有链接；正常使用只加载编译产物，不监听源码。自动监听仅属于明确启动的开发命令。DSH 官方协议、安装和启停能力不在 Wingmate 中重复实现。

电脑端在「插件 → 内置插件配置 → Wingmate 插件开发」关联源码并执行编译更新，行为见[开发辅助插件](../bundled-plugins/wingmate-devtools/README.md)。完整示例和独立命令见 [demo 开发约定](dsh-plugin-demo/AGENTS.md)。

## 开发 DSH 插件

独立和随包插件新增或修改界面时，按[UI 与动效约定](../docs/ui-motion.md)、[统一错误机制约定](../docs/ui-errors.md)与[插件 UI 与动效](dsh-plugin-demo/AGENTS.md#插件-ui-与动效)选择宿主组件、主题、动效、错误处理和交互参照，按[视图状态缓存](dsh-plugin-demo/AGENTS.md#视图状态缓存)处理面板及子页签切换时的前端状态恢复与清理。

DSH 插件教程与 API 由上游维护。以下是三个官方入口，页面右上角可切换语言。

| 入口 | 何时查阅 |
| --- | --- |
| 入门 · [中文](https://deepseek-harness.github.io/deepseek-harness/guide/quickstart) / [English](https://deepseek-harness.github.io/deepseek-harness/en/guide/quickstart) | 熟悉 Web UI、模型配置和工作区。 |
| 开发 · [中文](https://deepseek-harness.github.io/deepseek-harness/develop/basic/) / [English](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/) | 编写插件的主线。先做第一个插件，再按需看 Tool、配置、生命周期、服务和事件。需要交付时看[打包与安装插件](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish)。 |
| 参考 · [中文](https://deepseek-harness.github.io/deepseek-harness/reference/) / [English](https://deepseek-harness.github.io/deepseek-harness/en/reference/) | 按能力查架构、Cordis API、[插件配置目录](https://deepseek-harness.github.io/deepseek-harness/reference/config-catalog)和子系统。涉及界面时查[客户端模块](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/client-modules)。 |

开发前先从 [运行时依赖声明](../runtime/package.json) 和 [锁文件](../runtime/package-lock.json) 确定目标 DSH 版本。**官方文档可能滞后于源码，两者有冲突时，以目标 DSH 版本对应的源码为准。** 在 [上游仓库](https://github.com/deepseek-ai/deepseek-harness) 切换到对应的发布 tag 或提交，查阅实现和内置插件示例，再用锁定发布包的 CLI、类型声明和实测行为确认。参考检出的归属见 [upstream](../upstream/README.md)。

[dsh-Go 的文本统计工具示例](https://github.com/ccch1mneyyy/dsh-Go/blob/4cc476d29172745ff00255f1035e5de31737af29/docs/plugins/from-zero.md)可补充参考 Tool 注册、输出 schema、普通文本结果和组合包打包。示例中的 `dsh-go/view`、`dshGo` 清单、桥接和 `@dsh-go/plugin-kit` 属于 dsh-Go 的原生界面扩展。Wingmate 当前复用官方 Web，界面扩展查上表的客户端模块。

## 在 Wingmate 中验证

日常开发先执行静态检查和相关自动化测试，范围见[验证约定](../scripts/README.md#验证边界)。确需运行 DSH 验证插件行为或复现加载问题时，按以下步骤操作。

1. 用 `pnpm dev` 启动开发后台，或用已构建的开发 EXE 显式重启以安装准备好的组件。DSH 入口位于 `work/dev/wingmate/runtimes/dsh-<版本>-<基础包短哈希>/node_modules/@deepseek-ai/dsh/lib/bin.js`。直接调用 Node 做隔离测试时，先停止开发后台，并在下次启动或切换前退出手动进程，因为它不持 Wingmate 的运行锁。
2. 将 `DSH_HOME` 和 `DSH_AGENTS_HOME` 指向本次验证专用目录，按[第一个插件](https://deepseek-harness.github.io/deepseek-harness/develop/basic/)准备 patch，其中的本地插件入口使用绝对路径。用 `dsh web --patch <补丁文件> --dump-config` 核对配置层，再用同一 patch 启动 Web，分别确认插件成功加载和实际功能可用。复用开发安装树时，将命令中的 `dsh` 换成 `node <DSH入口路径>`。
3. 需要交付时，在组合包的 `engines.dsh` 中声明经过验证的兼容范围。先检查打包清单包含 manifest、patch 和实际加载入口，再将生成的 `.tgz` 安装到全新的隔离测试目录。按官方安装指南验证加载、实际功能及禁用或移除，避免开发目录链接掩盖漏打包的文件。涉及 Web 界面的改动要在 Web 中验证。需要在 Wingmate 桌面验证时，可把组合包安装到[开发数据目录](../crates/wingmate-service/README.md#数据与管理边界)的 `web` Profile。随 Wingmate 分发时，另按[运行时维护指南](../docs/runtime-maintenance.md#社区和自用插件集成)记录接入决定，并按[验证约定](../scripts/README.md)验证单文件发行产物。

改代码后如果行为未变，先核对当前 Profile 加载的是源码、构建输出还是已安装的包副本。按需重新构建或安装，再启动隔离的 DSH 进程并重新触发功能。重启 Wingmate 后台会中断正在运行的任务。
