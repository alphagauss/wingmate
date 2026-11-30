import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { ReactNode, RefCallback } from 'react';

export interface ViewCache {
  get<T>(key: string): T | undefined;
  has(key: string): boolean;
  set<T>(key: string, value: T): void;
  delete(key: string): void;
  clear(): void;
  subscribe(key: string, listener: () => void): () => void;
  size(): number;
}

export interface ViewCacheOptions {
  /** 可选最大条目数（LRU 淘汰），用于按动态 key 索引的数据缓存。 */
  maxEntries?: number;
}

/**
 * 创建轻量、零外部依赖的插件级内存缓存。
 * 生命周期绑定在插件入口（DSH `apply(ctx)` 或独立 Web 启动时），
 * 组件随面板/标签切换卸载时状态得以保留，插件卸载时通过 `clear()` 统一释放。
 */
export function createViewCache(options?: ViewCacheOptions): ViewCache {
  const maxEntries = options?.maxEntries;
  const values = new Map<string, unknown>();
  const listeners = new Map<string, Set<() => void>>();

  const notify = (key: string) => {
    const bucket = listeners.get(key);
    if (!bucket) return;
    for (const listener of [...bucket]) listener();
  };

  return {
    get<T>(key: string): T | undefined {
      if (!values.has(key)) return undefined;
      const value = values.get(key) as T;
      if (maxEntries !== undefined && values.size > 1) {
        values.delete(key);
        values.set(key, value);
      }
      return value;
    },
    has(key: string): boolean {
      return values.has(key);
    },
    set<T>(key: string, value: T): void {
      if (values.has(key) && Object.is(values.get(key), value)) {
        if (maxEntries !== undefined && values.size > 1) {
          values.delete(key);
          values.set(key, value);
        }
        return;
      }
      if (values.has(key)) values.delete(key);
      values.set(key, value);
      if (maxEntries !== undefined && maxEntries > 0) {
        while (values.size > maxEntries) {
          const oldest = values.keys().next().value;
          if (oldest === undefined) break;
          values.delete(oldest);
          notify(oldest);
        }
      }
      notify(key);
    },
    delete(key: string): void {
      if (!values.delete(key)) return;
      notify(key);
    },
    clear(): void {
      const keys = [...values.keys()];
      values.clear();
      for (const key of keys) notify(key);
    },
    subscribe(key: string, listener: () => void): () => void {
      let bucket = listeners.get(key);
      if (!bucket) {
        bucket = new Set();
        listeners.set(key, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket.delete(listener);
        if (bucket.size === 0) listeners.delete(key);
      };
    },
    size(): number {
      return values.size;
    },
  };
}

/**
 * 不可变地向普通对象记录写入条目并限制最大条目数（按最近更新保留 LRU）。
 * 适合在 ViewCache 中缓存按标的、周期或查询条件索引的数据快照。
 */
export function putBoundedRecord<T>(
  record: Readonly<Record<string, T>>,
  key: string,
  value: T,
  limit: number,
): Record<string, T> {
  const next: Record<string, T> = {};
  if (limit <= 0) return next;
  const entries = Object.entries(record).filter(([k]) => k !== key);
  const start = Math.max(0, entries.length - (limit - 1));
  for (let i = start; i < entries.length; i++) {
    const [k, v] = entries[i]!;
    next[k] = v;
  }
  next[key] = value;
  return next;
}

const defaultViewCache = createViewCache();
const ViewCacheContext = createContext<ViewCache>(defaultViewCache);

export function ViewCacheProvider({
  cache,
  children,
}: {
  cache: ViewCache;
  children?: ReactNode;
}) {
  return createElement(ViewCacheContext.Provider, { value: cache }, children);
}

export function useViewCache(): ViewCache {
  return useContext(ViewCacheContext);
}

export type CachedStateSetter<T> = (next: T | ((prev: T) => T)) => void;

/**
 * 用法与 `useState` 一致，但状态保存在当前插件的 `ViewCache` 中。
 * 切换 DSH 面板或内部标签页卸载组件后状态保留，重新挂载时首帧同步恢复。
 */
export function useCachedState<T>(
  key: string,
  initialValue: T | (() => T),
): [T, CachedStateSetter<T>] {
  const cache = useViewCache();
  const initialRef = useRef(initialValue);
  initialRef.current = initialValue;

  const fallbackRef = useRef<{ key: string; ready: boolean; value: T }>({
    key,
    ready: false,
    value: undefined as T,
  });
  if (fallbackRef.current.key !== key) {
    fallbackRef.current = { key, ready: false, value: undefined as T };
  }

  const getFallback = useCallback((): T => {
    if (!fallbackRef.current.ready) {
      const init = initialRef.current;
      fallbackRef.current.value =
        typeof init === 'function' ? (init as () => T)() : init;
      fallbackRef.current.ready = true;
    }
    return fallbackRef.current.value;
  }, []);

  const subscribe = useCallback(
    (onStoreChange: () => void) => cache.subscribe(key, onStoreChange),
    [cache, key],
  );
  const getSnapshot = useCallback(
    () => (cache.has(key) ? (cache.get<T>(key) as T) : getFallback()),
    [cache, key, getFallback],
  );

  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const setValue = useCallback<CachedStateSetter<T>>(
    (next) => {
      const current = cache.has(key) ? (cache.get<T>(key) as T) : getFallback();
      const resolved =
        typeof next === 'function' ? (next as (prev: T) => T)(current) : next;
      cache.set(key, resolved);
    },
    [cache, key, getFallback],
  );

  return [value, setValue];
}

/**
 * 记录并恢复可滚动容器的 `scrollTop`，滚动时不触发 React 重渲染。
 */
export function useCachedScroll<T extends HTMLElement = HTMLDivElement>(
  key: string,
): RefCallback<T> {
  const cache = useViewCache();
  const cleanupRef = useRef<(() => void) | null>(null);

  return useCallback(
    (node: T | null) => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      if (!node) return;
      const saved = cache.get<number>(key);
      if (typeof saved === 'number' && saved > 0) {
        node.scrollTop = saved;
      }
      const onScroll = () => {
        cache.set(key, node.scrollTop);
      };
      node.addEventListener('scroll', onScroll, { passive: true });
      cleanupRef.current = () => {
        node.removeEventListener('scroll', onScroll);
      };
    },
    [cache, key],
  );
}
