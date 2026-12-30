import { formats } from './formats.js';
import { mountFrame } from './frame-host.js';

const { createElement: h, useEffect, useRef, useState } = require('react');
const primitives = (() => {
  try {
    return require('@deepseek-ai/dsh-client-ui-primitives');
  } catch {
    return {};
  }
})();
const { Button, StateDot } = primitives;
const id = 'dsh-wingmate-file-viewer';

const rootStyle = {
  height: '100%',
  minHeight: 0,
  position: 'relative',
  background: 'var(--dsw-alias-bg-base)',
};

const overlayStyle = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 10,
  padding: 24,
  textAlign: 'center',
  color: 'var(--dsw-alias-label-tertiary)',
  fontSize: 13,
  lineHeight: '20px',
  background: 'var(--dsw-alias-bg-base)',
  zIndex: 1,
};

const errorTextStyle = {
  maxWidth: 420,
  margin: 0,
  color: 'var(--dsw-alias-state-error-primary)',
  overflowWrap: 'anywhere',
};

function Preview({ content, resourceAddress, useTabInfo }) {
  const element = useRef(null);
  const sessionRef = useRef(null);
  const { tab } = useTabInfo();
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const filename = decodeURIComponent(
    resourceAddress.split(/[?#]/)[0].split('/').at(-1),
  );
  const bytes = content.kind === 'bytes' ? content.data : undefined;

  useEffect(() => {
    setError('');
    setStatus('idle');
    return () => {
      const active = sessionRef.current;
      sessionRef.current = null;
      if (active) {
        active.controller.abort();
        active.handle?.dispose();
      }
    };
  }, [bytes, filename, attempt]);

  useEffect(() => {
    if (!bytes) return;
    const current = sessionRef.current;

    if (!tab.visible) {
      if (!current) return;
      if (current.state === 'loading') {
        sessionRef.current = null;
        current.controller.abort();
        setStatus('idle');
      } else if (current.state === 'ready') {
        current.handle?.setVisible(false);
      }
      return;
    }

    if (current) {
      if (current.state === 'ready') {
        current.handle?.setVisible(true);
      }
      return;
    }

    const controller = new AbortController();
    const session = {
      state: 'loading',
      controller,
      handle: null,
    };
    sessionRef.current = session;
    setStatus('loading');
    setError('');
    const start = async () => {
      const { base } = window.__WINGMATE_FILE_VIEWER__;
      const handle = await mountFrame(
        element.current,
        base,
        bytes,
        filename,
        controller.signal,
      );
      if (controller.signal.aborted || sessionRef.current !== session) {
        handle.dispose();
        return;
      }
      session.state = 'ready';
      session.handle = handle;
      setStatus('ready');
    };
    start().catch((cause) => {
      if (controller.signal.aborted || sessionRef.current !== session) return;
      session.state = 'error';
      setError(cause.message || String(cause));
      setStatus('error');
    });
  }, [bytes, filename, attempt, tab.visible]);

  return h(
    'div',
    { style: rootStyle },
    tab.visible &&
      status === 'loading' &&
      h(
        'div',
        { role: 'status', style: overlayStyle },
        StateDot && h(StateDot, { state: 'ongoing', size: 18 }),
        h('span', null, '正在加载文件预览…'),
      ),
    status === 'error' &&
      h(
        'div',
        { role: 'alert', style: overlayStyle },
        h('p', { style: errorTextStyle }, `文件预览失败：${error}`),
        Button &&
          h(
            Button,
            {
              size: 'sm',
              variant: 'outline',
              onClick: () => setAttempt((count) => count + 1),
            },
            '重试',
          ),
      ),
    h('div', {
      ref: element,
      'data-wingmate-preview': filename,
      style: { height: '100%', minHeight: 0 },
    }),
  );
}

export const inject = ['documentPreviews', 'slots'];
export function apply(ctx) {
  ctx.effect(() =>
    ctx.documentPreviews.register({
      id,
      extensions: formats.flatMap((format) => format.extensions),
      binaryExtensions: formats.flatMap((format) => format.binary),
      priority: 'extension',
      title: () => 'File Viewer',
      loading: 'bytes-complete',
    }),
  );
  ctx.effect(() =>
    ctx.slots.inject('sidebar.right.tab.document', () =>
      ctx.slots.register(
        {
          name: 'sidebar.right.tab.document',
          key: id,
        },
        Preview,
      ),
    ),
  );
}
