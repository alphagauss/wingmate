# 插件示例开发约定

本项目是可独立运行的 DSH 文本统计插件。直接把本目录设为工作区即可开发，不依赖 Wingmate 仓库、上级目录的依赖或 Git。暂由 Wingmate 主仓库跟踪，本目录不另建 Git。

## 代码边界

UI 使用 TSX，算法与业务使用 TS。ui 提供共用界面；core 只做纯计算；server 提供共用后台业务；dsh 注册官方插件接口；web 提供独立网页。两种入口不得复制业务规则。字符按 Unicode 码点统计，词组按空白分隔，空文本为零行，不落盘保存用户输入（仅在当前客户端会话内存中缓存切换前的视图状态）。

## 命令与验证

在本目录执行 pnpm install --frozen-lockfile，prepare 会构建产物。pnpm dev 启动带 React 热更新的独立网页；pnpm build 执行类型检查并生成正式产物；pnpm start 只运行成品；pnpm test 检查算法和真实 HTTP 行为。使用 Node 24。依赖和锁文件在本目录独立维护。

修改后执行 pnpm typecheck、pnpm test、pnpm build。检查打包文件包含声明的入口、补丁及展示资源。开发工具放在 devDependencies，普通运行只使用编译产物。不在加载插件时编译或监听源码。

`pnpm build` 并行执行增量类型检查与产物打包，并与 `pnpm typecheck` 共用 `node_modules/.cache/typecheck.tsbuildinfo`（缓存位于忽略目录中，可随时重建）。使用当前环境的 pnpm 11，不在 package.json 固定精确版本。通过 `wingmate.reuseBuild` 允许 Wingmate 在源码、依赖和产物未变化时复用已应用的结果。若构建依赖外部文件或动态输入，请移除此声明。需要编译时，Wingmate「编译并更新」与手动 `pnpm build` 都会生成 DSH 插件、独立服务和网页产物。Wingmate 只在安装依赖时传入 `WINGMATE_SKIP_PREPARE=1`，让 `prepare` 跳过重复构建。普通安装仍会执行构建。`pnpm dev:dsh` 监听时也同步输出两套产物，跳过类型检查。

## DSH 接入

接口以目标 DSH 的运行时检查、包文档与实现为准。创造模式先加载官方 `dsh-doc` 技能并查阅其中的 `references/plugin-development.md`。安装和启停通过 plugin_manager，外部终端使用指向目标环境的 dsh plugin 命令。不要手写用户 Profile、修改已安装包或默认用户目录。

Wingmate 构建后链接项目根目录，再次更新时重载已有链接。保留项目和运行依赖。Git 源码安装通过标准 prepare 构建。编译失败不替换正在使用的版本。以安装返回的 application、warnings 和实际功能判断成功，restart-required 不等于已生效。

侧栏和页面通过官方 slot 注册，使用宿主 React 和主题。定时器、事件、路由、视图内存缓存及其他注册随插件卸载清理。详情页提供使用说明，开发规则只维护在本文件。

## 视图状态缓存

DSH 切换侧栏主面板（`main` keyed slot）时会正常卸载当前页面的 React 组件以释放 DOM、定时器、SSE 连接与监听，而客户端插件本身的 `apply(ctx)` 保持存活。不要通过给 DSH 打 Keep-Alive 补丁保留隐藏 DOM；统一按状态分级处理：

- **瞬态交互状态**：loading、临时错误提示、一次性的提交回执、敏感凭据输入（密钥/口令）留在组件局部 `useState`，卸载时自然清空。
- **会话内存缓存（切换即时恢复）**：当前子页、表单草稿、筛选条件、上次请求或计算结果、滚动条位置存入由插件入口持有的轻量 `ViewCache`（见 `src/ui/view-cache.ts` 的 `createViewCache`、`ViewCacheProvider`、`useCachedState`、`useCachedScroll`）。DSH 入口在 `apply(ctx)` 创建缓存并通过 `ctx.effect(() => () => viewCache.clear())` 随插件卸载清理；独立 Web 入口在启动时创建并注入。重新挂载时首帧同步读取内存快照直接渲染，不展示全屏 loading 闪烁，再按需后台静默刷新（SWR）；按标的、周期或查询键索引的多条目数据缓存使用 `putBoundedRecord` 或 `maxEntries` 设固定上限（LRU），防止内存持续增长。
- **磁盘持久化（按需单独设计）**：仅用于跨重启必须保留的业务数据或偏好，走插件后端文件存储或受控持久化接口，不在 `ViewCache` 层静默落盘；冷启动或缓存为空时再从持久化层水合到内存缓存。

## 插件 UI 与动效

- 先按目标 DSH 版本找最接近的官方界面。设置项对照设置页，插件详情对照内置插件详情；从对应发布 tag 的 [UI/UX 指引](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/.agents/skills/dsh-client-ui-ux/SKILL.md)和[组件目录](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/client/ui-primitives/README.zh.md#component-catalog)确认可用接口。链接以本模板当前版本为例，升级时切换到目标 tag。
- DSH 入口使用宿主 React 和 `@deepseek-ai/dsh-client-ui-primitives/client` 的控件。例如弹窗用 `Modal`，由它处理关闭、焦点和浮层行为；下拉选择统一使用宿主 `Menu`（`portal` + `autoFocus`，按场景选用 `compact` / `dense`）搭配触发按钮与 `IconChevronDownOutlineRegular`，不直接暴露未定制的原生 `<select>` 浮层。插件布局使用宿主主题的 `--dsw-*` 变量，样式限定在自己的界面内。另有独立网页入口时，在该入口提供等价的控件、菜单和主题回退。
- 动效优先复用 DSH 宿主组件与 Token，统一语义档位与曲线（独立网页入口使用一致回退值）：
  - 微反馈：`var(--ds-transition-duration-fast, 100ms)` + `var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1))`（按钮、边框、悬停、透明度）。
  - 锚定浮层：进入 `--wm-duration-popover: 120ms` + `--wm-ease-popover: cubic-bezier(0.2, 0.9, 0.3, 1)`，退出 `--wm-duration-popover-exit: 80ms` + `ease-in`（下拉菜单、标题栏浮窗、角落错误浮窗；异步拉起的独立浮窗保持高初始不透明度快速落位，不从 `opacity: 0` 慢淡入）。
  - 控件与布局补位：`--wm-duration-control: 160ms` + `--wm-ease-emphasized: cubic-bezier(0.16, 1, 0.3, 1)`（箭头旋转、滑块、折叠裁剪揭示、横纵向平滑补位）。
  - 大型浮层与抽屉：进入 `var(--ds-transition-duration, 200ms)`、退出 `--wm-duration-exit: 120ms`。居中弹窗对齐 DSH `Modal` 纯 `opacity` 淡入；抽屉在稳定外壳上仅过渡 `transform` / `opacity`。
  - 持续加载：宿主内优先使用 `StateDot`；非宿主旋转指示统一 `1s linear infinite`、不定进度统一 `1.25s var(--ds-ease-in-out) infinite`、骨架呼吸统一 `2s cubic-bezier(0.36, 0, 0.64, 1) infinite`，同一加载态不叠加多动画。
- 列表需要展示用户操作引起的增删或重排时，优先用 `AnimatedRows`；首次加载、视图缓存恢复、刷新、实时数据更新与输入过程直接呈现结果，不重新触发入场动画。
- 异步加载遵循防闪烁策略：优先通过 `ViewCache` 恢复或预取直出；需等待异步数据时不渲染会随后跳变的假空态，按独立性选用**整体延迟显现**（整页留白，`300ms` 未返回再出加载态）或**固定槽位 + 独立延迟加载**（固定区块位置，槽位内留白 `300ms` 后再出局部加载态），使用 `useDelayedPending`（默认 `LOADING_DELAY_MS = 300`），数据到达立即呈现真实内容，不做人为最短加载展示时长拖延。
- 布局提交与视觉过渡分离，并遵循**上左锚定、下右伸缩**（不拖动上方、左侧或被点击控件）。展开/折叠采用有界裁剪揭示（外框一次提交目标高度，内层视口与内容反向 `translate`，退出立即 `inert` + `aria-hidden`），周围卡片与工具条采用横纵向布局坐标差值合成层 `translate` 补位（屏外截断至可见视口边缘）。不把 `LayoutFlow` 无门控地套在含首次异步加载的整页或懒加载标签根容器上，也不给常规文档流卡片/表单加挂载浮现动画；首次进入、Tab 切换水合、刷新与滚动容器偏移变化均直接落位（异步页面须在首次水合后再传 `active={hydrated}` 或通过 `resetKey` 重置基线），不对容器逐帧过渡 `height`、`width`、`max-height`、`grid-template-rows`、`flex-grow`、`padding`、`margin`，也不缩放文字或克隆昂贵内容树模拟过渡（进度条确定态改用 `transform: scaleX()`）。下拉菜单统一以层叠浮层弹出，不撑开文档流或拉伸浮窗。
- 避免布局变化或动画帧重复驱动内容工作：不在 `ResizeObserver`、尺寸测量或动画帧中反复触发解析、高亮、列表测量、数据请求或持久化；必要测量在布局边界收敛，保留内容实例、滚动位置与焦点，不用重挂载抵消布局或动画问题。
- 将必要的重绘限制在局部。遮罩、渐变、阴影、模糊（如 `backdrop-filter`）与图层尺寸必须有界；禁止全局添加 `will-change` 或无依据强制提升合成层，仅在实测证明有收益时局部使用并在动画结束后及时释放。
- 隐藏、折叠或切入后台（`document.hidden`）后不只设置 `opacity: 0`，还应暂停 `infinite` 持续动画并停止无用的展示订阅、轮询与计时器，确保隐藏内容不参与点击或键盘导航，装饰副本不重复可访问文本或干扰选区。
- 动画须可取消，快速反向切换从当前视觉状态接续，不叠加旧动画；结束、取消、滚动/缩放边界失效或卸载时清理临时样式、图层、监听和帧任务。在 `prefers-reduced-motion: reduce` 下直接提交最终布局与静态反馈。禁止使用 `transition: all`、Document View Transition、`flushSync`、全局平滑滚动或以逐帧 React 状态驱动动画。
- 响应式与触控以 `390px` 视口宽度为窄屏基线，避免横向溢出、截断主操作或过度挤压正文；设置行、卡片头部与底部栏在窄屏允许自然折行。悬停态置于 `@media (hover: hover)`；`@media (pointer: coarse)` 下输入框与文本域字号不低于 `16px` 并保留易点的触控目标尺寸；全页视图兼顾桌面顶栏（`--dsh-frame-top-clearance`）与移动端底部安全区（`env(safe-area-inset-bottom)`）。
- 错误反馈须与业务权威状态分离，使用插件内自包含的错误模块（`src/ui/errors.tsx`），不依赖宿主或父仓库：
  - 统一归一化后端结构化错误（`{ error: { code, message, details, fields } }`）、简单错误与网络异常，展示与复制共用脱敏截断文本（遮盖凭据、密钥与 URL 密码），非法响应不复制原始正文。
  - 区分原位提示与右上角错误浮窗：表单校验和局部读取失败以原位提示为主；显式操作失败通过原位提示与浮窗联动（共用失败身份 `identity`，原位「详情」直接定位历史条目，不重弹浮层）；`Toast` 仅用于成功或中性短反馈。
  - 浮窗锚定在插件容器右上角（顶栏下方），最多同时显示 3 条、累计可见 8 秒自动收起（悬停、聚焦、展开详情或窗口隐藏/失焦时暂停），内存历史上限 50 条、身份去重记忆 500 个；顶栏右侧紧邻「插件详情」放置无错误历史时隐藏的错误图标按钮。关闭提醒、忽略记录和清空历史不取消任务，也不清除业务失败状态。
- 对照实际 DSH 页面检查本次改动涉及的深浅主题、窄窗口（含 `390px` 基线）、键盘焦点、快速反向切换、隐藏/后台恢复及减少动态效果；涉及动画时分别观察首次显示和用户操作后的变化。涉及持续动画或复杂区域过渡的性能改动，确需取证时检查实际渲染路径（主线程、样式重算、布局、Paint 与进程 GPU 占用，零 Paint 不等于零 GPU 成本），未实测不宣称性能提升。

## Wingmate 开发调试

先从 Wingmate 仓库启动 pnpm dev。再在本项目执行 pnpm dev:dsh；项目位于仓库外时传入 --runtime <Wingmate 仓库>/work/dev/wingmate/runtime.json。脚本通过开发版 CLI 获取专用本机会话，自动编译到 dist 并调用官方管理器刷新项目根目录链接。退出时关闭源码监听并撤销专用会话，最后编译的开发链接保留在开发环境中。正常使用环境通过“编译并更新”更新链接，不运行此命令。

作为新插件模板使用时，修改 package.json 的 name、cordis.patch.yml 的名称及 id、src/types.ts 的 pluginName，并同步标题、图标和 README。客户端 factory 自动读取包名。开发调试和正式构建共用构建脚本，写入同一个 dist 目录。

修改构建脚本后重启开发命令；修改依赖后先完成 pnpm install。源码与语言资源保存后自动更新，首次从成品切换到开发链接若返回 restart-required，按提示重启开发后台后继续。
