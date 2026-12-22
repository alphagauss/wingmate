import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createErrorCenter,
  normalizeError,
  parseResponseError,
  redactErrorText,
} from '../src/ui/error-center.ts';

test('脱敏并解析结构化错误响应', async () => {
  const safe = redactErrorText(
    'Authorization: Bearer secret-123\npassword=abc',
  );
  assert.ok(!safe.includes('secret-123'));
  assert.ok(!safe.includes('=abc'));

  const response = new Response(
    JSON.stringify({
      error: {
        code: 'validation_error',
        message: '请输入文本',
        details: null,
        fields: [],
      },
    }),
    {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    },
  );
  const parsed = await parseResponseError(response);
  assert.equal(parsed.code, 'validation_error');
  assert.equal(parsed.message, '请输入文本');
  assert.equal(normalizeError(parsed).code, 'validation_error');
});

test('插件内错误中心支持身份去重、历史上限与详情定位', () => {
  const center = createErrorCenter();
  center.reportErrorNotice('submit:1', '统计失败', { source: '文本统计' });
  assert.equal(center.getState().reports.length, 1);
  center.clearErrors();
  center.reportErrorNotice('submit:1', '统计失败', { source: '文本统计' });
  assert.equal(center.getState().reports.length, 0);

  const id = center.showErrorNoticeDetails('submit:1', '统计失败', {
    source: '文本统计',
    description: '连接超时',
  });
  assert.equal(center.getState().historyOpen, true);
  assert.equal(center.getState().historyTarget?.id, id);
  assert.equal(center.getState().reports[0].visible, false);
});
