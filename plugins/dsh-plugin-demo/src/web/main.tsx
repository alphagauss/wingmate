import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../ui/App.tsx';
import { WebButton } from '../ui/controls.tsx';
import { createViewCache, ViewCacheProvider } from '../ui/view-cache.ts';
import '../ui/styles.css';

const viewCache = createViewCache();

createRoot(document.getElementById('root')!).render(
  <ViewCacheProvider cache={viewCache}>
    <App Button={WebButton} />
  </ViewCacheProvider>,
);
