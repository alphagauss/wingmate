import { mountViewer } from '@file-viewer/web';
import { formats } from './formats.js';

const loaders = {
  word: () => import('@file-viewer/renderer-word'),
  presentation: () => import('@file-viewer/renderer-presentation'),
  ebook: () => import('@file-viewer/renderer-epub'),
  email: () => import('@file-viewer/renderer-email'),
  media: () => import('@file-viewer/renderer-media'),
};

const OVERRIDE_STYLE_ATTR = 'data-wingmate-viewer-override';

let viewer;
let paperObserver = null;
let overrideSheet = null;
let visibilityFrame = null;
let currentTheme = 'light';
let currentTokens = null;

function normalizeTheme(theme) {
  return theme === 'dark' ? 'dark' : 'light';
}

function buildOverrideCss(theme, tokens) {
  const isDark = theme === 'dark';
  const paperShadow = isDark
    ? '0 4px 16px rgba(0, 0, 0, 0.48), 0 14px 36px rgba(0, 0, 0, 0.36)'
    : '0 1px 3px rgba(0, 0, 0, 0.06), 0 8px 24px rgba(0, 0, 0, 0.09)';
  const paperOutline = isDark
    ? '1px solid rgba(255, 255, 255, 0.08)'
    : '1px solid rgba(0, 0, 0, 0.05)';
  const accent = tokens?.accent || '#d97706';

  const tokenCss = tokens
    ? `
:root,
:host,
:host([theme='dark']),
:host([theme='light']),
.file-viewer-web-shell,
.file-viewer-web-shell[data-viewer-theme='dark'],
.file-viewer-web-shell[data-viewer-theme='light'],
.file-viewer-web-shell[data-viewer-theme='system'] {
  color-scheme: ${theme};
  --file-viewer-bg: ${tokens.background};
  --file-viewer-content-bg: ${tokens.surface};
  --file-viewer-render-surface-background: ${tokens.surface};
  --file-viewer-text: ${tokens.foreground};
  --file-viewer-muted: ${tokens.mutedForeground};
  --file-viewer-border: ${tokens.border};
  --file-viewer-toolbar-bg: ${tokens.toolbarBg};
  --file-viewer-toolbar-border: ${tokens.border};
  --file-viewer-toolbar-shadow: none;
  --file-viewer-group-bg: ${tokens.groupBg};
  --file-viewer-group-border: ${tokens.border};
  --file-viewer-button-color: ${tokens.foreground};
  --file-viewer-button-hover-bg: ${tokens.hoverBg};
  --file-viewer-button-hover-color: ${tokens.foreground};
  --file-viewer-button-disabled-color: ${tokens.mutedForeground};
  --file-viewer-input-bg: ${tokens.inputBg};
  --file-viewer-input-color: ${tokens.foreground};
  --file-viewer-focus-ring: ${tokens.accent};
  --file-viewer-font: ${tokens.fontSans};
}

html, body {
  background: ${tokens.background};
  color: ${tokens.foreground};
  font-family: ${tokens.fontSans};
}

.file-viewer-web-shell,
.file-viewer-web-content {
  background: ${tokens.background} !important;
  color: ${tokens.foreground} !important;
}

.file-viewer-web-toolbar {
  background: ${tokens.toolbarBg} !important;
  border-bottom: 1px solid ${tokens.border} !important;
  box-shadow: none !important;
  backdrop-filter: none !important;
}

.file-viewer-web-toolbar-group {
  background: ${tokens.groupBg} !important;
  border-color: ${tokens.border} !important;
  border-radius: 6px !important;
}

.file-viewer-web-search input {
  background: ${tokens.inputBg} !important;
  color: ${tokens.foreground} !important;
}

.file-viewer-web-search input::placeholder {
  color: ${tokens.mutedForeground} !important;
}

.file-viewer-web-icon-button,
.file-viewer-web-button {
  color: ${tokens.foreground} !important;
  border-radius: 5px !important;
}

.file-viewer-web-icon-button:hover:not(:disabled),
.file-viewer-web-button:hover:not(:disabled) {
  background: ${tokens.hoverBg} !important;
  color: ${tokens.foreground} !important;
}

.file-viewer-web-source-status,
.ppt-binary-loading,
.pptx-loading,
[data-viewer-theme='dark'] .pptx-loading,
.pptx-slideshow-button,
[data-viewer-theme='dark'] .pptx-slideshow-button,
.pptx-error,
[data-viewer-theme='dark'] .pptx-error,
.ppt-binary-error,
[data-viewer-theme='dark'] .ppt-binary-error {
  background: ${tokens.toolbarBg} !important;
  border-color: ${tokens.border} !important;
  color: ${tokens.foreground} !important;
  box-shadow: none !important;
  backdrop-filter: none !important;
}

.pptx-error p,
[data-viewer-theme='dark'] .pptx-error p,
.ppt-binary-error p,
.ppt-binary-error small,
[data-viewer-theme='dark'] .ppt-binary-error p,
[data-viewer-theme='dark'] .ppt-binary-error small {
  color: ${tokens.mutedForeground} !important;
}

.docx-fit-viewer,
.docx-fit-viewer .docx-wrapper,
.docx-wrapper,
.msdoc-stage,
.odf-viewer,
.pptx-viewer-shell,
.ppt-binary-shell,
.epub-shell,
.email-shell {
  background: ${tokens.surface} !important;
  color: ${tokens.foreground} !important;
}

::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

::-webkit-scrollbar-track {
  background: transparent;
}

::-webkit-scrollbar-thumb {
  background: ${tokens.scrollbarThumb};
  border-radius: 999px;
}

::-webkit-scrollbar-thumb:hover {
  background: ${tokens.scrollbarThumbHover};
}
`
    : '';

  return `${tokenCss}
mark.flyfish-search-match {
  background: #fde047 !important;
  color: #111111 !important;
  border-radius: 2px;
  padding: 0 1px;
}

mark.flyfish-search-match--active {
  background: #f59e0b !important;
  color: #111111 !important;
  outline: 2px solid ${accent};
  outline-offset: 0;
}

.docx-fit-viewer .docx-wrapper {
  display: flex !important;
  flex-direction: column !important;
  align-items: center !important;
}

/* 无论应用处于深色或浅色主题，Word / DOC / ODT 纸张区域始终保持白底与原始字色 */
.docx-fit-viewer .docx-page-frame > section.docx,
.docx-fit-viewer .docx-flow-frame > section.docx {
  background-color: var(--file-viewer-docx-page-background, #ffffff) !important;
  color-scheme: light !important;
  box-shadow: ${paperShadow} !important;
  outline: ${paperOutline} !important;
  outline-offset: -1px !important;
}

.msdoc-page > .msdoc-root,
.odf-page {
  background: #ffffff !important;
  color: #1f1f1f !important;
  color-scheme: light !important;
  box-shadow: ${paperShadow} !important;
  outline: ${paperOutline} !important;
  outline-offset: -1px !important;
}

.msdoc-page > .msdoc-root span[style*='color:#000000'] {
  color: #000000 !important;
}
`;
}

function collectShadowRoots(host) {
  const roots = [];
  if (!host) return roots;
  const visit = (root) => {
    if (!root || roots.includes(root)) return;
    roots.push(root);
    for (const el of root.querySelectorAll(
      '[data-file-viewer-style-isolation="shadow"]',
    )) {
      if (el.shadowRoot) visit(el.shadowRoot);
    }
  };
  if (host.shadowRoot) visit(host.shadowRoot);
  for (const el of host.querySelectorAll(
    '[data-file-viewer-style-isolation="shadow"]',
  )) {
    if (el.shadowRoot) visit(el.shadowRoot);
  }
  return roots;
}

function upsertHeadStyle(css) {
  if (!document.head) return;
  let style = document.head.querySelector(`style[${OVERRIDE_STYLE_ATTR}]`);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute(OVERRIDE_STYLE_ATTR, 'true');
    document.head.appendChild(style);
  }
  style.textContent = css;
}

function upsertShadowOverride(shadow, css) {
  if ('adoptedStyleSheets' in shadow && typeof CSSStyleSheet === 'function') {
    if (!overrideSheet) {
      overrideSheet = new CSSStyleSheet();
    }
    overrideSheet.replaceSync(css);
    const others = shadow.adoptedStyleSheets.filter(
      (sheet) => sheet !== overrideSheet,
    );
    shadow.adoptedStyleSheets = [...others, overrideSheet];
    return;
  }
  let style = shadow.querySelector(`style[${OVERRIDE_STYLE_ATTR}]`);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute(OVERRIDE_STYLE_ATTR, 'true');
    shadow.appendChild(style);
  } else if (shadow.lastChild !== style) {
    shadow.appendChild(style);
  }
  style.textContent = css;
}

function enforceWhitePaper(root) {
  for (const el of root.querySelectorAll('.docx-fit-viewer')) {
    if (el.dataset.docxDarkMode !== 'false') {
      el.dataset.docxDarkMode = 'false';
    }
  }
  // 防止响应式页框在样式尚未就绪时捕获透明背景，导致纸张透出画布底色。
  for (const el of root.querySelectorAll(
    "[data-docx-responsive-frame='true']",
  )) {
    const captured = el.style
      .getPropertyValue('--file-viewer-docx-page-background')
      .trim()
      .toLowerCase();
    if (
      captured === 'transparent' ||
      captured === 'rgba(0, 0, 0, 0)' ||
      captured === 'rgba(0,0,0,0)'
    ) {
      el.style.removeProperty('--file-viewer-docx-page-background');
    }
  }
}

/**
 * 原地切换深浅主题与宿主配色令牌，绝不调用 viewer.update()，杜绝重新解析/重载文档。
 */
function applyThemeInPlace(theme = currentTheme, tokens = currentTokens) {
  currentTheme = normalizeTheme(theme);
  if (tokens) currentTokens = tokens;

  const isDark = currentTheme === 'dark';
  document.documentElement.classList.toggle('dark', isDark);
  document.documentElement.dataset.viewerTheme = currentTheme;
  document.documentElement.style.colorScheme = currentTheme;

  const css = buildOverrideCss(currentTheme, currentTokens);
  upsertHeadStyle(css);

  const host = document.getElementById('viewer');
  if (!host) return;
  host.setAttribute('theme', currentTheme);
  host.classList.toggle('dark', isDark);

  const roots = collectShadowRoots(host);
  for (const shadow of roots) {
    upsertShadowOverride(shadow, css);
    for (const el of shadow.querySelectorAll(
      '.file-viewer-web-shell, [data-viewer-theme]',
    )) {
      el.dataset.viewerTheme = currentTheme;
      el.classList.toggle('dark', isDark);
    }
    for (const el of shadow.querySelectorAll('[data-epub-theme]')) {
      el.dataset.epubTheme = currentTheme;
    }
    enforceWhitePaper(shadow);
  }
  enforceWhitePaper(host);
}

function observeWhitePaper() {
  paperObserver?.disconnect();
  paperObserver = null;
  if (typeof MutationObserver !== 'function') return;
  const host = document.getElementById('viewer');
  const roots = collectShadowRoots(host);
  if (!roots.length) return;
  paperObserver = new MutationObserver(() => {
    for (const shadow of roots) enforceWhitePaper(shadow);
  });
  for (const shadow of roots) {
    paperObserver.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-docx-dark-mode', 'style'],
    });
  }
}

function pauseMedia() {
  const host = document.getElementById('viewer');
  const roots = [document, ...collectShadowRoots(host)];
  for (const root of roots) {
    for (const media of root.querySelectorAll('audio, video')) {
      if (typeof media.pause === 'function' && !media.paused) {
        media.pause();
      }
    }
  }
}

function handleVisibility(visible) {
  if (visibilityFrame !== null) {
    cancelAnimationFrame(visibilityFrame);
    visibilityFrame = null;
  }
  if (!visible) {
    pauseMedia();
    return;
  }
  if (!viewer) return;
  visibilityFrame = requestAnimationFrame(() => {
    visibilityFrame = null;
    if (!viewer) return;
    window.dispatchEvent(new Event('resize'));
  });
}

function disposeViewer() {
  if (visibilityFrame !== null) {
    cancelAnimationFrame(visibilityFrame);
    visibilityFrame = null;
  }
  paperObserver?.disconnect();
  paperObserver = null;
  viewer?.destroy();
  viewer = null;
  overrideSheet = null;
}

window.addEventListener('pagehide', disposeViewer, { once: true });
async function handleMessage(event) {
  if (event.source !== parent || event.origin !== location.origin) return;
  if (event.data?.type === 'wingmate-preview-visibility') {
    handleVisibility(Boolean(event.data.visible));
    return;
  }
  if (event.data?.type === 'wingmate-preview-theme') {
    applyThemeInPlace(event.data.theme, event.data.tokens);
    return;
  }
  if (event.data?.type !== 'wingmate-preview-open') return;
  const { filename, buffer, locale, theme, tokens } = event.data;
  try {
    const resolvedTheme = normalizeTheme(theme);
    applyThemeInPlace(resolvedTheme, tokens);
    const extension = filename.split('.').at(-1).toLowerCase();
    const format = formats.find((format) =>
      format.extensions.includes(extension),
    );
    if (!format) throw new Error(`Unsupported file: ${extension}`);
    const renderer = (await loaders[format.id]()).default;
    viewer = mountViewer(document.getElementById('viewer'));
    applyThemeInPlace(currentTheme, currentTokens);
    await viewer.load({
      buffer,
      filename,
      options: {
        rendererMode: 'replace',
        autoRenderers: false,
        renderers: [renderer],
        theme: resolvedTheme,
        locale,
        styleIsolation: 'shadow',
        toolbar: { print: false, exportHtml: false, theme: false },
        docx: {
          darkMode: false,
          visualPagination: true,
          worker: true,
          workerUrl: new URL('./docx.worker.js', location.href).href,
          workerJsZipUrl: new URL('./jszip.min.js', location.href).href,
          workerTimeout: 45000,
          progressive: true,
          renderPageBatchSize: 4,
          renderYieldEveryMs: 12,
          externalResourcePolicy: 'block',
          externalLinkPolicy: 'block',
        },
        presentation: {
          workerUrl: new URL('./pptx.worker.js', location.href).href,
          pptWorkerUrl: new URL('./pptjs.worker.js', location.href).href,
          pptVirtualize: true,
          pptCache: false,
        },
      },
    });
    const state = viewer.getState();
    if (state.error) throw state.error;
    applyThemeInPlace(currentTheme, currentTokens);
    observeWhitePaper();
    parent.postMessage({ type: 'wingmate-preview-loaded' }, location.origin);
  } catch (error) {
    disposeViewer();
    parent.postMessage(
      {
        type: 'wingmate-preview-error',
        message: error.message || String(error),
      },
      location.origin,
    );
  }
}
window.addEventListener('message', handleMessage);
