import { useState } from "react";
import ConversationMessage from "./ConversationMessage";
import type { Message } from "./conversationFeed";

// Local disclosure only. UserQueryBody already keeps its own DOM, selection and
// animation anchor; historical rows never acquire query delivery controls.
export default function EarlierHistoryMessage({ message, threadId, onQuote }: {
  message: Message;
  threadId: string;
  onQuote?: (text: string, options?: { fromSelection?: boolean }) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return <ConversationMessage message={message} threadId={threadId} onQuote={onQuote}
    queryDisclosure={message.role === "user" ? { expanded, toggle: open => setExpanded(open) } : undefined} />;
}
