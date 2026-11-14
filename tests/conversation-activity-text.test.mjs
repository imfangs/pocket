import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationActivityText } from '../src/conversationActivityText.ts';
import { sourceTranslation } from '../src/displayTranslation.ts';
import { englishMessages as messages } from '../src/i18nCore.ts';

const base = { state: 'working', turnId: 'current', operation: null, detail: 'actions', ageMs: 18 * 60000,
  hasAction: true, messageAgeMs: 23 * 60000, confirmedAgeMs: 0 };
const en = (key, values) => sourceTranslation(messages[key] ?? key, values);

test('primary action silence and last reply are distinct; rechecking affects only the title', () => {
  assert.deepEqual(conversationActivityText(base), { primary: '18分钟未见新动作', reply: '最近回复23分钟前', title: '最近核对：刚刚' });
  assert.deepEqual(conversationActivityText(base, en), { primary: 'No new activity for 18m', reply: 'Last reply 23m ago', title: 'Checked Just now' });
  const later = conversationActivityText({ ...base, confirmedAgeMs: 10 * 60000 });
  assert.equal(later.primary, conversationActivityText(base).primary); assert.equal(later.reply, conversationActivityText(base).reply);
});

test('an unfinished operation names its duration and lack of a result, without a healthy-progress claim', () => {
  for (const operation of ['command', 'tool', 'file', 'delegation']) {
    const caption = conversationActivityText({ ...base, detail: 'operation', operation, ageMs: 8 * 60000 });
    assert.match(caption.primary, /8分钟 · 未返回/); assert.doesNotMatch(caption.primary, /未见新动作|完成|成功/);
    assert.match(conversationActivityText({ ...base, detail: 'operation', operation, ageMs: 8 * 60000 }, en).primary, /8m · no result/);
  }
});

test('first-turn waiting and unknown timing never pretend a fresh action occurred', () => {
  assert.equal(conversationActivityText({ ...base, ageMs: 1000, hasAction: false }).primary, '等待新动作');
  assert.equal(conversationActivityText({ ...base, ageMs: 1000, hasAction: true }).primary, '刚有新动作');
  for (const ageMs of [null, NaN, Infinity, -1]) assert.equal(conversationActivityText({ ...base, ageMs }).primary, '暂无动作时间记录');
});

test('duplicated, missing or unconfirmed reply timing does not add a redundant second line', () => {
  for (const messageAgeMs of [null, 18 * 60000, 18 * 60000 + 59000, 5000, NaN, Infinity, -1])
    assert.equal(conversationActivityText({ ...base, messageAgeMs }).reply, undefined);
  const stale = conversationActivityText({ ...base, state: 'unconfirmed', detail: 'confirmed', confirmedAgeMs: 120000 });
  assert.equal(stale.primary, '状态待核对'); assert.equal(stale.reply, '上次确认：2分钟前');
  assert.doesNotMatch(stale.primary + stale.reply, /新动作|未返回|正常/);
});
