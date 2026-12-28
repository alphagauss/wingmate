/** 面向运行时注入 React 或普通 React 的极薄动效组件工厂，零外部 React 打包耦合。 */

import {
  LOADING_DELAY_MS,
  LayoutMotion,
  Motion,
  attachLayoutFlow,
  installMotionVisibility,
  readScrollViewportBottom,
} from './core.js';

export function createMotionComponents(react) {
  const {
    Component,
    createContext,
    createElement: h,
    createRef,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
  } = react;

  const LayoutContext =
    typeof createContext === 'function' ? createContext(undefined) : null;

  function useLayoutRegistration() {
    return LayoutContext && typeof useContext === 'function'
      ? useContext(LayoutContext)
      : undefined;
  }

  function useMotionVisibility() {
    useEffect?.(() => installMotionVisibility(), []);
  }

  /**
   * 异步加载防闪烁延迟钩子：pending 持续超过 delayMs 后才显示加载态；
   * 一旦 pending 变为 false，同一渲染帧立即返回 false，不做人为最短展示时长拖延。
   */
  function useDelayedPending(pending, delayMs = LOADING_DELAY_MS) {
    const [visible, setVisible] = useState(() =>
      Boolean(pending && delayMs <= 0),
    );
    useEffect?.(() => {
      if (!pending) {
        setVisible(false);
        return undefined;
      }
      if (delayMs <= 0) {
        setVisible(true);
        return undefined;
      }
      setVisible(false);
      const timer = setTimeout(() => setVisible(true), delayMs);
      return () => clearTimeout(timer);
    }, [pending, delayMs]);
    return Boolean(pending && visible);
  }

  /** 卡片/区块纵向或网格布局补位作用域；首次挂载仅建立基线，不播入场动画。 */
  function LayoutGroup({ active = true, className = '', children, ...props }) {
    const [layout] = useState(
      () => new LayoutMotion({ resetOnWidthChange: true }),
    );
    const root =
      typeof useRef === 'function' ? useRef(null) : { current: null };
    useLayoutEffect?.(() => {
      if (active && root.current) return layout.connect(root.current);
      return undefined;
    }, [active, layout]);
    const container = h(
      'div',
      {
        ...props,
        ref: root,
        className: className
          ? `wm-layout-scope ${className}`
          : 'wm-layout-scope',
      },
      children,
    );
    return LayoutContext
      ? h(LayoutContext.Provider, { value: layout.register }, container)
      : container;
  }

  /** 自动衔接直接子项的横向或纵向布局位移，适用于按钮组、工具条、表单行与卡片堆叠。 */
  function LayoutFlow({
    active = true,
    resetOnWidthChange = false,
    resetKey,
    className = '',
    children,
    ...props
  }) {
    const root =
      typeof useRef === 'function' ? useRef(null) : { current: null };
    useLayoutEffect?.(() => {
      if (!active || !root.current) return undefined;
      return attachLayoutFlow(root.current, { resetOnWidthChange });
    }, [active, resetOnWidthChange, resetKey]);
    return h(
      'div',
      {
        ...props,
        ref: root,
        className: className
          ? `wm-layout-scope ${className}`
          : 'wm-layout-scope',
      },
      children,
    );
  }

  /** 将块级卡片或区域注册进最近的 LayoutGroup 作用域。 */
  function LayoutItem({ className = '', children, ...props }) {
    const register = useLayoutRegistration();
    const ref = typeof useRef === 'function' ? useRef(null) : { current: null };
    useLayoutEffect?.(() => {
      if (register && ref.current) return register(ref.current);
      return undefined;
    }, [register]);
    return h(
      'div',
      { ...props, ref, className: className || undefined },
      children,
    );
  }

  /** 局部内容的有界裁剪揭示：外框一次提交目标高度，视口与内容反向 translate，退出即刻 inert。 */
  const ContentReveal =
    typeof Component === 'function' && typeof createRef === 'function'
      ? class ContentReveal extends Component {
          constructor(props) {
            super(props);
            this.state = {
              present: Boolean(props.open),
              lastChildren: props.open ? props.children : null,
            };
            this.shell = createRef();
            this.viewport = createRef();
            this.content = createRef();
            this.motion = null;
          }

          static getDerivedStateFromProps(props, state) {
            if (
              props.open &&
              (!state.present || state.lastChildren !== props.children)
            ) {
              return { present: true, lastChildren: props.children };
            }
            return null;
          }

          getSnapshotBeforeUpdate(previous) {
            const prevActive = previous.active !== false;
            const nextActive = this.props.active !== false;
            if (
              !prevActive ||
              !nextActive ||
              (Boolean(previous.open) === Boolean(this.props.open) &&
                previous.transitionKey === this.props.transitionKey)
            ) {
              return null;
            }
            const shell = this.shell.current;
            const viewport = this.viewport.current;
            const content = this.content.current;
            if (
              !shell ||
              !viewport ||
              !content ||
              !shell.getClientRects ||
              !shell.getClientRects().length
            ) {
              return null;
            }
            const rect = content.getBoundingClientRect();
            return {
              height: this.motion
                ? Math.max(
                    0,
                    viewport.getBoundingClientRect().bottom - rect.top,
                  )
                : previous.open
                  ? shell.getBoundingClientRect().height
                  : 0,
              contentHeight: rect.height,
            };
          }

          componentDidUpdate(_previous, _state, snapshot) {
            const active = this.props.active !== false;
            if (!active) {
              if (this.motion) this.motion.finish();
              else if (!this.props.open && this.state.present) {
                this.setState({ present: false, lastChildren: null });
              }
              return;
            }
            if (!snapshot) {
              if (!this.props.open && !this.motion && this.state.present) {
                this.setState({ present: false, lastChildren: null });
              }
              return;
            }
            this.motion?.finish(false);
            const shell = this.shell.current;
            const viewport = this.viewport.current;
            const content = this.content.current;
            if (!shell || !viewport || !content) return;

            shell.style.height = this.props.open ? '' : '0px';
            const height = content.getBoundingClientRect().height;
            const width = shell.getBoundingClientRect().width;
            const toHeight = this.props.open ? height : 0;
            const bottom = readScrollViewportBottom(shell);
            const visibleHeight = Math.min(
              Math.max(snapshot.contentHeight, height),
              Math.max(0, bottom - shell.getBoundingClientRect().top),
            );

            const motion = new Motion(() => {
              this.motion = null;
              if (!this.props.open && this.state.present) {
                this.setState({ present: false, lastChildren: null });
              }
            });
            this.motion = motion;

            motion.style(shell, 'height', `${toHeight}px`);
            motion.style(shell, 'overflow', 'visible');
            motion.style(viewport, 'position', 'absolute');
            motion.style(viewport, 'width', '100%');
            motion.style(viewport, 'overflow', 'hidden');

            const from = Math.min(snapshot.height, visibleHeight);
            const to = Math.min(toHeight, visibleHeight);
            if (Math.abs(from - to) >= 0.5 && visibleHeight > 0) {
              motion.style(viewport, 'height', `${visibleHeight}px`);
              motion.animate(viewport, [
                { translate: `0 ${from - visibleHeight}px` },
                { translate: `0 ${to - visibleHeight}px` },
              ]);
              motion.animate(content, [
                { translate: `0 ${visibleHeight - from}px` },
                { translate: `0 ${visibleHeight - to}px` },
              ]);
            }

            const finish = () => motion.finish();
            const onScroll = (event) => {
              const target = event?.target;
              if (
                target === window ||
                target === document ||
                (target &&
                  target !== shell &&
                  typeof target.contains === 'function' &&
                  target.contains(shell))
              ) {
                finish();
              }
            };
            const observer =
              typeof ResizeObserver === 'function'
                ? new ResizeObserver(() => {
                    if (
                      Math.abs(shell.getBoundingClientRect().width - width) >=
                        0.5 ||
                      Math.abs(
                        content.getBoundingClientRect().height - height,
                      ) >= 0.5
                    ) {
                      finish();
                    }
                  })
                : null;
            observer?.observe(shell);
            observer?.observe(content);
            window.addEventListener('scroll', onScroll, true);
            window.addEventListener('resize', finish);
            motion.cleanup(() => {
              observer?.disconnect();
              window.removeEventListener('scroll', onScroll, true);
              window.removeEventListener('resize', finish);
            });
            motion.start();
          }

          componentWillUnmount() {
            this.motion?.finish(false);
          }

          render() {
            const { open, children, className = '' } = this.props;
            return h(
              'div',
              {
                ref: this.shell,
                'data-state': open ? 'open' : 'closed',
                'aria-hidden': !open || undefined,
                inert: !open,
                className: className
                  ? `wm-reveal-shell ${className}`
                  : 'wm-reveal-shell',
                style: open ? undefined : { height: 0 },
              },
              h(
                'div',
                { ref: this.viewport, className: 'wm-reveal-viewport' },
                h(
                  'div',
                  { ref: this.content, className: 'wm-reveal-content' },
                  open
                    ? children
                    : this.state.present
                      ? this.state.lastChildren
                      : null,
                ),
              ),
            );
          }
        }
      : function ContentRevealFallback({ open, children, className = '' }) {
          return open
            ? h(
                'div',
                {
                  'data-state': 'open',
                  className: className
                    ? `wm-reveal-shell ${className}`
                    : 'wm-reveal-shell',
                },
                children,
              )
            : null;
        };

  return {
    LayoutGroup,
    LayoutFlow,
    LayoutItem,
    ContentReveal,
    useLayoutRegistration,
    useMotionVisibility,
    useDelayedPending,
  };
}
