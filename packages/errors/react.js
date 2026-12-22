/**
 * 面向运行时注入 React（window.__ModuleLoader__）或普通 React 的统一错误组件工厂。
 * 复用 ../motion/react.js 与 ./dom.js，零静态 React 打包耦合，兼容轻量 mock React 测试环境。
 */

import { createMotionComponents } from '../motion/react.js';
import { getWindowErrorCenter } from './core.js';
import { mountErrorHost } from './dom.js';

export function createErrorComponents(react, defaultCenter) {
  const {
    createElement: h,
    useEffect,
    useRef,
    useState,
    useSyncExternalStore,
  } = react;
  const { ContentReveal } = createMotionComponents(react);
  const resolveCenter = (center) =>
    center ?? defaultCenter ?? getWindowErrorCenter();

  function useErrorStore(selector, center) {
    const store = resolveCenter(center);
    if (typeof useSyncExternalStore === 'function') {
      return useSyncExternalStore(
        store.subscribe,
        () => selector(store.getState()),
        () => selector(store.getState()),
      );
    }
    if (typeof useState === 'function' && typeof useEffect === 'function') {
      const [value, setValue] = useState(() => selector(store.getState()));
      useEffect(() => {
        const sync = () => setValue(selector(store.getState()));
        sync();
        return store.subscribe(sync);
      }, [store]);
      return value;
    }
    return selector(store.getState());
  }

  function ErrorHost({ center, topOffset, label, container } = {}) {
    const store = resolveCenter(center);
    useEffect?.(() => {
      return mountErrorHost({
        center: store,
        topOffset,
        label,
        container,
      });
    }, [store, topOffset, label, container]);
    return null;
  }

  function ErrorHistoryButton({
    center,
    wide = false,
    compact = false,
    className = '',
  } = {}) {
    const store = resolveCenter(center);
    const count = useErrorStore((state) => state.reports.length, store);
    const open = useErrorStore((state) => state.historyOpen, store);
    if (!count) return null;
    const label = `最近错误（${count}）`;
    return h(
      'button',
      {
        type: 'button',
        className: className
          ? `wm-error-history-btn ${className}`
          : 'wm-error-history-btn',
        'data-error-history-button': '',
        'data-compact': compact ? 'true' : undefined,
        'data-wide': wide ? 'true' : undefined,
        title: label,
        'aria-label': label,
        'aria-expanded': open,
        'aria-controls': 'wm-error-history-list',
        onClick: () => store.setErrorHistoryOpen(!open),
      },
      h(
        'span',
        { className: 'wm-error-history-btn-label' },
        h(
          'svg',
          {
            className: 'wm-error-icon',
            width: 14,
            height: 14,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          h('circle', { cx: 12, cy: 12, r: 9 }),
          h('path', { d: 'M12 8v5' }),
          h('path', { d: 'M12 16h.01' }),
        ),
        wide ? h('span', null, '最近错误') : null,
      ),
      h('span', null, String(count)),
    );
  }

  function ErrorNotice({
    identity,
    title,
    options,
    active = true,
    visible = true,
    mode = 'inline',
    dismissible = false,
    hasDetails = false,
    center,
    className = '',
    children,
  }) {
    const store = resolveCenter(center);
    const dismissed = useErrorStore(
      (state) =>
        Boolean(identity && state.notices.get(identity) === 'dismissed'),
      store,
    );
    const previous =
      typeof useRef === 'function' ? useRef(null) : { current: null };

    useEffect?.(() => {
      if (previous.current && (!active || previous.current !== identity)) {
        store.resolveErrorNotice(previous.current);
      }
      previous.current = active && identity ? identity : null;
      if (active && visible && mode !== 'inline' && identity) {
        store.reportErrorNotice(identity, title, options ?? {});
      }
    }, [store, active, visible, mode, identity, title, options]);

    if (mode === 'overlay') return null;
    const open = Boolean(active && visible && !(dismissible && dismissed));
    const showDetailsButton = Boolean(
      hasDetails || options?.description || options?.error,
    );
    return h(
      ContentReveal,
      { open, transitionKey: identity || title },
      h(
        'div',
        {
          role: 'alert',
          className: className
            ? `wm-error-notice ${className}`
            : 'wm-error-notice',
        },
        h(
          'div',
          { className: 'wm-error-notice-row' },
          h(
            'svg',
            {
              className: 'wm-error-icon',
              width: 14,
              height: 14,
              viewBox: '0 0 24 24',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.8,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': 'true',
            },
            h('circle', { cx: 12, cy: 12, r: 9 }),
            h('path', { d: 'M12 8v5' }),
            h('path', { d: 'M12 16h.01' }),
          ),
          h('span', { className: 'wm-error-notice-summary' }, title),
          (showDetailsButton || dismissible) &&
            h(
              'div',
              { className: 'wm-error-notice-actions' },
              showDetailsButton &&
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wm-error-btn wm-error-btn-ghost',
                    onClick: () =>
                      store.showErrorNoticeDetails(
                        identity || '',
                        title,
                        options ?? {},
                      ),
                  },
                  '详情',
                ),
              dismissible &&
                h(
                  'button',
                  {
                    type: 'button',
                    className:
                      'wm-error-btn wm-error-btn-ghost wm-error-btn-icon',
                    'aria-label': '关闭提示',
                    title: '关闭提示',
                    onClick: () => {
                      if (identity) store.dismissErrorNotice(identity);
                    },
                  },
                  h(
                    'svg',
                    {
                      width: 13,
                      height: 13,
                      viewBox: '0 0 24 24',
                      fill: 'none',
                      stroke: 'currentColor',
                      strokeWidth: 1.8,
                      strokeLinecap: 'round',
                      strokeLinejoin: 'round',
                      'aria-hidden': 'true',
                    },
                    h('path', { d: 'M18 6 6 18M6 6l12 12' }),
                  ),
                ),
            ),
        ),
        children || null,
      ),
    );
  }

  return {
    useErrorStore,
    ErrorHost,
    ErrorHistoryButton,
    ErrorNotice,
  };
}
