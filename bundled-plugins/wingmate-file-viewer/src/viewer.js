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
const VIEWER_OVERRIDE_CSS = `
mark.flyfish-search-match {
  background: #fde047 !important;
  color: #111111 !important;
  border-radius: 2px;
  padding: 0 1px;
}

mark.flyfish-search-match--active {
  background: #f59e0b !important;
  color: #111111 !important;
  outline: 2px solid #d97706;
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
}

.msdoc-page > .msdoc-root,
.odf-page {
  background: #ffffff !important;
  color: #1f1f1f !important;
  color-scheme: light !important;
}

.msdoc-page > .msdoc-root span[style*='color:#000000'] {
  color: #000000 !important;
}
`;

let viewer;
let paperObserver = null;
let overrideSheet = null;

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

function upsertShadowOverride(shadow) {
  if ('adoptedStyleSheets' in shadow && typeof CSSStyleSheet === 'function') {
    if (!overrideSheet) {
      overrideSheet = new CSSStyleSheet();
      overrideSheet.replaceSync(VIEWER_OVERRIDE_CSS);
    }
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
  style.textContent = VIEWER_OVERRIDE_CSS;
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

function syncViewerPresentation() {
  const host = document.getElementById('viewer');
  if (!host) return;
  const roots = collectShadowRoots(host);
  for (const shadow of roots) {
    upsertShadowOverride(shadow);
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

function disposeViewer() {
  paperObserver?.disconnect();
  paperObserver = null;
  viewer?.destroy();
  viewer = null;
  overrideSheet = null;
}

window.addEventListener('pagehide', disposeViewer, { once: true });
async function handleMessage(event) {
  if (event.source !== parent || event.origin !== location.origin) return;
  if (event.data?.type === 'wingmate-preview-theme') {
    if (viewer && event.data.theme) {
      await viewer.update?.({ theme: event.data.theme });
      syncViewerPresentation();
      observeWhitePaper();
    }
    return;
  }
  if (event.data?.type !== 'wingmate-preview-open') return;
  const { filename, buffer, locale, theme } = event.data;
  try {
    const extension = filename.split('.').at(-1).toLowerCase();
    const format = formats.find((format) =>
      format.extensions.includes(extension),
    );
    if (!format) throw new Error(`Unsupported file: ${extension}`);
    const renderer = (await loaders[format.id]()).default;
    viewer = mountViewer(document.getElementById('viewer'));
    await viewer.load({
      buffer,
      filename,
      options: {
        rendererMode: 'replace',
        autoRenderers: false,
        renderers: [renderer],
        theme,
        locale,
        styleIsolation: 'shadow',
        toolbar: { print: false, exportHtml: false },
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
    syncViewerPresentation();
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
