import { sourceTranslation, type DisplayTranslator } from "./displayTranslation.ts";

function parseQuestionReplyRows(text: string): { question: string; answer: string; questionItemId: string }[] | null {
  const source = text.trim(), start = "<send_user_message_question_reply>", end = "</send_user_message_question_reply>";
  if (!source.startsWith(start) || !source.endsWith(end)) return null;
  try {
    const value = JSON.parse(source.slice(start.length, -end.length));
    const rows = Array.isArray(value) ? value : [value];
    if (!rows.length || rows.some(row => !row || typeof row.question !== "string" || typeof row.answer !== "string" || typeof row.questionItemId !== "string")) return null;
    return rows;
  } catch { return null; }
}

export function isQuestionReplyEnvelope(text: string) {
  return parseQuestionReplyRows(text) !== null;
}

export function readableQuestionReply(text: string, translate: DisplayTranslator = sourceTranslation) {
  const rows = parseQuestionReplyRows(text);
  if (!rows) return text;
  return rows.map(row => `${translate("回答：")}${row.question}\n\n${row.answer}`).join("\n\n");
}
