const LIGHT_FALLBACK = {
  background: '#ffffff',
  surface: '#f8f8f8',
  toolbarBg: '#f8f8f8',
  groupBg: '#efefef',
  border: '#e5e5e5',
  foreground: '#262626',
  mutedForeground: '#666666',
  hoverBg: 'rgba(38, 38, 38, 0.08)',
  accent: '#2563eb',
  inputBg: '#ffffff',
  fontSans:
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  scrollbarThumb: 'rgba(100, 100, 100, 0.45)',
  scrollbarThumbHover: 'rgba(100, 100, 100, 0.72)',
};

const DARK_FALLBACK = {
  background: '#1f1f1f',
  surface: '#1f1f1f',
  toolbarBg: '#181818',
  groupBg: '#2b2b2b',
  border: '#2e2e2e',
  foreground: '#d4d4d4',
  mutedForeground: '#9d9d9d',
  hoverBg: 'rgba(212, 212, 212, 0.1)',
  accent: '#4d93f8',
  inputBg: '#181818',
  fontSans:
    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  scrollbarThumb: 'rgba(140, 140, 140, 0.45)',
  scrollbarThumbHover: 'rgba(140, 140, 140, 0.72)',
};

function pickCssVar(style, names, fallback) {
  if (!style) return fallback;
  for (const name of names) {
    const value = style.getPropertyValue(name).trim();
    if (value) return value;
  }
  return fallback;
}

/**
 * 解析当前实际生效的明暗主题，永远返回明确的 'light' | 'dark'。
 * 绝不向 @file-viewer/core 传递 'system'，防止其内置 matchMedia 监听器在系统换肤时重载文档。
 */
export function resolveEffectiveTheme() {
  const body = document?.body;
  if (typeof body?.hasAttribute === 'function') {
    return body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light';
  }
  const source = document?.documentElement?.dataset?.dsThemeSource;
  if (source === 'dark' || source === 'light') return source;
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  ) {
    return 'dark';
  }
  return 'light';
}

/** 从 DSH 宿主提取当前主题的语义配色令牌，同步给隔离预览 iframe 原地更新样式。 */
export function readViewerThemeSnapshot() {
  const theme = resolveEffectiveTheme();
  const fallback = theme === 'dark' ? DARK_FALLBACK : LIGHT_FALLBACK;
  const target = document?.body || document?.documentElement;
  const style =
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function' &&
    target
      ? window.getComputedStyle(target)
      : null;

  const background = pickCssVar(
    style,
    ['--dsw-alias-bg-base'],
    fallback.background,
  );
  const layer1 = pickCssVar(
    style,
    ['--dsw-alias-bg-layer-1', '--dsw-specific-sidebar-fill'],
    fallback.toolbarBg,
  );
  const layer2 = pickCssVar(
    style,
    ['--dsw-alias-bg-layer-2', '--dsw-alias-bg-module-platform'],
    fallback.groupBg,
  );
  const border = pickCssVar(
    style,
    ['--dsw-alias-border-l2', '--dsw-alias-border-l1'],
    fallback.border,
  );
  const foreground = pickCssVar(
    style,
    ['--dsw-alias-label-primary'],
    fallback.foreground,
  );
  const mutedForeground = pickCssVar(
    style,
    ['--dsw-alias-label-secondary', '--dsw-alias-label-tertiary'],
    fallback.mutedForeground,
  );
  const hoverBg = pickCssVar(
    style,
    ['--dsw-alias-interactive-bg-hover'],
    fallback.hoverBg,
  );
  const accent = pickCssVar(
    style,
    ['--dsw-alias-brand-primary'],
    fallback.accent,
  );
  const fontSans = pickCssVar(style, ['--dsw-font-family'], fallback.fontSans);

  const tokens = {
    background,
    // 浅色主题下文档画布使用微浅灰层，与白底 Word/ODT 纸张拉开自然层次
    surface: theme === 'light' ? layer1 : background,
    toolbarBg: layer1,
    groupBg: layer2,
    border,
    foreground,
    mutedForeground,
    hoverBg,
    accent,
    inputBg: background,
    fontSans,
    scrollbarThumb: fallback.scrollbarThumb,
    scrollbarThumbHover: fallback.scrollbarThumbHover,
  };

  return {
    theme,
    tokens,
    key: JSON.stringify({ theme, tokens }),
  };
}
