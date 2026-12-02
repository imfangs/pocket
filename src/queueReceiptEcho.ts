import type { Message, SavedTranscript } from "./conversationFeed";
import { queueFingerprint } from "./queueRequestIdentity.ts";

type Source = Pick<SavedTranscript, "messages" | "hasMore" | "turnTiming" | "recordedTurn"> & { source: string };

export async function recoveredQueueEcho(scope: string, requestId: string, turnId: string, hash: string, history: Source) {
  if (!globalThis.crypto?.subtle || !["desktop", "rollout"].includes(history.source)) return false;
  const messages = history.messages;
  const users = messages.filter(message => message.role === "user" && message.turnId === turnId && message.origin !== "codex_delegation");
  const named = messages.filter(message => message.role === "user" && message.clientMessageId === requestId);
  let candidate: Message | undefined;
  if (named.length) {
    if (named.length !== 1 || named[0].turnId !== turnId || named[0].origin === "codex_delegation") return false;
    candidate = named[0];
  } else {
    // Saved rollouts often lack the client UUID. Bind their sole ordinary input
    // to the independently confirmed turn, with both ends of that turn in view.
    if (history.source !== "rollout" || users.length !== 1 || users[0].clientMessageId) return false;
    candidate = users[0];
    const index = messages.indexOf(candidate);
    const coversBeginning = history.hasMore === false || messages.slice(0, index).some(item => item.turnId && item.turnId !== turnId);
    const terminal = ["completed", "failed", "interrupted"];
    const after = messages.slice(index + 1);
    const nextTurn = after.findIndex(item => !!item.turnId && item.turnId !== turnId);
    const coversEnd = history.turnTiming?.turnId === turnId ? terminal.includes(history.turnTiming.status) :
      history.recordedTurn?.turnId === turnId ? terminal.includes(history.recordedTurn.status) :
      nextTurn >= 0 && !after.slice(nextTurn).some(item => item.turnId === turnId);
    if (!coversBeginning || !coversEnd) return false;
  }
  if (!candidate.id || candidate.isQuestion || candidate.truncated || candidate.attachments?.length || candidate.unavailableAttachments?.length ||
      candidate.unavailableAttachmentPlaceholder || candidate.attachmentEnvelope || Object.keys(candidate.images ?? {}).length || Object.keys(candidate.files ?? {}).length) return false;
  return await queueFingerprint(scope, candidate.text, []) === hash;
}
