# UI 与动效约定

本文件定义 Wingmate 除上游 DSH 源码外的跨端 UI 动效规范，涵盖桌面前端、启动与网关页、随包插件、独立插件以及 Android 原生界面。视觉组件和主题规则仍以目标 DSH 版本为准。

## 优先级与复用边界

1. **优先复用 DSH 宿主能力**：运行在 DSH Web 内的插件，弹窗、菜单、开关、分段切换、列表增删重排和加载态优先使用 `@deepseek-ai/dsh-client-ui-primitives`（`Modal`、`Menu`、`Switch`、`SegmentedControl`、`SegmentedTabs`、`AnimatedRows`、`StateDot`、`Tooltip`、`Toast`、`DisclosureRow`），不在业务代码重复实现同类动效。
2. **承接宿主 Token，补齐缺失语义**：CSS 过渡优先读取 DSH 暴露的 `--ds-transition-duration*` 与 `--ds-ease-in-out`，独立页面、独立 Web 入口与 Android 原生端使用完全一致的回退值与常量，不手写零散毫秒数或随意曲线。
3. **克制与表达明确**：动效只服务于操作反馈、状态提示或空间关系，不增加装饰性弹跳或多动画并发叠加。进出场优先保持空间方向对应，但节奏按交互意图非对称——入场让视线看清来处，退场采用更短时长与加速撤离（`ease-in`）以保持干脆；高频下拉菜单选中即关不强求退场动画，与周围布局补位联动的折叠展开（`ContentReveal`）则双向保持同频（`160ms`）。

## 统一语义节奏与曲线

Web（桌面、启动/网关页、插件）与 Android 原生端共用同一套语义档位：

| 语义档位 | 时长 | 缓动曲线 | Web Token / 回退 | Android 常量 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| 微反馈 `feedback` | `100ms` | 标准对称 `cubic-bezier(0.4, 0, 0.2, 1)` | `var(--ds-transition-duration-fast, 100ms)` + `var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1))` | `100L` + `STANDARD` | 按钮/输入框/菜单项配色与边框反馈、悬浮按钮按压、加载遮罩淡出 |
| 锚定浮层 `popover` | 进入 `120ms`<br>退出 `100ms` | 进入快速落位 `cubic-bezier(0.2, 0.9, 0.3, 1)`<br>退出 `ease-in` | `--wm-duration-popover: 120ms` / `--wm-duration-popover-exit: 100ms` + `--wm-ease-popover` | `120L` / `100L` + `POPOVER` | 标题栏下拉面板（如远程连接浮窗）、下拉选择列表、菜单、角落错误浮窗 |
| 控件与布局 `control` | `160ms` | 强调快启缓收 `cubic-bezier(0.16, 1, 0.3, 1)` | `--wm-duration-control: 160ms` + `--wm-ease-emphasized` | `160L` + `EMPHASIZED` | 箭头旋转、分段滑块、折叠裁剪揭示、横纵向布局平滑补位 |
| 大型浮层与抽屉 `surface` | 进入 `200ms`<br>退出 `120ms` | 进入强调曲线<br>退出 `ease-in` | `var(--ds-transition-duration, 200ms)` / `--wm-duration-exit: 120ms` | `200L`（全屏页侧滑与手势回弹 `240L`，按剩余比例缩放且下限 `100L`） | 居中模态弹窗、侧栏/抽屉滑移、Android 全屏设置浮层 |
| 持续加载 `ongoing` | 旋转 `1s`<br>不定进度 `1.25s`<br>骨架 `2s` | `linear` / `--ds-ease-in-out` / `cubic-bezier(0.36, 0, 0.64, 1)` | 宿主内优先 DSH `StateDot`（`1.5s`） | 系统 `ProgressBar` | 同一加载态只保留单一清晰指示，不叠加扫光、呼吸点与描边弧并发 |

## 典型交互形态

- **居中模态弹窗**：对齐 DSH `Modal`，使用 `200ms` 纯 `opacity` 淡入，不缩放、不位移、不弹跳。
- **锚定浮层**：如标题栏下拉的远程连接面板、下拉选择列表与角落错误浮窗，不套用大面积模态/抽屉的 `200ms` `surface` 档位和长尾曲线；统一使用 `popover` 档位（进入 `120ms` + `--wm-ease-popover`，退出 `100ms` + `ease-in`）。
  - 下拉选择列表统一以层叠浮层弹出（宿主内使用 `Menu` + `portal`，独立 WebView 使用 `position: fixed` 锚定到触发器并在空间不足时自动翻转、内部滚动），不撑开文档流或拉伸所在容器与浮窗。
  - 同步挂载的页内小浮层可从 `opacity: 0` 加轻方向位移（`translateY(-4px) -> 0`）快速出现。
  - 点击后才创建独立子 WebView 或经历异步挂载的锚定浮窗（如桌面远程连接面板），冷启动本身已消耗感知响应时间，入场须以高初始不透明度（如 `opacity: 0.9 -> 1`）配合轻位移/微缩放（`translateY(-4px) scale(0.985) -> none`）立即呈现并快速落位，**禁止从 `opacity: 0` 淡入**；退出沿同一 `transform-origin` 做镜像反向收起（`none -> translateY(-4px) scale(0.985)` 与 `opacity: 1 -> 0`，`100ms` `popover-exit`），保持进退场有始有终。首帧应优先展示壳体，不等待非关键脚本模块加载，也不在首帧对隐藏区域同步执行布局测量。
- **抽屉与侧栏**：在稳定外壳上仅过渡 `transform` 与 `opacity`，进入使用 `200ms` 强调曲线、收起使用 `120ms` `ease-in`（带跟手拖动的全屏页侧滑按剩余比例缩放），不逐帧改变内容区宽度。
- **折叠展开与横纵向平滑补位**：
  - 遵循布局提交与视觉过渡分离，并以**上左为稳定锚点、仅下侧与右侧随局部伸缩补位**（不让正在操作的控件或上方/左侧参考区域漂移）。Web 与插件在状态边界一次提交真实尺寸：展开/折叠内容采用**有界裁剪揭示**（外框一次提交目标高度，内层视口与内容做反向合成层 `translate` 揭示，退出立即设置 `inert` 与 `aria-hidden` 并暂留最后一帧直至结束）；周围卡片、横向工具栏/按钮组与纵向列表采用**横纵向坐标补位**（通过不含动画的布局偏移计算 `dx`、`dy`，仅在合成层做 `translate` 衔接，屏外位移截断至可见滚动视口边缘；当收缩补位会导致 `translate` 临时超出最近滚动容器的内视口底边或右边时，动画会话期间对作用域施加临时 `overflow-y: clip` / `overflow-x: clip` 并在结束后自动还原，既防止自适应高度浮窗闪现滚动条，也不在宽裕页面中半空裁隐卡片）。**禁止将横纵向补位无门控地直接套在异步懒加载的整页或标签面板根容器上**，也禁止为常规文档流表单、状态块或页面区块添加挂载时的 `translateY` 浮现动画；首次页面进入、首次/再次切 Tab 的异步水合、数据刷新与滚动容器偏移变化（含内容收缩引起的浏览器 `scrollTop` 钳制）均须直接落位（未水合前保持补位停用或在水合完成与视图切换时同步重置基线），仅在用户显式交互引起的局部展开/收起、增删或提示显隐时播放补位过渡。
  - Android 原生端通过统一辅助方法触发局部布局过渡（先调用 `TransitionManager.endTransitions` 避免叠加，使用 `ChangeBounds` 配合可选 `Fade` 与 `EMPHASIZED` 插值器、`160ms`）。
- **列表增删重排**：DSH 宿主内优先使用 `AnimatedRows`。首次加载、视图状态缓存恢复、后台刷新、轮询与高频实时数据推送直接呈现结果，不重播入场或重排动画。
- **进度条**：确定进度通过 `transform: scaleX()` 在合成层更新，不对 `width` 做逐帧过渡；不定进度使用单条平滑滑块，不叠加额外高亮扫光。

## 性能、生命周期与无障碍约束

- **禁止重排属性与危险原语**：禁止 `transition: all`、`Document View Transition`、`flushSync`、全局平滑滚动，禁止逐帧过渡 `width`、`height`、`max-height`、`grid-template-rows`、`flex-grow`、`padding`、`margin`，禁止缩放文字或克隆昂贵内容树模拟展开，禁止以逐帧 React 状态驱动动画。
- **观测与业务解耦**：不在 `ResizeObserver`、尺寸测量或动画帧中反复触发解析、高亮、列表测量、数据请求或持久化；测量收敛在布局边界，保留内容实例、滚动位置与焦点，不用重挂载规避布局或动画问题。
- **重绘有界与图层节制**：悬停或聚焦配色变化限制在局部，不牵连整棵内容树或整张 WebView。遮罩、渐变、阴影与模糊须有界；禁止全局添加 `will-change` 或无依据强制提升合成层，仅在实测有效时局部使用并在结束后释放。
- **可取消、可接续与清理**：快速反向切换从当前视觉位置接续，不叠加旧动画；窗口缩放、滚动导致边界失效、切换隐藏或组件卸载时立即收尾，清理临时样式、监听与帧任务。
- **隐藏即停**：隐藏、折叠、不可见或页面切入后台（`document.hidden`）时，不只设置 `opacity: 0`，还须暂停 `infinite` 持续动画（旋转、骨架、不定进度条）并停止无用展示订阅与计时器；隐藏内容不参与点击与键盘导航，装饰副本不重复可访问文本或干扰选区。
- **减少动态效果**：Web 侧在 `@media (prefers-reduced-motion: reduce)` 下直接提交最终布局与静态反馈并停止持续循环动画；Android 侧遵守系统 `ValueAnimator.areAnimatorsEnabled()`，关闭动画时直接落位。

## 响应式与验收检查

- Web 与插件界面以 `390px` 视口宽度为窄屏基线，避免横向溢出、截断主操作或挤压正文；悬停态置于 `@media (hover: hover)`，`@media (pointer: coarse)` 下输入框字号不低于 `16px` 并保留易点触控目标；全页视图兼顾桌面顶栏（`--dsh-frame-top-clearance`）与移动端底部安全区（`env(safe-area-inset-bottom)`）。
- 验收时对照实际界面检查深浅主题、窄窗口（含 `390px` 基线）、键盘焦点、快速反向切换、隐藏页或后台切回以及减少动态效果；分别观察首次显示与用户操作后的变化。涉及持续动画或复杂区域过渡的性能改动，确需取证时按[运行时调试](runtime-debugging.md)检查实际渲染路径（主线程、样式重算、布局、Paint 与进程 GPU 占用），未实测不宣称性能提升。
