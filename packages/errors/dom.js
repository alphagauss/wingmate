/**
 * Wingmate 统一错误浮窗、历史按钮与原位错误条的零依赖 DOM 实现。
 * 复用 ../motion/core.js 的有界裁剪揭示、横纵向平滑补位与表面退出动效。
 */

import {
  animateSurfaceExit,
  attachLayoutFlow,
  createContentReveal,
  prefersReducedMotion,
  readMotionDurationMs,
  readMotionEasing,
} from '../motion/core.js';
import {
  copyErrorText,
  copyableError,
  getWindowErrorCenter,
  normalizeError,
} from './core.js';

const COPY_FEEDBACK_MS = 1800;
const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"], dialog[open]';
const hostRefs = new WeakMap();

const ALERT_ICON_SVG =
  '<svg class="wm-error-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>';
const CHEVRON_ICON_SVG =
  '<svg class="wm-error-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
const CLOSE_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';

function createButton(text, className, onClick, attrs = {}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className ? `wm-error-btn ${className}` : 'wm-error-btn';
  if (text) button.textContent = text;
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) {
      button.setAttribute(key, String(value));
    }
  }
  if (onClick) button.addEventListener('click', onClick);
  return button;
}

function captureFocusTarget(node) {
  return node instanceof HTMLElement && node.isConnected ? node : null;
}

function restoreFocusTarget(target, avoidRoot) {
  if (
    target &&
    target.isConnected &&
    !avoidRoot.contains(target) &&
    !target.closest('[inert], [hidden], [aria-hidden="true"]')
  ) {
    target.focus?.({ preventScroll: true });
  }
}

function animateEnter(element, offsetY = -4) {
  if (
    !element ||
    document.hidden ||
    prefersReducedMotion() ||
    typeof element.animate !== 'function'
  ) {
    return null;
  }
  const duration = readMotionDurationMs(
    '--ds-transition-duration',
    200,
    element,
  );
  if (duration <= 0) return null;
  return element.animate(
    [
      { opacity: 0, transform: `translateY(${offsetY}px)` },
      { opacity: 1, transform: 'none' },
    ],
    {
      duration,
      easing: readMotionEasing(
        '--wm-ease-emphasized',
        'cubic-bezier(0.16, 1, 0.3, 1)',
        element,
      ),
    },
  );
}

function createErrorCard(report, historical, callbacks) {
  const section = document.createElement('section');
  section.className = 'wm-error-card';
  section.dataset.errorId = report.id;
  section.setAttribute('aria-label', report.title);

  const heading = document.createElement('div');
  heading.className = 'wm-error-card-heading';
  heading.dataset.errorHeading = '';
  heading.innerHTML = ALERT_ICON_SVG;

  const body = document.createElement('div');
  body.className = 'wm-error-card-body';

  const summaryBtn = document.createElement('button');
  summaryBtn.type = 'button';
  summaryBtn.className = 'wm-error-card-summary';

  const titleEl = document.createElement('span');
  titleEl.className = 'wm-error-card-title';
  summaryBtn.append(titleEl);

  const actions = document.createElement('div');
  actions.className = 'wm-error-card-actions';

  const detailsBtn = createButton('', '', () => setExpanded(!expanded));
  const detailsText = document.createElement('span');
  detailsText.textContent = '详情';
  const chevronWrap = document.createElement('span');
  chevronWrap.innerHTML = CHEVRON_ICON_SVG;
  const chevronSvg = chevronWrap.firstElementChild;
  detailsBtn.append(detailsText, chevronSvg);

  const copyBtn = createButton('复制', '', () => void handleCopy());
  const countEl = document.createElement('span');
  countEl.className = 'wm-error-count';
  countEl.hidden = true;

  actions.append(detailsBtn, copyBtn, countEl);

  const sourceEl = document.createElement('span');
  sourceEl.className = 'wm-error-source';
  sourceEl.hidden = true;

  const previewEl = document.createElement('span');
  previewEl.className = 'wm-error-preview';
  previewEl.hidden = true;

  body.append(summaryBtn, actions, sourceEl, previewEl);

  const dismissCol = document.createElement('div');
  dismissCol.className = 'wm-error-card-dismiss';

  const dismissBtn = createButton('关闭', 'wm-error-btn-ghost', () =>
    callbacks.onDismiss(currentReport.id),
  );
  const ignoreBtn = createButton('忽略', 'wm-error-btn-ghost', () =>
    callbacks.onIgnore(currentReport.id),
  );
  dismissCol.append(dismissBtn, ignoreBtn);

  heading.append(body, dismissCol);

  const detailsBox = document.createElement('section');
  detailsBox.className = 'wm-error-details';
  detailsBox.tabIndex = 0;
  detailsBox.setAttribute('aria-label', '详情');
  const diagnosticPre = document.createElement('pre');
  diagnosticPre.className = 'wm-error-diagnostic';
  detailsBox.append(diagnosticPre);

  const reveal = createContentReveal(detailsBox, { open: false });

  section.append(heading, reveal.element);

  let currentReport = report;
  let currentHistorical = historical;
  let expanded = false;
  let hovered = false;
  let focused = false;
  let copying = false;
  let copyTimer = null;
  let copyDeadline = null;
  let disposed = false;

  function syncPause() {
    if (currentHistorical) {
      callbacks.onPause(currentReport.id, false);
      return;
    }
    callbacks.onPause(currentReport.id, expanded || hovered || focused);
  }

  function setExpanded(next) {
    expanded = Boolean(next);
    if (expanded) {
      const rect = heading.getBoundingClientRect();
      const maxHeight = Math.max(
        64,
        Math.min(224, (window.innerHeight || 600) - rect.bottom - 24),
      );
      detailsBox.style.maxHeight = `${maxHeight}px`;
    }
    reveal.setOpen(expanded);
    detailsBtn.setAttribute('aria-expanded', String(expanded));
    detailsBtn.setAttribute('aria-label', expanded ? '收起详情' : '详情');
    chevronSvg?.setAttribute('data-open', String(expanded));
    if (currentHistorical) {
      summaryBtn.setAttribute('aria-expanded', String(expanded));
    } else {
      summaryBtn.removeAttribute('aria-expanded');
    }
    syncPause();
  }

  function expireCopy() {
    if (copyDeadline !== null && Date.now() >= copyDeadline) {
      copyDeadline = null;
      clearTimeout(copyTimer);
      copyTimer = null;
      copyBtn.textContent = '复制';
    }
  }

  async function handleCopy() {
    if (copying) return;
    copying = true;
    let label = '已复制';
    try {
      await copyErrorText(currentReport);
    } catch {
      label = '复制失败';
    }
    if (disposed) return;
    copying = false;
    copyBtn.textContent = label;
    clearTimeout(copyTimer);
    if (label === '已复制') {
      copyDeadline = Date.now() + COPY_FEEDBACK_MS;
      copyTimer = setTimeout(expireCopy, COPY_FEEDBACK_MS);
    } else {
      copyDeadline = null;
      copyTimer = null;
    }
  }

  summaryBtn.addEventListener('click', () => {
    if (window.getSelection?.()?.toString()) return;
    if (currentHistorical) setExpanded(!expanded);
    else callbacks.onDismiss(currentReport.id);
  });

  section.addEventListener('mouseenter', () => {
    hovered = true;
    syncPause();
  });
  section.addEventListener('mouseleave', () => {
    hovered = false;
    syncPause();
  });
  section.addEventListener('focusin', () => {
    focused = true;
    syncPause();
  });
  section.addEventListener('focusout', (event) => {
    if (!section.contains(event.relatedTarget)) {
      focused = false;
      syncPause();
    }
  });
  document.addEventListener('visibilitychange', expireCopy);

  function update(nextReport, nextHistorical) {
    currentReport = nextReport;
    currentHistorical = nextHistorical;
    section.setAttribute('aria-label', nextReport.title);
    titleEl.textContent = nextReport.title;
    summaryBtn.setAttribute(
      'aria-label',
      nextHistorical ? nextReport.title : `关闭：${nextReport.title}`,
    );
    if (nextHistorical) {
      summaryBtn.setAttribute('aria-expanded', String(expanded));
    } else {
      summaryBtn.removeAttribute('aria-expanded');
    }
    sourceEl.textContent = nextReport.source;
    sourceEl.hidden = !nextReport.source;
    previewEl.textContent = nextReport.details;
    previewEl.hidden = !nextReport.details;
    countEl.textContent = `重复 ${nextReport.count} 次`;
    countEl.hidden = nextReport.count <= 1;
    dismissBtn.hidden = nextHistorical;
    ignoreBtn.setAttribute('aria-label', `忽略：${nextReport.title}`);
    diagnosticPre.textContent = copyableError(nextReport);
    syncPause();
  }

  update(report, historical);
  setExpanded(false);

  return {
    element: section,
    update,
    reveal() {
      section.scrollIntoView?.({ block: 'nearest' });
      setExpanded(true);
    },
    destroy() {
      disposed = true;
      clearTimeout(copyTimer);
      document.removeEventListener('visibilitychange', expireCopy);
      callbacks.onPause(currentReport.id, false);
      reveal.destroy();
    },
  };
}

/** 在当前页面或指定容器内挂载统一错误浮窗宿主（同中心窗口级默认单例）。 */
export function mountErrorHost(options = {}) {
  if (typeof document === 'undefined') return () => {};
  const center = options.center ?? getWindowErrorCenter();
  const container = options.container ?? null;

  if (!container) {
    const existing = hostRefs.get(center);
    if (existing) {
      existing.count += 1;
      return () => {
        existing.count -= 1;
        if (existing.count <= 0) {
          hostRefs.delete(center);
          existing.dispose();
        }
      };
    }
  }

  const mount = document.createElement('div');
  mount.className = 'wm-error-host-mount';
  mount.dataset.wmErrorHost = '';
  if (options.topOffset) {
    mount.style.setProperty('--wm-error-top', options.topOffset);
  }
  if (container) {
    mount.style.position = 'absolute';
    mount.style.inset = `${options.topOffset || '12px'} 12px auto auto`;
    mount.style.maxHeight = `calc(100% - ${options.topOffset || '12px'} - 12px)`;
    mount.style.width = 'min(380px, calc(100% - 24px))';
  } else {
    mount.setAttribute('popover', 'manual');
  }

  const aside = document.createElement('aside');
  aside.className = 'wm-error-host';
  aside.setAttribute('aria-label', options.label || '错误提示');

  const historyHeader = document.createElement('div');
  historyHeader.className = 'wm-error-history-header';
  historyHeader.hidden = true;
  const historyTitle = document.createElement('span');
  historyTitle.className = 'wm-error-history-title';
  const clearBtn = createButton('清空', 'wm-error-btn-ghost', () =>
    center.clearErrors(),
  );
  const closeHistoryBtn = createButton(
    '',
    'wm-error-btn-ghost wm-error-btn-icon',
    () => center.setErrorHistoryOpen(false),
    { 'aria-label': '关闭错误历史', title: '关闭错误历史' },
  );
  closeHistoryBtn.innerHTML = CLOSE_ICON_SVG;
  historyHeader.append(historyTitle, clearBtn, closeHistoryBtn);

  const list = document.createElement('div');
  list.className = 'wm-error-list';
  list.id = 'wm-error-history-list';
  list.setAttribute('data-scroll-viewport', '');
  list.setAttribute('aria-live', 'polite');
  list.setAttribute('aria-relevant', 'additions');

  aside.append(historyHeader, list);
  mount.append(aside);

  const cards = new Map();
  const paused = new Set();
  let attached = false;
  let closingAnimation = null;
  let disposeLayout = null;
  let dialogObserver = null;
  let countdownTimer = null;
  let lastTick = 0;
  let lastRevealRef = null;
  let historyListenersActive = false;
  let focusReturn = null;
  let activeFocused = null;

  const callbacks = {
    onDismiss: (id) => center.dismissError(id),
    onIgnore: (id) => center.ignoreError(id),
    onPause: (id, value) => {
      if (value) paused.add(id);
      else paused.delete(id);
    },
  };

  aside.addEventListener('focusin', (event) => {
    if (
      !(event.relatedTarget instanceof Node) ||
      !aside.contains(event.relatedTarget)
    ) {
      focusReturn = captureFocusTarget(event.relatedTarget);
    }
    activeFocused = event.target instanceof HTMLElement ? event.target : null;
  });
  aside.addEventListener('focusout', (event) => {
    if (
      event.relatedTarget instanceof Node &&
      !aside.contains(event.relatedTarget)
    ) {
      activeFocused = null;
      focusReturn = null;
    }
  });

  function placeMount() {
    if (container) {
      if (mount.parentElement !== container) container.append(mount);
      return;
    }
    const dialogs = Array.from(
      document.querySelectorAll(DIALOG_SELECTOR),
    ).filter(
      (dialog) =>
        !dialog.closest(
          '[inert], [hidden], [aria-hidden="true"], [data-state="closed"]',
        ),
    );
    const parent = dialogs[dialogs.length - 1] ?? document.body;
    if (mount.parentElement !== parent) {
      parent.append(mount);
      mount.removeAttribute('aria-hidden');
      if (typeof mount.showPopover === 'function') {
        try {
          if (!mount.matches(':popover-open')) mount.showPopover();
          delete mount.dataset.inDialog;
        } catch {
          mount.dataset.inDialog = parent === document.body ? 'false' : 'true';
        }
      } else {
        mount.dataset.inDialog = parent === document.body ? 'false' : 'true';
      }
    }
  }

  function ensureAttached() {
    if (closingAnimation) {
      closingAnimation.cancel();
      closingAnimation = null;
      aside.removeAttribute('data-closing');
      aside.removeAttribute('aria-hidden');
      aside.inert = false;
    }
    if (attached) return;
    attached = true;
    aside.removeAttribute('data-closing');
    aside.removeAttribute('aria-hidden');
    aside.inert = false;
    placeMount();
    disposeLayout = attachLayoutFlow(list);
    animateEnter(aside, -4);
    if (!container && typeof MutationObserver === 'function') {
      dialogObserver = new MutationObserver((mutations) => {
        const relevant = mutations.some((mutation) => {
          if (mutation.type === 'attributes') {
            return (
              mutation.target instanceof Element &&
              (mutation.target.matches(DIALOG_SELECTOR) ||
                Boolean(mutation.target.querySelector(DIALOG_SELECTOR)))
            );
          }
          return [...mutation.addedNodes, ...mutation.removedNodes].some(
            (node) =>
              node instanceof Element &&
              (node.matches(DIALOG_SELECTOR) ||
                Boolean(node.querySelector(DIALOG_SELECTOR))),
          );
        });
        if (relevant) placeMount();
      });
      dialogObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'open',
          'data-state',
          'aria-hidden',
          'hidden',
          'inert',
        ],
      });
    }
  }

  function detachImmediate() {
    if (!attached) return;
    attached = false;
    closingAnimation?.cancel();
    closingAnimation = null;
    dialogObserver?.disconnect();
    dialogObserver = null;
    disposeLayout?.();
    disposeLayout = null;
    for (const entry of cards.values()) entry.destroy();
    cards.clear();
    list.replaceChildren();
    if (typeof mount.hidePopover === 'function') {
      try {
        if (mount.matches(':popover-open')) mount.hidePopover();
      } catch {
        // Ignore if already closed or unsupported.
      }
    }
    mount.remove();
    if (activeFocused && !activeFocused.isConnected) {
      restoreFocusTarget(focusReturn, mount);
      activeFocused = null;
      focusReturn = null;
    }
  }

  function startDetach() {
    if (!attached) return;
    aside.dataset.closing = 'true';
    aside.setAttribute('aria-hidden', 'true');
    aside.inert = true;
    const animation = animateSurfaceExit(aside, { offsetY: -4 });
    if (!animation) {
      detachImmediate();
      return;
    }
    closingAnimation = animation;
    animation.finished
      .then(() => {
        if (closingAnimation === animation) detachImmediate();
      })
      .catch(() => {
        if (closingAnimation === animation) closingAnimation = null;
      });
  }

  function isInsideHost(event) {
    return event
      .composedPath()
      .some(
        (node) =>
          node === mount ||
          (node instanceof Element &&
            Boolean(node.closest('[data-error-history-button]'))),
      );
  }

  const onOutsidePointer = (event) => {
    if (!isInsideHost(event)) center.setErrorHistoryOpen(false);
  };
  const onOutsideFocus = (event) => {
    if (!isInsideHost(event)) center.setErrorHistoryOpen(false);
  };
  const onEscape = (event) => {
    if (
      event.key !== 'Escape' ||
      event.defaultPrevented ||
      mount.querySelector('[role="menu"]')
    ) {
      return;
    }
    event.preventDefault();
    if (!event.isComposing && event.keyCode !== 229) {
      center.setErrorHistoryOpen(false);
    }
  };
  const onWindowBlur = () => center.setErrorHistoryOpen(false);
  const onVisibilityHide = () => {
    if (document.hidden) center.setErrorHistoryOpen(false);
  };

  function setHistoryListeners(enabled) {
    if (enabled === historyListenersActive) return;
    historyListenersActive = enabled;
    if (enabled) {
      document.addEventListener('pointerdown', onOutsidePointer, true);
      document.addEventListener('focusin', onOutsideFocus);
      window.addEventListener('keydown', onEscape, true);
      window.addEventListener('blur', onWindowBlur);
      document.addEventListener('visibilitychange', onVisibilityHide);
    } else {
      document.removeEventListener('pointerdown', onOutsidePointer, true);
      document.removeEventListener('focusin', onOutsideFocus);
      window.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityHide);
    }
  }

  const updateCountdown = () => {
    const now = performance.now();
    const active =
      document.hasFocus() &&
      document.visibilityState === 'visible' &&
      !mount.querySelector('[role="menu"]');
    if (active && lastTick > 0) {
      center.elapseErrors(now - lastTick, paused);
    }
    lastTick = now;
  };

  function setCountdown(enabled) {
    if (enabled && !countdownTimer) {
      lastTick = performance.now();
      countdownTimer = setInterval(updateCountdown, 250);
      window.addEventListener('focus', updateCountdown);
      window.addEventListener('blur', updateCountdown);
      document.addEventListener('visibilitychange', updateCountdown);
    } else if (!enabled && countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
      lastTick = 0;
      window.removeEventListener('focus', updateCountdown);
      window.removeEventListener('blur', updateCountdown);
      document.removeEventListener('visibilitychange', updateCountdown);
    }
  }

  function render(state) {
    const history = state.historyOpen && state.reports.length > 0;
    const shown = history
      ? state.reports
      : state.reports.filter((report) => report.visible);
    const hasVisibleToasts = !history && shown.length > 0;

    setHistoryListeners(history);
    setCountdown(hasVisibleToasts);

    if (!shown.length) {
      if (attached) startDetach();
      return;
    }

    ensureAttached();
    historyHeader.hidden = !history;
    if (history) {
      historyTitle.textContent = `最近错误（${state.reports.length}）`;
    }

    const activeIds = new Set(shown.map((report) => report.id));
    for (const [id, entry] of [...cards]) {
      if (!activeIds.has(id)) {
        entry.destroy();
        entry.element.remove();
        cards.delete(id);
      }
    }

    for (let index = 0; index < shown.length; index += 1) {
      const report = shown[index];
      let entry = cards.get(report.id);
      if (!entry) {
        entry = createErrorCard(report, history, callbacks);
        cards.set(report.id, entry);
        animateEnter(entry.element, -4);
      } else {
        entry.update(report, history);
      }
      const currentAtSlot = list.children[index];
      if (currentAtSlot !== entry.element) {
        list.insertBefore(entry.element, currentAtSlot ?? null);
      }
    }

    if (
      history &&
      state.historyTarget &&
      state.historyTarget !== lastRevealRef
    ) {
      lastRevealRef = state.historyTarget;
      cards.get(state.historyTarget.id)?.reveal();
    } else if (!state.historyTarget) {
      lastRevealRef = null;
    }

    if (
      activeFocused &&
      (!activeFocused.isConnected ||
        activeFocused.closest('[inert], [hidden], [aria-hidden="true"]'))
    ) {
      restoreFocusTarget(focusReturn, mount);
      activeFocused = null;
      focusReturn = null;
    }
  }

  const unsubscribe = center.subscribe(render);
  render(center.getState());

  const dispose = () => {
    unsubscribe();
    setHistoryListeners(false);
    setCountdown(false);
    detachImmediate();
  };

  if (!container) {
    hostRefs.set(center, { count: 1, dispose });
    return () => {
      const record = hostRefs.get(center);
      if (!record) return;
      record.count -= 1;
      if (record.count <= 0) {
        hostRefs.delete(center);
        record.dispose();
      }
    };
  }
  return dispose;
}

/** 挂载错误历史图标按钮；无历史记录时自动隐藏不占位。 */
export function mountErrorHistoryButton(container, options = {}) {
  if (!container || typeof document === 'undefined') return () => {};
  const center = options.center ?? getWindowErrorCenter();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = options.className
    ? `wm-error-history-btn ${options.className}`
    : 'wm-error-history-btn';
  button.dataset.errorHistoryButton = '';
  button.setAttribute('aria-controls', 'wm-error-history-list');
  if (options.compact) button.dataset.compact = 'true';
  if (options.wide) button.dataset.wide = 'true';
  button.hidden = true;

  const labelWrap = document.createElement('span');
  labelWrap.className = 'wm-error-history-btn-label';
  labelWrap.innerHTML = ALERT_ICON_SVG;
  const textSpan = document.createElement('span');
  if (options.wide) {
    textSpan.textContent = '最近错误';
    labelWrap.append(textSpan);
  }
  const countSpan = document.createElement('span');
  button.append(labelWrap, countSpan);

  const onClick = () => {
    const state = center.getState();
    center.setErrorHistoryOpen(!state.historyOpen);
  };
  button.addEventListener('click', onClick);

  const render = (state) => {
    const count = state.reports.length;
    button.hidden = count === 0;
    if (!count) return;
    const label = `最近错误（${count}）`;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-expanded', String(state.historyOpen));
    countSpan.textContent = String(count);
  };

  if (options.prepend) container.prepend(button);
  else container.append(button);

  const unsubscribe = center.subscribe(render);
  render(center.getState());

  return () => {
    unsubscribe();
    button.removeEventListener('click', onClick);
    button.remove();
  };
}

/**
 * 原位错误条（纯 DOM 入口）：用有界裁剪揭示平滑展开。
 * 支持两种详情交互：提供 `center` 时跳转错误历史卡片；否则直接在下方展开脱敏诊断并提供复制按钮。
 */
export function createInlineErrorNotice(container, options = {}) {
  const box = document.createElement('div');
  box.className = options.className
    ? `wm-error-notice ${options.className}`
    : 'wm-error-notice';
  box.setAttribute('role', 'alert');

  const row = document.createElement('div');
  row.className = 'wm-error-notice-row';
  row.innerHTML = ALERT_ICON_SVG;

  const summaryEl = document.createElement('span');
  summaryEl.className = 'wm-error-notice-summary';
  const actions = document.createElement('div');
  actions.className = 'wm-error-notice-actions';

  const detailsBtn = createButton('详情', 'wm-error-btn-ghost', null);
  detailsBtn.hidden = true;
  const copyBtn = createButton('复制', 'wm-error-btn-ghost', null);
  copyBtn.hidden = true;
  const closeBtn = createButton(
    '',
    'wm-error-btn-ghost wm-error-btn-icon',
    null,
    {
      'aria-label': '关闭提示',
      title: '关闭提示',
    },
  );
  closeBtn.innerHTML = CLOSE_ICON_SVG;
  closeBtn.hidden = !options.dismissible;

  actions.append(detailsBtn, copyBtn, closeBtn);
  row.append(summaryEl, actions);

  const detailsBox = document.createElement('section');
  detailsBox.className = 'wm-error-details';
  detailsBox.tabIndex = 0;
  detailsBox.setAttribute('aria-label', '错误详情');
  const detailsPre = document.createElement('pre');
  detailsPre.className = 'wm-error-diagnostic';
  detailsBox.append(detailsPre);
  const detailsReveal = createContentReveal(detailsBox, { open: false });

  box.append(row, detailsReveal.element);
  const outerReveal = createContentReveal(box, { open: false });
  container.append(outerReveal.element);

  const center = options.center ?? null;
  let current = null;
  let detailsOpen = false;
  let copyTimer = null;

  detailsBtn.addEventListener('click', () => {
    if (!current) return;
    if (center && current.identity) {
      center.showErrorNoticeDetails(current.identity, current.title, {
        source: current.source,
        description: current.details,
      });
      return;
    }
    detailsOpen = !detailsOpen;
    detailsReveal.setOpen(detailsOpen);
    detailsBtn.textContent = detailsOpen ? '收起' : '详情';
    detailsBtn.setAttribute('aria-expanded', String(detailsOpen));
  });

  copyBtn.addEventListener('click', async () => {
    if (!current) return;
    try {
      await copyErrorText({
        timestamp: current.timestamp,
        source: current.source,
        title: current.title,
        details: current.details,
      });
      copyBtn.textContent = '已复制';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.textContent = '复制';
      }, COPY_FEEDBACK_MS);
    } catch {
      copyBtn.textContent = '复制失败';
    }
  });

  closeBtn.addEventListener('click', () => {
    if (center && current?.identity) {
      center.dismissErrorNotice(current.identity);
    }
    clear();
  });

  function show(error, meta = {}) {
    if (!error) {
      clear();
      return;
    }
    const problem = normalizeError(error);
    const title = meta.title || problem.message;
    const detailText = [
      problem.message !== title ? problem.message : '',
      problem.code && problem.code !== 'client_error' ? problem.code : '',
      ...problem.fields.map(
        (field) => `${field.path.join('.')}: ${field.message}`,
      ),
      problem.details,
    ]
      .filter(Boolean)
      .join('\n\n');
    current = {
      title,
      source: meta.source || options.source || '',
      identity: meta.identity || '',
      details: detailText,
      timestamp: Date.now(),
    };
    summaryEl.textContent = title;
    const hasDetails = Boolean(detailText && detailText !== title);
    detailsBtn.hidden = !hasDetails && !(center && current.identity);
    copyBtn.hidden = Boolean(center && current.identity) || !hasDetails;
    detailsPre.textContent = copyableError(current);
    detailsOpen = false;
    detailsReveal.setOpen(false);
    detailsBtn.textContent = '详情';
    detailsBtn.setAttribute('aria-expanded', 'false');
    outerReveal.setOpen(true);
  }

  function clear() {
    current = null;
    detailsOpen = false;
    detailsReveal.setOpen(false);
    outerReveal.setOpen(false);
    clearTimeout(copyTimer);
    copyBtn.textContent = '复制';
  }

  return {
    element: outerReveal.element,
    show,
    clear,
    destroy() {
      clearTimeout(copyTimer);
      detailsReveal.destroy();
      outerReveal.destroy();
      outerReveal.element.remove();
    },
  };
}
