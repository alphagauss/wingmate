import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createViewCache,
  putBoundedRecord,
  useCachedState,
  ViewCacheProvider,
} from '../src/ui/view-cache.ts';

test('ViewCache 按 key 精确通知订阅，并支持 delete 与 clear', () => {
  const cache = createViewCache();
  let aHits = 0;
  let bHits = 0;
  const offA = cache.subscribe('a', () => {
    aHits += 1;
  });
  const offB = cache.subscribe('b', () => {
    bHits += 1;
  });

  cache.set('a', 1);
  cache.set('a', 1); // Object.is 相同不重复通知
  assert.equal(cache.get('a'), 1);
  assert.equal(aHits, 1);
  assert.equal(bHits, 0);

  cache.delete('a');
  assert.equal(cache.has('a'), false);
  assert.equal(aHits, 2);

  cache.set('a', 10);
  cache.set('b', 20);
  assert.equal(cache.size(), 2);
  cache.clear();
  assert.equal(cache.size(), 0);
  assert.equal(aHits, 4);
  assert.equal(bHits, 2);

  offA();
  offB();
});

test('ViewCache 配置 maxEntries 时按 LRU 淘汰最旧条目', () => {
  const cache = createViewCache({ maxEntries: 2 });
  cache.set('k1', 'v1');
  cache.set('k2', 'v2');
  assert.equal(cache.get('k1'), 'v1'); // 刷新 k1 活跃度
  cache.set('k3', 'v3'); // 淘汰 k2
  assert.equal(cache.has('k1'), true);
  assert.equal(cache.has('k2'), false);
  assert.equal(cache.has('k3'), true);
});

test('putBoundedRecord 限制记录上限并刷新已有键顺序', () => {
  let rec: Record<string, number> = {};
  rec = putBoundedRecord(rec, 'a', 1, 2);
  rec = putBoundedRecord(rec, 'b', 2, 2);
  rec = putBoundedRecord(rec, 'a', 10, 2);
  rec = putBoundedRecord(rec, 'c', 3, 2);
  assert.deepEqual(rec, { a: 10, c: 3 });
});

test('useCachedState 在组件重新渲染时直接读取缓存并在 clear 后回退初始值', () => {
  const cache = createViewCache();
  function Probe() {
    const [text] = useCachedState('probe.text', '默认文案');
    return React.createElement('span', null, text);
  }

  assert.equal(
    renderToStaticMarkup(
      React.createElement(
        ViewCacheProvider,
        { cache },
        React.createElement(Probe),
      ),
    ),
    '<span>默认文案</span>',
  );

  cache.set('probe.text', '切面板前输入的草稿');
  assert.equal(
    renderToStaticMarkup(
      React.createElement(
        ViewCacheProvider,
        { cache },
        React.createElement(Probe),
      ),
    ),
    '<span>切面板前输入的草稿</span>',
  );

  cache.clear();
  assert.equal(
    renderToStaticMarkup(
      React.createElement(
        ViewCacheProvider,
        { cache },
        React.createElement(Probe),
      ),
    ),
    '<span>默认文案</span>',
  );
});
