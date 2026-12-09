import { heartbeatFallback, heartbeatMessage } from "./heartbeatMessage.ts";
import { isQuestionReplyEnvelope } from "./questionReply.ts";
import { parseResponseAnnotations } from "./responseAnnotations.ts";
import { subagentNotification, subagentNotificationFallback } from "./subagentNotification.ts";
import { unavailableAttachmentText } from "./unavailableAttachmentText.ts";
import { stripAmbientBrowserContext } from "./userMessage.ts";
import { sanitizeUnavailableAttachments } from "../shared/unavailable-attachments.mjs";
import { userAttachmentEnvelope } from "../shared/user-attachment-envelope.mjs";

export const MAX_DRAFT_LENGTH = 16000;
export const MAX_QUOTE_SELECTION_LENGTH = 2000;
export const MAX_QUOTE_MESSAGE_LENGTH = 1200;

export type RecallableMessageLike = {
  id: string;
  role: string;
  text: string;
  origin?: string;
  isQuestion?: boolean;
  truncated?: boolean;
  attachmentEnvelope?: boolean;
  unavailableAttachmentPlaceholder?: boolean;
  unavailableAttachments?: unknown;
};

export type RecallCandidate = {
  messageId: string;
  text: string;
};

export type RecallGuardState = {
  targetAvailable: boolean;
  draftText: string;
  hasAttachments: boolean;
  hasDraftRequestId: boolean;
  hasUnresolvedSubmission: boolean;
  sending: boolean;
  composing: boolean;
  hasCandidate: boolean;
};

export type QuoteDraftResult =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; reason: "empty" | "draft_full" };

function normalizeNewlines(value: string) {
  return value.replace(/\r\n?/g, "\n");
}

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}

export function safeTruncate(text: string, maxLength: number) {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  if (maxLength === 1) return "…";
  let end = maxLength - 1;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) end--;
  return text.slice(0, end).trimEnd() + "…";
}

function blockquoteLines(text: string) {
  return text.split("\n").map(line => (line ? `> ${line}` : ">")).join("\n");
}

export function formatQuoteBlock(rawText: string, maxLength = MAX_QUOTE_SELECTION_LENGTH): { block: string; truncated: boolean } | null {
  const normalized = normalizeNewlines(rawText).trim();
  if (!normalized) return null;
  const shortened = safeTruncate(normalized, maxLength);
  return {
    block: blockquoteLines(shortened),
    truncated: shortened !== normalized,
  };
}

export function appendQuoteToDraft(
  currentDraft: string,
  rawQuote: string,
  options: { maxQuoteLength?: number; maxDraftLength?: number } = {},
): QuoteDraftResult {
  const maxDraftLength = options.maxDraftLength ?? MAX_DRAFT_LENGTH;
  const maxQuoteLength = options.maxQuoteLength ?? MAX_QUOTE_SELECTION_LENGTH;
  const normalizedQuote = normalizeNewlines(rawQuote).trim();
  if (!normalizedQuote) return { ok: false, reason: "empty" };

  const normalizedDraft = normalizeNewlines(currentDraft);
  const hasExisting = normalizedDraft.trim().length > 0;
  const prefix = hasExisting ? normalizedDraft.replace(/\n+$/, "") : "";
  const separator = hasExisting ? "\n\n" : "";
  const suffix = "\n\n";
  const maxBlockLength = maxDraftLength - prefix.length - separator.length - suffix.length;
  // Minimum readable blockquote is "> …" (3 chars). Never truncate the user's existing draft.
  if (maxBlockLength < 3) return { ok: false, reason: "draft_full" };

  const initialBudget = Math.min(maxQuoteLength, normalizedQuote.length, maxBlockLength);
  let candidate = safeTruncate(normalizedQuote, initialBudget);
  let block = blockquoteLines(candidate);
  if (block.length > maxBlockLength) {
    let low = 1;
    let high = initialBudget - 1;
    let bestCandidate = "";
    let bestBlock = "";
    while (low <= high) {
      const mid = (low + high) >> 1;
      const nextCandidate = safeTruncate(normalizedQuote, mid);
      const nextBlock = blockquoteLines(nextCandidate);
      if (nextBlock.length <= maxBlockLength) {
        bestCandidate = nextCandidate;
        bestBlock = nextBlock;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (!bestBlock) return { ok: false, reason: "draft_full" };
    candidate = bestCandidate;
    block = bestBlock;
  }

  return {
    ok: true,
    text: `${prefix}${separator}${block}${suffix}`,
    truncated: candidate !== normalizedQuote,
  };
}

export function previewQuoteText(rawText: string, maxLength = 72) {
  const collapsed = rawText.replace(/\s+/g, " ").trim();
  return safeTruncate(collapsed, maxLength);
}

function isClaudeSystemUserMessage(text: string): boolean {
  return (
    /^<task-notification(?:\s|>)/i.test(text) ||
    /^\[Request interrupted by user(?:\s|\]|\.)/i.test(text) ||
    /^This session is being continued from a previous conversation\b/i.test(text)
  );
}

function stripLeadingBlockquote(text: string): string {
  if (!text.startsWith("> ")) return text;
  const lines = text.split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line === ">" || line.startsWith("> ") || line.trim() === "") {
      index++;
      continue;
    }
    break;
  }
  return lines.slice(index).join("\n").trim();
}

/**
 * Extract only plain, user-authored query text from a visible history message.
 * Skips assistant/tool turns, truncated entries, delegated/system envelopes,
 * structured question answers, attachment-only messages, and annotation preambles.
 */
export function extractRecallableUserText(message: RecallableMessageLike): string | null {
  if (message.role !== "user" || message.truncated || message.isQuestion || message.origin === "codex_delegation") return null;
  const unavailableAttachments = sanitizeUnavailableAttachments(message.unavailableAttachments);
  const baseText = unavailableAttachmentText(
    message.text,
    unavailableAttachments.length,
    message.unavailableAttachmentPlaceholder === true,
  );
  if (!baseText.trim()) return null;

  let body = baseText;
  if (message.attachmentEnvelope === true) {
    const envelope = userAttachmentEnvelope(body) || (!body.endsWith("\n") && userAttachmentEnvelope(body + "\n"));
    if (!envelope) return null;
    body = envelope.query;
  }

  if (subagentNotification(body) || subagentNotificationFallback(body)) return null;
  if (heartbeatMessage(body) || heartbeatFallback(body)) return null;

  body = stripAmbientBrowserContext(body);

  const annotations = parseResponseAnnotations(body);
  if (annotations) body = annotations.query;

  if (isQuestionReplyEnvelope(body)) return null;

  const normalized = normalizeNewlines(body).trim();
  if (!normalized || isClaudeSystemUserMessage(normalized)) return null;

  const trimmed = stripLeadingBlockquote(normalized);
  if (!trimmed || trimmed.length > MAX_DRAFT_LENGTH) return null;
  return trimmed;
}

export function findLastRecallableUserQuery(messages: readonly RecallableMessageLike[]): RecallCandidate | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const text = extractRecallableUserText(message);
    if (text) return { messageId: message.id, text };
  }
  return null;
}

export function canRecallPreviousQuery(state: RecallGuardState): boolean {
  return (
    state.targetAvailable &&
    state.hasCandidate &&
    !state.draftText.trim() &&
    !state.hasAttachments &&
    !state.hasDraftRequestId &&
    !state.hasUnresolvedSubmission &&
    !state.sending &&
    !state.composing
  );
}
