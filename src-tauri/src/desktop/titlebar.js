([address, instance, theme, dev, navigation, macos]) => {
  const home = instance === null;
  if (
    window !== window.top ||
    (home ? location.href : location.origin) !== address
  )
    return;
  if (window.__WINGMATE_TITLEBAR__) {
    window.__WINGMATE_TITLEBAR__.rebind(navigation);
    return;
  }

  const height = '40px';
  const invoke = (action) =>
    window.__TAURI_INTERNALS__.invoke('window_chrome', {
      action,
      instance,
      navigation,
    });
  const controls = document.createElement('div');
  controls.dataset.wingmateTitlebar = '';
  controls.toggleAttribute('data-macos', macos);
  if (home) controls.dataset.homeTheme = theme;
  const shadow = controls.attachShadow({ mode: 'open' });
  const layout = macos ? new CSSStyleSheet() : null;
  layout?.replaceSync(`
    #root {
      box-sizing: border-box;
      padding-top: ${height};
      background: var(--dsw-specific-sidebar-fill, Canvas);
    }
    :root {
      --dsh-frame-chrome-top: ${height};
      --dsh-frame-overlay-top: calc(${height} + 20px);
    }
    :root:has([data-wingmate-remote-header]) {
      --wingmate-local-drag-display: none;
    }
  `);
  const stylesheet = new CSSStyleSheet();
  stylesheet.replaceSync(`
      :host {
        position: fixed;
        inset: 0 0 auto;
        z-index: 1100;
        display: flex;
        justify-content: flex-end;
        height: ${height};
        pointer-events: none;
        color: var(--dsw-alias-label-primary, #0f1115);
        --caption-fill: var(--dsw-specific-sidebar-fill, #f9fafb);
      }
      :host([data-home-theme]) {
        --caption-fill: #ffffff;
      }
      :host([data-home-theme]:not([data-macos])) {
        background: var(--caption-fill);
      }
      :host([data-home-theme="dark"]) { --caption-fill: #151517; color: #f9fafb; }
      .drag {
        position: absolute;
        inset: 0 214px 0 0;
        pointer-events: auto;
        app-region: drag;
      }
      :host(:not([data-home-theme]):not([data-macos])) .drag { display: none; }
      :host([data-macos]) .drag {
        inset: 0 76px 0 88px;
        display: var(--wingmate-local-drag-display, block);
      }
      .status {
        position: absolute;
        inset: 0 145px 0 145px;
        align-content: center;
        text-align: center;
        font: 12px system-ui, sans-serif;
        app-region: drag;
      }
      :host([data-macos]) .status { inset-inline: 88px; }
      .buttons {
        display: flex;
        pointer-events: auto;
        app-region: no-drag;
      }
      button {
        display: grid;
        place-items: center;
        width: 46px;
        height: 100%;
        border: 0;
        border-radius: 0;
        padding: 0;
        background: transparent;
        color: inherit;
        transition: background-color var(--ds-transition-duration-fast, .1s)
          var(--ds-ease-in-out, cubic-bezier(.4, 0, .2, 1)),
          color var(--ds-transition-duration-fast, .1s)
          var(--ds-ease-in-out, cubic-bezier(.4, 0, .2, 1));
      }
      button svg { pointer-events: none; }
      button:hover { background: color-mix(in srgb, currentColor 13%, transparent); }
      button:active { background: color-mix(in srgb, currentColor 26%, transparent); }
      button:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
      button[data-action="close"]:hover { background: #e81123; color: white; }
      button[data-action="close"]:active { background: #e8112398; color: white; }
      .theme-toggle,
      .connections {
        width: 28px; height: 28px; align-self: center;
        border-radius: var(--dsw-radius-sm, 8px); cursor: pointer;
        color: var(--dsw-alias-label-secondary, inherit);
      }
      .error-history {
        display: inline-flex; align-items: center; justify-content: center; gap: 4px;
        width: auto; min-width: 28px; height: 24px; align-self: center;
        margin: 0 0 0 8px; padding: 0 7px; border-radius: var(--dsw-radius-sm, 8px);
        border: 1px solid color-mix(in srgb, #dc2626 30%, transparent);
        background: color-mix(in srgb, #dc2626 12%, transparent);
        color: light-dark(#b42318, #ffa39e);
        font: 500 12px/1 system-ui, sans-serif; font-variant-numeric: tabular-nums;
        cursor: pointer;
      }
      .error-history[hidden] { display: none; }
      .error-history:hover { background: color-mix(in srgb, #dc2626 18%, transparent); }
      .error-history:active { background: color-mix(in srgb, #dc2626 24%, transparent); }
      .error-history:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, currentColor));
        outline-offset: -2px;
      }
      .theme-toggle { margin: 0 0 0 8px; }
      .connections { margin: 0 8px 0 4px; }
      .theme-toggle:hover,
      .connections:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent)); }
      .theme-toggle:active,
      .connections:active { background: var(--dsw-alias-interactive-bg-active, color-mix(in srgb, currentColor 14%, transparent)); }
      .theme-toggle:focus-visible,
      .connections:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, currentColor));
        outline-offset: -2px;
      }
      .transport-pill {
        display: inline-flex; align-items: center; gap: 6px; width: auto; max-width: 184px;
        height: 24px; align-self: center; margin-left: 8px; padding: 0 9px; border-radius: 999px;
        border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
        background: color-mix(in srgb, currentColor 6%, transparent);
        color: var(--dsw-alias-label-primary, inherit);
        font: 500 12px/1 system-ui, sans-serif; font-variant-numeric: tabular-nums; cursor: pointer;
      }
      .transport-pill[hidden],
      .transport-pill-dot[hidden],
      .transport-pill-spinner[hidden] { display: none; }
      .transport-pill:hover:not(:disabled) { background: color-mix(in srgb, currentColor 11%, transparent); }
      .transport-pill:disabled { opacity: 0.65; cursor: default; }
      .transport-pill[data-tone="ready"] {
        border-color: color-mix(in srgb, #16a34a 32%, transparent);
        background: color-mix(in srgb, #16a34a 14%, transparent);
        color: light-dark(#15803d, #6ee7a0);
      }
      .transport-pill[data-tone="error"] {
        border-color: color-mix(in srgb, #dc2626 30%, transparent);
        background: color-mix(in srgb, #dc2626 12%, transparent);
        color: light-dark(#b42318, #ffa39e);
      }
      .transport-pill-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .transport-pill-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: currentColor; }
      .transport-pill-spinner {
        width: 12px; height: 12px; flex: none;
        color: var(--dsw-alias-brand-primary, light-dark(#4176e6, #8eacff));
        animation: transport-spin 1s linear infinite;
      }
      :host([data-motion-hidden]) .transport-pill-spinner { animation-play-state: paused; }
      @keyframes transport-spin { to { transform: rotate(360deg); } }
      @media (prefers-color-scheme: dark) {
        :host([data-home-theme="system"]) { --caption-fill: #151517; color: #f9fafb; }
      }
      @media (prefers-reduced-motion: reduce) {
        button { transition: none; }
        .transport-pill-spinner { animation: none; }
      }
  `);
  shadow.adoptedStyleSheets = [stylesheet];
  shadow.innerHTML = `
    <div class="drag"></div>
    <span class="status" role="status" hidden></span>
    <div class="buttons"${macos ? '' : ' role="group"'}>
      ${
        macos
          ? ''
          : `
      <button type="button" data-action="minimize">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path fill="currentColor" d="M0 5h10v1H0z"/>
        </svg>
      </button>
      <button type="button" data-action="toggleMaximize">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path fill="currentColor" fill-rule="evenodd"/>
        </svg>
      </button>
      <button type="button" data-action="close">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path stroke="currentColor" d="m.5.5 9 9m0-9-9 9"/>
        </svg>
      </button>`
      }
    </div>`;
  const buttons = [...shadow.querySelectorAll('button')];
  const maximizeIcon = buttons[1]?.querySelector('path');
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  let homeTheme = theme;
  let sentTheme;
  let applyWorkbenchTheme = null;
  let pendingTheme = null;
  const lightThemeIcon =
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="3.5"/><path d="M13.39 8h1.56M11.81 11.81l1.1 1.1M8 13.39v1.56M4.19 11.81l-1.1 1.1M2.61 8H1.05M4.19 4.19l-1.1-1.1M8 2.61V1.05M11.81 4.19l1.1-1.1"/></svg>';
  const darkThemeIcon =
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.1127 8.70663C14.2576 8.60602 14.4627 8.71355 14.4386 8.88834C14.2901 9.96567 13.8731 10.9912 13.2229 11.8692C12.479 12.8735 11.4613 13.6421 10.2917 14.0829C9.1222 14.5236 7.85038 14.6179 6.62865 14.3543C5.40692 14.0907 4.28709 13.4805 3.40332 12.5967C2.51955 11.7129 1.90931 10.5931 1.64572 9.37135C1.38212 8.14962 1.47635 6.87779 1.91711 5.70825C2.35787 4.5387 3.12647 3.52103 4.13083 2.77714C5.00878 2.12689 6.03433 1.70994 7.11166 1.5614C7.28645 1.5373 7.39397 1.74238 7.29337 1.88734C6.68703 2.76099 6.37885 3.81241 6.42313 4.88345C6.47392 6.11194 6.98471 7.27645 7.85413 8.14587C8.72355 9.01529 9.88805 9.52608 11.1166 9.57687C12.1876 9.62114 13.239 9.31296 14.1127 8.70663Z"/></svg>';
  const themeToggle = document.createElement('button');
  themeToggle.type = 'button';
  themeToggle.className = 'theme-toggle';
  let renderedDark = null;
  function isDarkTheme() {
    if (home) {
      return (
        homeTheme === 'dark' || (homeTheme === 'system' && darkQuery.matches)
      );
    }
    if (document.body?.hasAttribute('data-ds-dark-theme')) return true;
    const source = document.documentElement.getAttribute(
      'data-ds-theme-source',
    );
    if (source === 'dark') return true;
    if (source === 'light') return false;
    return darkQuery.matches;
  }
  function updateThemeToggle() {
    const dark = isDarkTheme();
    const chinese = /^zh\b/i.test(document.documentElement.lang || 'zh');
    const label = dark
      ? chinese
        ? '切换到浅色主题'
        : 'Switch to light theme'
      : chinese
        ? '切换到深色主题'
        : 'Switch to dark theme';
    if (renderedDark !== dark) {
      renderedDark = dark;
      themeToggle.innerHTML = dark ? lightThemeIcon : darkThemeIcon;
    }
    if (themeToggle.title !== label) {
      themeToggle.title = themeToggle.ariaLabel = label;
    }
  }
  themeToggle.addEventListener('click', () => {
    const next = isDarkTheme() ? 'light' : 'dark';
    if (home) {
      homeTheme = next;
      controls.dataset.homeTheme = next;
      if (mounted) document.documentElement.dataset.wingmateHomeTitlebar = next;
    } else if (applyWorkbenchTheme) {
      pendingTheme = null;
      applyWorkbenchTheme(next);
    } else {
      pendingTheme = next;
      document.documentElement.style.colorScheme = next;
      document.documentElement.setAttribute('data-ds-theme-source', next);
      document.body?.toggleAttribute('data-ds-dark-theme', next === 'dark');
    }
    sentTheme = next;
    updateThemeToggle();
    invoke({ applyTheme: next }).catch(report);
  });
  updateThemeToggle();
  const connection = document.createElement('button');
  connection.type = 'button';
  connection.className = 'connections';
  connection.setAttribute('aria-haspopup', 'dialog');
  connection.ariaLabel = connection.title = '远程连接';
  connection.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="13" rx="2"/><path d="M12 17.5v3m-4 0h8"/></svg>`;
  function openConnections() {
    const { right, bottom } = connection.getBoundingClientRect();
    window.__TAURI_INTERNALS__
      .invoke('open_connections', {
        anchor: { right: window.innerWidth - right, top: bottom },
      })
      .catch(report);
  }
  connection.addEventListener('click', openConnections);
  const transportPill = document.createElement('button');
  transportPill.type = 'button';
  transportPill.className = 'transport-pill';
  transportPill.hidden = true;
  transportPill.innerHTML =
    '<span class="transport-pill-dot" aria-hidden="true" hidden></span>' +
    '<svg class="transport-pill-spinner" viewBox="0 0 16 16" fill="none" aria-hidden="true" hidden><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity="0.24" stroke-width="2"/><path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>' +
    '<span class="transport-pill-label"></span>';
  const pillDot = transportPill.querySelector('.transport-pill-dot');
  const pillSpinner = transportPill.querySelector('.transport-pill-spinner');
  const pillLabel = transportPill.querySelector('.transport-pill-label');
  let transportState = null;
  let enteringReady = false;
  function setTransport(next) {
    transportState = next || null;
    if (!transportState) {
      enteringReady = false;
      transportPill.hidden = true;
      transportPill.disabled = false;
      delete transportPill.dataset.tone;
      pillDot.hidden = true;
      pillSpinner.setAttribute('hidden', '');
      return;
    }
    const { stage, percent, target, error, cancelling, operation, version } =
      transportState;
    const updating = operation === 'update';
    const host = (target || '远端主机').replace(/^.*@/, '').replace(/:22$/, '');
    const pct = percent == null ? '…' : ` ${percent}%`;
    const [tone, text, tooltip, dot] = error
      ? [
          'error',
          updating ? '更新失败' : '安装失败',
          `${target}：${error}（点击查看详情）`,
          true,
        ]
      : stage === 'ready'
        ? [
            'ready',
            updating ? '已更新 · 进入' : `进入 ${host}`,
            updating
              ? `Wingmate 已在 ${target} 更新${version ? `至 ${version}` : '完成'}，点击进入远端工作台`
              : `Wingmate 已在 ${target} 安装完成，点击进入远端工作台`,
            true,
          ]
        : cancelling
          ? [
              'progress',
              stage === 'download' ? '正在暂停…' : '正在取消…',
              stage === 'download'
                ? `正在暂停 ${target} 的发行包下载`
                : `正在取消 ${target} 的${updating ? '更新' : '安装'}`,
              false,
            ]
          : stage === 'download'
            ? [
                'progress',
                `${updating ? '下载更新' : '下载中'}${pct}`,
                `正在下载 ${[snapshot.asset, version].filter(Boolean).join(' ') || '发行包'}（${target}），点击查看进度`,
                false,
              ]
            : stage === 'transfer'
              ? [
                  'progress',
                  `${updating ? '传输更新' : '传输中'}${pct}`,
                  `正在传输到 ${target}，点击查看进度`,
                  false,
                ]
              : stage === 'verify'
                ? [
                    'progress',
                    updating ? '替换中…' : '安装中…',
                    updating
                      ? `正在 ${target} 上校验并替换 Wingmate`
                      : `正在 ${target} 上校验并安装 Wingmate`,
                    false,
                  ]
                : stage === 'prepare' && updating
                  ? [
                      'progress',
                      '启动中…',
                      `正在 ${target} 上启动新版 Wingmate 服务`,
                      false,
                    ]
                  : [
                      'progress',
                      '连接中…',
                      `正在连接 ${target}，点击查看进度`,
                      false,
                    ];
    if (transportPill.dataset.tone !== tone) transportPill.dataset.tone = tone;
    if (transportPill.title !== tooltip)
      transportPill.title = transportPill.ariaLabel = tooltip;
    transportPill.disabled = enteringReady && stage === 'ready';
    pillDot.hidden = !dot;
    pillSpinner.toggleAttribute('hidden', dot);
    if (pillLabel.textContent !== text) pillLabel.textContent = text;
    transportPill.hidden = false;
  }
  transportPill.addEventListener('click', async () => {
    if (!transportState) return;
    if (transportState.stage !== 'ready' || transportState.error)
      return openConnections();
    if (enteringReady) return;
    enteringReady = transportPill.disabled = true;
    try {
      await window.__TAURI_INTERNALS__.invoke('enter_ready_transport', {
        jobId: transportState.id,
      });
    } catch (error) {
      enteringReady = transportPill.disabled = false;
      report(error);
      openConnections();
    }
  });
  const errorHistory = document.createElement('button');
  errorHistory.type = 'button';
  errorHistory.className = 'error-history';
  errorHistory.dataset.errorHistoryButton = '';
  errorHistory.setAttribute('aria-controls', 'wm-error-history-list');
  errorHistory.hidden = true;
  errorHistory.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>' +
    '<span class="error-history-count"></span>';
  const errorHistoryCount = errorHistory.querySelector('.error-history-count');
  const pendingErrors = [];
  let errorCenter = null;
  let unsubscribeErrors = null;
  const syncErrorHistory = (state) => {
    const count = state?.reports?.length ?? 0;
    errorHistory.hidden = count === 0;
    if (!count) return;
    const label = `最近错误（${count}）`;
    errorHistory.title = errorHistory.ariaLabel = label;
    errorHistory.setAttribute(
      'aria-expanded',
      String(Boolean(state.historyOpen)),
    );
    errorHistoryCount.textContent = String(count);
  };
  const bindErrorCenter = () => {
    const next = window.__WINGMATE_ERRORS__;
    if (!next || next === errorCenter) return;
    unsubscribeErrors?.();
    errorCenter = next;
    unsubscribeErrors = errorCenter.subscribe(syncErrorHistory);
    syncErrorHistory(errorCenter.getState());
    while (pendingErrors.length) {
      const [title, err] = pendingErrors.shift();
      errorCenter.reportFailure(title, err, '标题栏');
    }
  };
  errorHistory.addEventListener('click', () => {
    bindErrorCenter();
    if (!errorCenter) return;
    const state = errorCenter.getState();
    errorCenter.setErrorHistoryOpen(!state.historyOpen);
  });
  shadow
    .querySelector('.buttons')
    .prepend(transportPill, errorHistory, themeToggle, connection);
  const status = shadow.querySelector('.status');
  let maximized = false;

  function setDisconnected(disconnected) {
    status.textContent = [
      dev && 'Wingmate · 开发版',
      disconnected && '后台连接暂时中断',
    ]
      .filter(Boolean)
      .join(' · ');
    status.hidden = !status.textContent;
  }
  setDisconnected(false);

  function setMaximized(value) {
    maximized = value;
    if (macos) return;
    const chinese = /^zh\b/i.test(document.documentElement.lang);
    const labels = chinese
      ? ['最小化', value ? '还原' : '最大化', '关闭窗口']
      : ['Minimize', value ? 'Restore' : 'Maximize', 'Close window'];
    shadow.querySelector('.buttons').ariaLabel = chinese
      ? '窗口控件'
      : 'Window controls';
    buttons.forEach((button, i) => {
      button.ariaLabel = labels[i];
      button.title = labels[i];
    });
    maximizeIcon?.setAttribute(
      'd',
      value
        ? 'M2 0h8v8H8v2H0V2h2zm1 1v1h5v5h1V1zM1 3v6h6V3z'
        : 'M0 0h10v10H0zm1 1v8h8V1z',
    );
  }

  const report = (error, title = '窗口操作失败') => {
    console.error('Wingmate title bar', error);
    bindErrorCenter();
    if (errorCenter) {
      errorCenter.reportFailure(title, error, '标题栏');
    } else if (pendingErrors.length < 20) {
      pendingErrors.push([title, error]);
    }
  };
  function drag(event) {
    if (macos && event.button === 0 && !event.defaultPrevented) {
      invoke(event.detail === 2 ? 'toggleMaximize' : 'drag').catch(report);
    }
  }
  if (macos) shadow.querySelector('.drag').addEventListener('mousedown', drag);
  for (const button of buttons) {
    button.addEventListener('click', () => {
      const { action } = button.dataset;
      invoke(action)
        .then((value) => {
          if (action === 'toggleMaximize') setMaximized(value);
        })
        .catch(report);
    });
  }

  function prepare() {
    const root = document.documentElement;
    if (layout) {
      if (!document.adoptedStyleSheets.includes(layout)) {
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, layout];
      }
    } else {
      root.toggleAttribute('data-windows-titlebar', !home);
      root.style.setProperty('--dsh-windows-titlebar-height', height);
    }
    root.style.setProperty('--wingmate-titlebar-height', height);
  }

  let mounted = false;
  function ready() {
    const requestedNavigation = navigation;
    invoke('ready')
      .then((value) => {
        if (mounted && navigation === requestedNavigation) setMaximized(value);
      })
      .catch((error) => {
        if (!mounted || navigation !== requestedNavigation) return;
        unmount();
        report(error);
      });
  }

  let unmount;
  function mount() {
    if (mounted) return;
    prepare();
    setMaximized(maximized);
    const root = document.documentElement;
    sentTheme = undefined;
    const syncTheme = () => {
      updateThemeToggle();
      const source = root.getAttribute('data-ds-theme-source');
      if (!home && source && source !== sentTheme) {
        sentTheme = source;
        invoke({ theme: source }).catch(report);
      }
    };
    const presentation = new MutationObserver(() => {
      setMaximized(maximized);
      syncTheme();
    });
    presentation.observe(root, {
      attributeFilter: ['lang', 'data-ds-theme-source'],
    });
    if (!home && document.body) {
      presentation.observe(document.body, {
        attributeFilter: ['data-ds-dark-theme'],
      });
    }
    const syncMotionVisibility = () => {
      controls.toggleAttribute('data-motion-hidden', document.hidden);
    };
    darkQuery.addEventListener('change', updateThemeToggle);
    document.addEventListener('visibilitychange', syncMotionVisibility);
    window.addEventListener('wingmate:error-center-ready', bindErrorCenter);
    bindErrorCenter();
    syncTheme();
    syncMotionVisibility();
    document.body.append(controls);
    mounted = true;
    if (home) root.dataset.wingmateHomeTitlebar = homeTheme;
    unmount = () => {
      mounted = false;
      presentation.disconnect();
      darkQuery.removeEventListener('change', updateThemeToggle);
      document.removeEventListener('visibilitychange', syncMotionVisibility);
      window.removeEventListener(
        'wingmate:error-center-ready',
        bindErrorCenter,
      );
      unsubscribeErrors?.();
      unsubscribeErrors = null;
      errorCenter = null;
      controls.remove();
      if (layout) {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
          (sheet) => sheet !== layout,
        );
      } else {
        root.removeAttribute('data-windows-titlebar');
        root.style.removeProperty('--dsh-windows-titlebar-height');
      }
      delete root.dataset.wingmateHomeTitlebar;
      root.style.removeProperty('--wingmate-titlebar-height');
    };
    ready();
    return () => {
      if (!mounted) return;
      unmount();
      invoke('fallback').catch(report);
    };
  }

  Object.defineProperty(window, '__WINGMATE_TITLEBAR__', {
    value: Object.freeze({
      prepare,
      mount,
      setMaximized,
      setDisconnected,
      setTransport,
      bindTheme(setter) {
        applyWorkbenchTheme = setter;
        if (pendingTheme) {
          const target = pendingTheme;
          pendingTheme = null;
          setter(target);
        }
        updateThemeToggle();
        return () => {
          if (applyWorkbenchTheme === setter) applyWorkbenchTheme = null;
        };
      },
      drag,
      rebind(nextNavigation) {
        if (nextNavigation <= navigation) return;
        // Consecutive navigations to the same URL can expose the same document twice.
        navigation = nextNavigation;
        if (mounted) ready();
        else mount();
      },
    }),
  });
  // The DSH preview and sign-in screens can appear before the workbench slots mount.
  const mountApp = () => {
    if (home || document.getElementById('root')) mount();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountApp, { once: true });
  } else {
    mountApp();
  }
  window.dispatchEvent(new Event('wingmate:titlebar'));
};
