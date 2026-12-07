import type { QueryDraft } from "./queryDraft";
import type { CodexQueueReceipt } from "./codexQueue";

// An async result may only change the exact draft that started its operation.
// Compare identity rather than text: a later edit can contain identical text.
export function captureDraft(drafts: Map<string, QueryDraft>, key: string) {
  let expected = drafts.get(key);
  const current = () => drafts.get(key) === expected;
  return {
    current,
    set(next: QueryDraft) {
      if (!current()) return false;
      drafts.set(key, next);
      expected = next;
      return true;
    },
    clear() {
      if (!current()) return false;
      drafts.delete(key);
      expected = undefined;
      return true;
    },
  };
}

// A phone can leave the detail while the POST is in flight. The authenticated
// draft map outlives that view; a fresh edit, even of identical text, does not
// inherit the earlier draft's receipt. Nothing about this binding goes to disk.
const nativeSends = new WeakMap<QueryDraft, { scope: string; requestId: string }>();

export function bindNativeDraft(draft: QueryDraft | undefined, scope: string, requestId: string) {
  if (draft) nativeSends.set(draft, { scope, requestId });
}

export function acknowledgedNativeDraft(draft: QueryDraft | undefined, scope: string, receipts: readonly CodexQueueReceipt[]) {
  const send = draft && nativeSends.get(draft);
  if (!draft || !send || send.scope !== scope) return false;
  const receipt = receipts.find(row => row.requestId === send.requestId);
  if (!receipt || receipt.withdrawal?.status === "withdrawn" ||
      receipt.status !== "native_queued" && !(receipt.status === "accepted" && receipt.turnId)) return false;
  const ids = receipt.attachmentIds ?? [], files = draft.attachments ?? [];
  return (receipt.text === draft.text.trim() || receipt.status === "accepted" && !receipt.text) &&
    files.length === ids.length && files.every((file, index) => file.id === ids[index]);
}
