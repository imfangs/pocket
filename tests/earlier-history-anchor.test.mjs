import test from 'node:test';
import assert from 'node:assert/strict';
import { earlierMessageKey } from '../src/earlierHistory.ts';
import { captureEarlierHistoryAnchor, restoreEarlierHistoryAnchor } from '../src/earlierHistoryAnchor.ts';
const key = id => earlierMessageKey({ id });
function fixture() {
  const root = { scrollTop: 140, getBoundingClientRect: () => ({ top: 50, bottom: 550 }), querySelectorAll: () => nodes };
  const row = (id, y, hidden = false) => ({ dataset: { messageId: id }, y,
    getBoundingClientRect() { return { top: 50 + this.y - root.scrollTop, bottom: 150 + this.y - root.scrollTop, width: hidden ? 0 : 300, height: hidden ? 0 : 100 }; } });
  const nodes = [row('shared-assistant', 5, true), row('native-user', 100), row('shared-assistant', 220), row('other', 700)];
  return { root, nodes };
}
test('the first shared visible identity can follow a different native user ID', () => {
  const { root } = fixture();
  assert.deepEqual(captureEarlierHistoryAnchor(root), { id: key('native-user'), offset: -40 });
  assert.deepEqual(captureEarlierHistoryAnchor(root, new Set([key('shared-assistant')])), { id: key('shared-assistant'), offset: 80 });
  assert.equal(captureEarlierHistoryAnchor(root, new Set(['same-text-but-different-id'])), null);
});
test('prepend restores the same visible offset, skipping the hidden live copy', () => {
  const { root, nodes } = fixture(), anchor = captureEarlierHistoryAnchor(root, new Set([key('shared-assistant')]));
  nodes.slice(1).forEach(node => { node.y += 500; });
  restoreEarlierHistoryAnchor(root, anchor);
  assert.equal(root.scrollTop, 640);
  assert.equal(nodes[2].getBoundingClientRect().top - root.getBoundingClientRect().top, 80);
});

test('restoring an older question uses the original turn when another question reused its item ID', () => {
  const { root, nodes } = fixture();
  for (const [index, turnId] of [[1, 'earlier'], [2, 'later']]) {
    nodes[index].dataset = { messageId: 'reused', historyPosition: earlierMessageKey({ id: 'reused', isQuestion: true, turnId }) };
  }
  const anchor = captureEarlierHistoryAnchor(root, new Set([nodes[2].dataset.historyPosition]));
  nodes[2].y += 400;
  restoreEarlierHistoryAnchor(root, anchor);
  assert.equal(root.scrollTop, 540);
});
