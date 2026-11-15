import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationActivityText } from '../src/conversationActivityText.ts';
import { sourceTranslation } from '../src/displayTranslation.ts';
import { englishMessages as messages } from '../src/i18nCore.ts';
const base = { state: 'working', turnId: 'current', operation: 'command', detail: 'actions', ageMs: 120000,
  hasAction: true, messageAgeMs: 7 * 60000, operationAgeMs: 45 * 60000, confirmedAgeMs: 0,
  latestAction: { label: 'build', state: 'started', ageMs: 120000 } };
const en = (key, values) => sourceTranslation(messages[key] ?? key, values);
test('one latest concrete action and its own time replace background-call and reply clocks', () => {
  assert.deepEqual(conversationActivityText(base), { primary: '开始构建应用', time: '2分钟前', reply: undefined, title: '最近核对：刚刚' });
  assert.deepEqual(conversationActivityText(base, en), { primary: 'Started: Build the app', time: '2m ago', reply: undefined, title: 'Checked Just now' });
  const checked = conversationActivityText({ ...base, confirmedAgeMs: 60000 });
  assert.equal(checked.primary, conversationActivityText(base).primary); assert.equal(checked.time, conversationActivityText(base).time);
});
test('returned and failed call descriptions do not claim the whole task succeeded', () => {
  const returned = conversationActivityText({ ...base, latestAction: { label: 'file', state: 'completed', ageMs: 1000 } });
  assert.equal(returned.primary, '修改文件已结束'); assert.equal(returned.time, '刚刚'); assert.equal(returned.reply, undefined);
  const failed = conversationActivityText({ ...base, latestAction: { label: 'test', state: 'failed', ageMs: 60000 } });
  assert.equal(failed.primary, '运行测试返回错误'); assert.doesNotMatch(failed.primary, /任务成功|正常|卡住/);
});
test('a displayed reply excerpt remains literal text and keeps its descriptor time', () => {
  const text = '<img onerror=alert(1)> Visible progress';
  const latest = conversationActivityText({ ...base, latestAction: { label: 'message', state: 'updated', ageMs: 180000, summary: text } });
  assert.equal(latest.primary, text); assert.equal(latest.time, '3分钟前');
});
test('missing action evidence and stale observation never manufacture progress', () => {
  for (const ageMs of [null, 0, NaN, Infinity, -1]) {
    const value = conversationActivityText({ ...base, ageMs, latestAction: undefined });
    assert.equal(value.primary, '等待新的进展'); assert.equal(value.time, undefined); assert.equal(value.reply, undefined);
  }
  const stale = conversationActivityText({ ...base, state: 'unconfirmed', detail: 'confirmed', confirmedAgeMs: 120000 });
  assert.equal(stale.primary, '状态待核对'); assert.equal(stale.reply, '上次确认：2分钟前');
  assert.doesNotMatch(stale.primary, /构建|正常|运行45/);
});
