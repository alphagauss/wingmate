import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTO_DISMISS_MS,
  MAX_HISTORY,
  MAX_VISIBLE,
  RequestError,
  copyableError,
  createErrorCenter,
  errorDetails,
  normalizeError,
  parseJsonResponse,
  parseResponseError,
  redactErrorText,
} from './core.js';

test('redactErrorText redacts credentials, auth headers, URLs and tokens before truncating', () => {
  const input = [
    'Authorization: Bearer secret-jwt-value',
    'Basic dXNlcjpwYXNz',
    'password="two words"',
    'api_key=sk-proj-1234567890abcdef',
    'https://alice:hunter2@example.com/path?token=my-secret-token',
    'AIzaSyD123456789012345678901234',
  ].join('\n');
  const redacted = redactErrorText(input);
  for (const leaked of [
    'secret-jwt-value',
    'dXNlcjpwYXNz',
    'two words',
    '1234567890abcdef',
    'alice:hunter2',
    'my-secret-token',
    'AIzaSyD123456789012345678901234',
  ]) {
    assert.ok(
      !redacted.includes(leaked),
      `should redact ${leaked}: ${redacted}`,
    );
  }
  assert.ok(redacted.includes('Authorization: Bearer [redacted]'));
  assert.ok(
    redacted.includes('https://[redacted]@example.com/path?token=[redacted]'),
  );
});

test('normalizeError handles RequestError, structured ErrorInfo, legacy payloads and Error objects', () => {
  const structured = normalizeError({
    error: {
      code: 'validation_error',
      message: '字段无效\n附加说明',
      details: 'Bearer hidden-token',
      fields: [
        { path: ['host', 'port'], code: 'range', message: '端口超范围' },
      ],
    },
  });
  assert.equal(structured.code, 'validation_error');
  assert.equal(structured.message, '字段无效');
  assert.equal(structured.details, 'Bearer [redacted]');
  assert.equal(structured.fields.length, 1);
  assert.deepEqual(structured.fields[0].path, ['host', 'port']);

  const reqErr = normalizeError(
    new RequestError(
      { code: 'conflict', message: '状态冲突', details: '详情', fields: [] },
      409,
    ),
  );
  assert.equal(reqErr.code, 'conflict');
  assert.match(reqErr.details ?? '', /HTTP 409/);

  const legacy = normalizeError({ error: '旧接口报错' });
  assert.equal(legacy.code, 'request_error');
  assert.equal(legacy.message, '旧接口报错');

  const native = normalizeError(new Error('网络中断'));
  assert.equal(native.code, 'client_error');
  assert.equal(native.message, '网络中断');
});

test('parseResponseError parses structured JSON and rejects invalid HTML without leaking raw body', async () => {
  const jsonResponse = new Response(
    JSON.stringify({
      error: {
        code: 'unauthorized',
        message: '配对会话已失效',
        details: null,
        fields: [],
      },
    }),
    {
      status: 401,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    },
  );
  const parsed = await parseResponseError(jsonResponse);
  assert.equal(parsed.status, 401);
  assert.equal(parsed.code, 'unauthorized');
  assert.equal(parsed.message, '配对会话已失效');

  const htmlResponse = new Response(
    '<html><body>secret proxy dump</body></html>',
    {
      status: 502,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    },
  );
  const htmlErr = await parseResponseError(htmlResponse, '网关异常');
  assert.equal(htmlErr.code, 'invalid_response');
  assert.equal(htmlErr.message, '网关异常');
  assert.equal(htmlErr.problem.details, null);

  await assert.rejects(
    () =>
      parseJsonResponse(
        new Response('not-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    (err) => err instanceof RequestError && err.code === 'invalid_response',
  );
});

test('errorDetails guards against circular references and throwing getters', () => {
  const cyclic = { message: 'boom' };
  cyclic.cause = cyclic;
  assert.equal(errorDetails(cyclic), 'boom');

  const hostile = Object.defineProperty({}, 'message', {
    get() {
      throw new Error('getter explosion');
    },
  });
  assert.equal(errorDetails(hostile), '');
});

test('createErrorCenter enforces max visible, 10s dedupe, 8s pauseable countdown, and history cap', () => {
  const center = createErrorCenter();

  // Deduplicates identical transient errors within 10s and does not re-pop dismissed ones.
  const firstId = center.reportError('保存失败', {
    source: '设置',
    description: '磁盘满',
  });
  const secondId = center.reportError('保存失败', {
    source: '设置',
    description: '磁盘满',
  });
  assert.equal(firstId, secondId);
  assert.equal(center.getState().reports[0].count, 2);
  assert.equal(center.getState().reports[0].visible, true);

  center.dismissError(firstId);
  assert.equal(center.getState().reports[0].visible, false);
  center.reportError('保存失败', { source: '设置', description: '磁盘满' });
  assert.equal(center.getState().reports[0].count, 3);
  assert.equal(center.getState().reports[0].visible, false);

  // Max 3 visible overlays at once; 4th goes straight to history.
  const ids = [1, 2, 3, 4].map((index) =>
    center.reportError(`错误 ${index}`, { source: '测试' }),
  );
  const visible = center.getState().reports.filter((item) => item.visible);
  assert.equal(visible.length, MAX_VISIBLE);
  assert.equal(
    center.getState().reports.find((item) => item.id === ids[3])?.visible,
    false,
  );

  // Countdown pauses for paused ids and dismisses non-paused ids after 8s.
  const paused = new Set([ids[0]]);
  center.elapseErrors(AUTO_DISMISS_MS, paused);
  assert.equal(
    center.getState().reports.find((item) => item.id === ids[0])?.visible,
    true,
  );
  assert.equal(
    center.getState().reports.find((item) => item.id === ids[1])?.visible,
    false,
  );

  // History cap stays bounded at 50 while preserving currently visible items.
  for (let i = 0; i < MAX_HISTORY + 15; i += 1) {
    center.reportError(`批量失败 ${i}`, { overlay: false });
  }
  assert.equal(center.getState().reports.length, MAX_HISTORY);
  assert.ok(center.getState().reports.some((item) => item.id === ids[0]));
});

test('identity notices do not re-trigger after ignore or clear, and inline details open history without overlay', () => {
  const center = createErrorCenter();

  center.reportErrorNotice('backend:offline', '后台断连', { source: '网关' });
  assert.equal(center.getState().reports.length, 1);
  assert.equal(center.getState().reports[0].visible, true);

  // Ignoring removes report and closes history if last, while preserving identity memory.
  const id = center.getState().reports[0].id;
  center.setErrorHistoryOpen(true);
  assert.equal(center.getState().historyOpen, true);
  assert.equal(center.getState().reports[0].visible, false);

  center.ignoreError(id);
  assert.equal(center.getState().reports.length, 0);
  assert.equal(center.getState().historyOpen, false);

  // Re-reporting same identity does not re-pop.
  center.reportErrorNotice('backend:offline', '后台断连', { source: '网关' });
  assert.equal(center.getState().reports.length, 0);

  // Clearing history also keeps identity memory intact.
  center.reportErrorNotice('tunnel:failed', '隧道异常', { source: '公网' });
  center.clearErrors();
  assert.equal(center.getState().reports.length, 0);
  center.reportErrorNotice('tunnel:failed', '隧道异常', { source: '公网' });
  assert.equal(center.getState().reports.length, 0);

  // Inline details restores history item and targets it without spawning a toast overlay.
  const restoredId = center.showErrorNoticeDetails(
    'tunnel:failed',
    '隧道异常',
    {
      source: '公网',
      description: '连接超时',
    },
  );
  assert.equal(center.getState().historyOpen, true);
  assert.equal(center.getState().historyTarget?.id, restoredId);
  assert.equal(center.getState().reports[0].visible, false);
  assert.match(copyableError(center.getState().reports[0]), /连接超时/);
});
