// C4 会话三工具 + 三级回执单测（M2⑦）。
// 验收口径（spec M2）：三级回执链（accepted→progress→terminal）；单例复用（open 幂等）；幂等键防重复投递。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionRegistry, sessionToolsEnabled, RECEIPT_LEVELS } from './session-tools.mjs';

test('三级回执链：send_session 走完 accepted → progress → terminal', () => {
  const reg = createSessionRegistry();
  const opened = reg.tools.open_session.call('manager', {});
  assert.equal(opened.reused, false);
  assert.equal(opened.receipt.level, 'accepted');

  const sent = reg.tools.send_session.call('manager', { session_id: opened.session_id, input: 'hello' });
  assert.equal(sent.output, 'echo: hello');
  assert.deepEqual(sent.receipts.map(r => r.level), [...RECEIPT_LEVELS], '受理/进展/终态三级齐');
  assert.ok(sent.receipts.every(r => r.session_id === opened.session_id), '回执绑定会话');
});

test('单例复用：同 session_id 二次 open 返回 reused=true 不重开', () => {
  const reg = createSessionRegistry();
  const a = reg.tools.open_session.call('manager', {});
  const b = reg.tools.open_session.call('dev', { session_id: a.session_id });
  assert.equal(b.reused, true);
  assert.equal(b.session_id, a.session_id);
  assert.equal(reg.size, 1, '进程内单例会话');
});

test('幂等键：同 key 二次 send 不重复投递（回放原回执链）', () => {
  const reg = createSessionRegistry();
  const { session_id } = reg.tools.open_session.call('manager', {});
  const first = reg.tools.send_session.call('manager', { session_id, input: 'x', idempotency_key: 'k-1' });
  const again = reg.tools.send_session.call('manager', { session_id, input: 'x', idempotency_key: 'k-1' });
  assert.equal(again.deduped, true);
  assert.deepEqual(again.receipts, first.receipts, '回放原三级回执，不新增');
  assert.equal(reg.session(session_id).history.length, 1, '不双花');
});

test('close_session：accepted + terminal 两级；关闭后 send 拒绝', () => {
  const reg = createSessionRegistry();
  const { session_id } = reg.tools.open_session.call('manager', {});
  const closed = reg.tools.close_session.call('manager', { session_id });
  assert.deepEqual(closed.receipts.map(r => r.level), ['accepted', 'terminal']);
  assert.equal(closed.status, 'closed');
  const after = reg.tools.send_session.call('manager', { session_id, input: 'late' });
  assert.ok(after.error, '已关闭会话拒收');
});

test('开关与处理器注入：ROUTER_MCP_SESSION 控制挂载；handler 可替换且回执落失败终态', () => {
  assert.equal(sessionToolsEnabled({}), false);
  assert.equal(sessionToolsEnabled({ ROUTER_MCP_SESSION: '1' }), true);
  assert.equal(sessionToolsEnabled({ ROUTER_MCP_SESSION: 'off' }), false);
  const reg = createSessionRegistry({ handler: () => { throw new Error('boom'); } });
  const { session_id } = reg.tools.open_session.call('manager', {});
  const sent = reg.tools.send_session.call('manager', { session_id, input: 'x' });
  assert.equal(sent.error, 'boom');
  assert.equal(sent.receipts.at(-1).level, 'terminal', '失败也落终态回执');
  assert.equal(sent.receipts.at(-1).ok, false);
});
