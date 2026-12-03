import type { ComponentType, ReactNode } from 'react';
import type { ViewCache } from './view-cache.ts';

type InventoryEntry = {
  moduleName: string;
  enabled: boolean;
  fiberPhase: 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | null;
};
type InventoryResult =
  | { ok: true; value: { entries: readonly InventoryEntry[] } }
  | { ok: false };
type Preview = { id: string; extensions: readonly string[] };
type PreviewRegistry = {
  getSnapshot(): readonly Preview[];
  subscribe(listener: () => void): () => void;
};
type ItemProps = {
  view: 'summary' | 'page';
  renderSlot(name: 'wingmate.preinstalled.backends', props: object): ReactNode;
};
type BadgeProps = {
  subject?: { kind: string; id?: string };
};
type ClientContext = {
  get(name: 'documentPreviews'): PreviewRegistry | undefined;
  remote: { pluginInventory: { list(): Promise<InventoryResult> } };
  slots: {
    inject(name: string, register: () => Generator<() => void>): void;
    register<Props>(
      options: {
        name: string;
        id?: string;
        label?: string;
        order?: number;
        children?: {
          'wingmate.preinstalled.backends': { kind: 'single'; scope: 'root' };
        };
      },
      component: ComponentType<Props>,
    ): () => void;
    entries(name: 'sidebar.settings'): readonly {
      store?: { create(): { actions: { openSection(id: string): void } } };
    }[];
  };
};
type Primitives = {
  Button: ComponentType<{
    size: 'sm';
    variant: 'outline';
    onClick(): void;
    children: ReactNode;
  }>;
  StateDot: ComponentType<{
    state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle';
  }>;
  Tag: ComponentType<{
    tone?: 'success' | 'warning' | 'neutral' | 'danger' | 'outline' | 'info';
    className?: string;
    children: ReactNode;
  }>;
};

const plugins = [
  {
    id: 'dsh-wingmate-backends',
    entry: 'wingmate-backends/dist/host.mjs',
    title: 'Wingmate 执行后端',
    summary: '在侧栏底部切换 DSH 和 Codex。',
  },
  {
    id: 'dsh-wingmate-file-viewer',
    entry: 'wingmate-file-viewer/host.mjs',
    title: 'Wingmate 文件预览',
    summary: '在工作台的文件侧栏预览文档和媒体。',
  },
  {
    id: 'dsh-wingmate-web',
    entry: 'wingmate-web/host.mjs',
    title: 'Wingmate 后台服务',
    summary: '管理当前主机的后台服务与分享。',
  },
];
type Plugin = (typeof plugins)[number];

const formatGroups: ReadonlyArray<{
  label: string;
  extensions: readonly string[];
}> = [
  { label: '文档', extensions: ['docx', 'doc', 'rtf', 'odt'] },
  { label: '演示文稿', extensions: ['pptx', 'ppt', 'odp'] },
  { label: '电子书', extensions: ['epub', 'fb2', 'umd'] },
  { label: '邮件', extensions: ['eml', 'msg'] },
  {
    label: '音视频与媒体',
    extensions: [
      'mp4',
      'webm',
      'mov',
      'm4v',
      'mkv',
      'avi',
      'mp3',
      'wav',
      'ogg',
      'm4a',
      'flac',
      'aac',
    ],
  },
];

const noPreviews: readonly Preview[] = [];
const emptyRegistry: PreviewRegistry = {
  getSnapshot: () => noPreviews,
  subscribe: () => () => {},
};
const inventoryCacheKey = 'preinstalled.inventory';

function statusOf(
  entries: readonly InventoryEntry[] | undefined,
  plugin: Plugin,
) {
  if (!entries) return { label: '状态未知', tone: 'neutral' as const };
  const entry = entries.find(({ moduleName }) =>
    moduleName.replaceAll('\\', '/').endsWith(`/${plugin.entry}`),
  );
  if (!entry?.enabled) return { label: '未加载', tone: 'neutral' as const };
  if (entry.fiberPhase === 'active')
    return { label: '已加载', tone: 'success' as const };
  if (entry.fiberPhase === 'failed')
    return { label: '加载失败', tone: 'danger' as const };
  return { label: '未就绪', tone: 'warning' as const };
}

function groupExtensions(extensions: readonly string[]) {
  const remaining = new Set(extensions);
  const grouped: Array<{ label: string; items: string[] }> = [];
  for (const group of formatGroups) {
    const matched = group.extensions.filter((ext) => remaining.has(ext));
    if (matched.length) {
      for (const ext of matched) remaining.delete(ext);
      grouped.push({ label: group.label, items: matched });
    }
  }
  if (remaining.size) {
    grouped.push({ label: '其他', items: [...remaining] });
  }
  return grouped;
}

export function registerPreinstalledItems(
  ctx: ClientContext,
  react: typeof import('react'),
  { Button, StateDot, Tag }: Primitives,
  ShareSettings: ComponentType<{ openSettings?: () => void }>,
  viewCache: ViewCache,
) {
  const { createElement: h, useEffect, useSyncExternalStore } = react;
  void h;

  type InventorySnapshot = {
    entries?: readonly InventoryEntry[];
    loading: boolean;
    failed: boolean;
  };

  let snapshot: InventorySnapshot = {
    entries: viewCache.get<readonly InventoryEntry[]>(inventoryCacheKey),
    loading: !viewCache.get(inventoryCacheKey),
    failed: false,
  };
  let inflight = false;
  const listeners = new Set<() => void>();

  function emit(next: InventorySnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function refreshInventory(explicit = false) {
    if (inflight) return;
    inflight = true;
    if (explicit || !snapshot.entries) {
      emit({ entries: snapshot.entries, loading: true, failed: false });
    }
    ctx.remote.pluginInventory
      .list()
      .then((result) => {
        if (result.ok) {
          viewCache.set(inventoryCacheKey, result.value.entries);
          emit({
            entries: result.value.entries,
            loading: false,
            failed: false,
          });
        } else {
          emit({ entries: snapshot.entries, loading: false, failed: true });
        }
      })
      .catch(() => {
        emit({ entries: snapshot.entries, loading: false, failed: true });
      })
      .finally(() => {
        inflight = false;
      });
  }

  function useInventory() {
    useEffect(() => {
      refreshInventory(false);
    }, []);
    return useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      () => snapshot,
    );
  }

  function DetailBadge({ subject }: BadgeProps) {
    const plugin =
      subject?.kind === 'item'
        ? plugins.find((item) => item.id === subject.id)
        : undefined;
    const state = useInventory();
    if (!plugin) return null;
    if (state.loading && !state.entries) {
      return <StateDot state="ongoing" />;
    }
    const status = statusOf(state.entries, plugin);
    return <Tag tone={status.tone}>{status.label}</Tag>;
  }

  function Details({
    plugin,
    renderSlot,
  }: {
    plugin: Plugin;
    renderSlot: ItemProps['renderSlot'];
  }) {
    const state = useInventory();
    const previewRegistry =
      (plugin.id === 'dsh-wingmate-file-viewer'
        ? ctx.get('documentPreviews')
        : undefined) ?? emptyRegistry;
    const previews = useSyncExternalStore(
      previewRegistry.subscribe,
      previewRegistry.getSnapshot,
    );
    const extensions = previews.find(
      (preview) => preview.id === 'dsh-wingmate-file-viewer',
    )?.extensions;

    const settings =
      plugin.id === 'dsh-wingmate-web'
        ? ctx.slots.entries('sidebar.settings')[0]?.store
        : undefined;
    const groupedFormats = extensions?.length
      ? groupExtensions(extensions)
      : [];

    return (
      <div className="wm-detail-root">
        {plugin.id === 'dsh-wingmate-backends' && (
          <section aria-label="连接检查" className="wm-stack">
            <h2 className="wm-section-title">连接检查</h2>
            {renderSlot('wingmate.preinstalled.backends', {})}
          </section>
        )}
        {plugin.id === 'dsh-wingmate-file-viewer' && (
          <section aria-label="支持格式" className="wm-card">
            <div className="wm-card-head">
              <div className="wm-card-title-group">
                <h2 className="wm-section-title">支持格式</h2>
                {extensions?.length ? (
                  <Tag tone="neutral">{extensions.length} 种</Tag>
                ) : null}
              </div>
            </div>
            {groupedFormats.length ? (
              <div className="wm-format-groups">
                {groupedFormats.map((group) => (
                  <div key={group.label} className="wm-stack">
                    <span className="wm-field-label">{group.label}</span>
                    <ul className="wm-format-list">
                      {group.items.map((extension) => (
                        <li key={extension}>
                          <Tag tone="neutral" className="wm-format-tag">
                            .{extension}
                          </Tag>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ) : (
              <span className="wm-muted">尚未注册预览格式</span>
            )}
          </section>
        )}
        {plugin.id === 'dsh-wingmate-web' && (
          <ShareSettings
            openSettings={
              settings &&
              (() => settings.create().actions.openSection('wingmate-backend'))
            }
          />
        )}
        {state.failed && !state.entries && (
          <div className="wm-footer-notice" role="alert">
            <span className="wm-alert">无法读取插件加载状态</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => refreshInventory(true)}
            >
              重试
            </Button>
          </div>
        )}
      </div>
    );
  }

  ctx.slots.inject('plugins.detail.badge', function* () {
    yield ctx.slots.register<BadgeProps>(
      { name: 'plugins.detail.badge', id: 'wingmate-preinstalled-badge' },
      DetailBadge,
    );
  });

  ctx.slots.inject('plugins.item', function* () {
    for (const [index, plugin] of plugins.entries()) {
      yield ctx.slots.register<ItemProps>(
        {
          name: 'plugins.item',
          id: plugin.id,
          label: plugin.title,
          order: 100 + index,
          ...(plugin.id === 'dsh-wingmate-backends'
            ? {
                children: {
                  'wingmate.preinstalled.backends': {
                    kind: 'single',
                    scope: 'root',
                  },
                },
              }
            : {}),
        },
        ({ view, renderSlot }) =>
          view === 'summary' ? (
            plugin.summary
          ) : (
            <Details plugin={plugin} renderSlot={renderSlot} />
          ),
      );
    }
  });
}
