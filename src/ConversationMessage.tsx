import { earlierMessageKey } from "./earlierHistory";
import { AppIcon } from "./ui/AppIcon";
import { t, useLocale } from "./i18n";
import { Check, CornerUpLeft } from "lucide-react";
import CopyButton from "./CopyButton";
import { IconButton } from "./ui/IconButton";
import { selectedTextInside } from "./ComposerSelectionQuote";
import MessageMarkdown from "./MessageMarkdown";
import { presentUserMessage } from "./userMessage";
import AnnotationQuotes, { type AnnotationLayoutChange } from "./AnnotationQuotes";
import type { Message } from "./conversationFeed";
import { formatDuration } from "./TurnDuration";
import { readableCodexMarkdown } from "./codexMarkup";
import { createdThreadParts } from "./createdThreadParts";
import MessageTaskCard from "./MessageTaskCard";
import { messageReferenceDefinitions } from "./messageDetails";
import { displayMessageMarkdown } from "./messageEnvelope";
import { createContext, useContext, useMemo, useRef, type Ref, type ReactNode } from "react";
import AttachmentList from "./AttachmentList";
import UnavailableAttachmentList from "./UnavailableAttachmentList";
import { sanitizeUnavailableAttachments } from "../shared/unavailable-attachments.mjs";
import { unavailableAttachmentText } from "./unavailableAttachmentText";
import { ImagePreviewGroup } from "./ImagePreviewProvider";
import UserQueryBody, { type QueryDisclosure } from "./UserQueryBody";
import HeartbeatTrigger from "./HeartbeatTrigger";
import SubagentNotificationMessage from "./SubagentNotificationMessage";
import { subagentNotification } from "./subagentNotification";
import MessageTimestamp, { ProgressMessageFooter } from "./MessageTimestamp";
import { validMessageTimestamp } from "./messageTime";
import "./message-footer.css";

export const ProviderContext = createContext<"codex" | "claude">("codex");

export default function ConversationMessage({ message, threadId, recentlySent = false, queryDisclosure, readMarker, changeLayout, queryDelivery, onQuote, provider }: {
  message: Message; threadId?: string; recentlySent?: boolean; queryDisclosure?: QueryDisclosure; readMarker?: Ref<HTMLDivElement>; changeLayout?: AnnotationLayoutChange;
  queryDelivery?: { requestId: string; state?: string; controls: ReactNode; hasControls: boolean };
  onQuote?: (text: string, options?: { fromSelection?: boolean }) => void;
  provider?: "codex" | "claude";
}) {
  const locale = useLocale();
  const contextProvider = useContext(ProviderContext);
  const isClaude = (provider ?? contextProvider) === "claude";
  const articleRef = useRef<HTMLElement>(null);
  const pendingSelectionRef = useRef("");
  const notification = useMemo(() => message.isQuestion ? null : subagentNotification(message.text), [message.isQuestion, message.text]);
  const unavailableAttachments = useMemo(() => message.role === "user"
    ? sanitizeUnavailableAttachments(message.unavailableAttachments) : [], [message.role, message.unavailableAttachments]);
  const userText = unavailableAttachmentText(message.text, unavailableAttachments.length,
    !message.truncated && message.unavailableAttachmentPlaceholder === true);
  const presentation = useMemo<ReturnType<typeof presentUserMessage>>(() => {
    if (notification) return { text: notification.text, copyText: [t(notification.label), notification.text, notification.continuation].filter(Boolean).join("\n\n"), annotations: [] };
    if (message.role === "user") return presentUserMessage(userText, t, !message.truncated && message.attachmentEnvelope === true);
    const text = readableCodexMarkdown(message.text, t);
    return { text, copyText: text, annotations: [], automationInstructions: undefined };
  }, [message.role, message.text, userText, message.truncated, message.attachmentEnvelope, notification, locale]);
  const displayText = presentation.text;
  const taskParts = useMemo(() => message.role === "assistant" && !message.isQuestion && !notification
    ? createdThreadParts(message.text) : [], [message.role, message.isQuestion, message.text, notification]);
  const taskCards = taskParts.some(part => part.kind === "created-thread");
  const definitions = useMemo(() => taskCards ? messageReferenceDefinitions(displayMessageMarkdown(displayText)) : "", [taskCards, displayText]);
  const progress =
    message.role === "assistant" && !message.isQuestion && message.phase === "commentary";
  const final = !message.isQuestion && (message.phase === "final_answer" || message.phase === "final");
  const kind =
    notification ? "notification" : message.role === "user" ? "user" : progress ? "progress" : "answer";
  const label =
    notification ? notification.label : kind === "user"
      ? "你"
      : message.isQuestion
        ? isClaude ? "Claude · 问题" : "Codex · 问题"
        : progress
          ? isClaude ? "Claude · 过程" : "Codex · 过程"
          : final
            ? isClaude ? "Claude · 最终回复" : "Codex · 最终回复"
            : isClaude ? "Claude · 回复" : "Codex · 回复";
  const confirmed = kind === "user" && recentlySent;
  const copyable = kind !== "progress" && !!presentation.copyText.trim();
  const quotable = !!onQuote && kind === "answer" && copyable;
  const timestamp = message.timestamp;
  const hasTimestamp = validMessageTimestamp(timestamp);
  const duration = final && message.turnDurationMs != null ? formatDuration(message.turnDurationMs) : null;
  return (
    <ImagePreviewGroup>
    <article
      ref={articleRef}
      className={`conversation-message ${message.role} message-${kind}${confirmed ? " is-recently-sent" : ""}${queryDelivery ? " query-message" : ""}`}
      data-message-id={message.id}
      data-history-position={message.isQuestion && message.turnId ? earlierMessageKey(message) : undefined}
      data-query-id={queryDelivery?.requestId}
      data-query-state={queryDelivery?.state}
      tabIndex={queryDelivery ? -1 : undefined}
      aria-label={t(label)}
    >
      {notification ? <SubagentNotificationMessage notification={notification} changeLayout={changeLayout} readMarker={readMarker} /> : presentation.automationInstructions ? <HeartbeatTrigger instructions={presentation.automationInstructions} changeLayout={changeLayout} /> : taskCards ? <div className="message-task-body">
        {taskParts.map((part, index) => part.kind === "created-thread"
          ? <MessageTaskCard key={`task-${part.threadId}-${index}`} threadId={part.threadId} />
          : part.text.trim() && <MessageMarkdown key={`text-${index}`} text={readableCodexMarkdown(part.text, t)} codex={false}
              images={message.images} files={!message.truncated ? message.files : undefined} threadId={threadId} referenceDefinitions={definitions} />)}
      </div> : displayText.trim() && (kind === "user" && queryDisclosure ? <UserQueryBody text={displayText} images={message.images} disclosure={queryDisclosure} /> : <MessageMarkdown
        images={message.images}
        files={message.role === "assistant" && !message.truncated ? message.files : undefined}
        threadId={threadId}
        text={displayText}
        codex={false}
      />)}
      {(notification?.continuation || presentation.automationContinuation) && <MessageMarkdown
        text={notification?.continuation || presentation.automationContinuation!} images={message.images}
        files={message.role === "assistant" && !message.truncated ? message.files : undefined} threadId={threadId} codex={false} />}
      {presentation.annotations.length > 0 && <AnnotationQuotes annotations={presentation.annotations} changeLayout={changeLayout} />}
      <AttachmentList attachments={message.attachments} />
      {!message.attachments?.length && <UnavailableAttachmentList attachments={unavailableAttachments.length
        ? unavailableAttachments : presentation.envelopeAttachments} />}
      {message.truncated && <small>{t("内容较长，此处已截取。")}</small>}
      {queryDelivery?.controls}
      {kind === "progress" ? hasTimestamp && <ProgressMessageFooter timestamp={timestamp} /> : (hasTimestamp || copyable || confirmed || duration) && <footer className="message-footer">
        {confirmed && !queryDelivery?.hasControls && <span className="message-send-confirmed"><AppIcon icon={Check} kind="marker" aria-hidden="true" />{t("已发送")}</span>}
        {duration && <span className="message-duration">{t("总用时")} <time>{duration}</time></span>}
        {hasTimestamp && <MessageTimestamp timestamp={timestamp} />}
        {quotable && <IconButton
          type="button"
          className="quote-button"
          aria-label={t("引用回复")}
          title={t("引用回复")}
          onPointerDown={() => { pendingSelectionRef.current = selectedTextInside(articleRef.current); }}
          onPointerCancel={() => { pendingSelectionRef.current = ""; }}
          onBlur={() => { pendingSelectionRef.current = ""; }}
          onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
          onClick={() => {
            const selected = pendingSelectionRef.current || selectedTextInside(articleRef.current);
            pendingSelectionRef.current = "";
            if (selected) {
              articleRef.current?.ownerDocument.defaultView?.getSelection?.()?.removeAllRanges();
              onQuote(selected, { fromSelection: true });
            } else {
              onQuote(presentation.copyText, { fromSelection: false });
            }
          }}
        >
          <AppIcon icon={CornerUpLeft} kind="action" aria-hidden="true" />
        </IconButton>}
        {copyable && <CopyButton text={presentation.copyText} label={notification ? t("复制子任务结果") : kind === "user" ? t("复制这条消息") : t("复制回复")} />}
      </footer>}
      {readMarker && !notification?.text && <div ref={readMarker} data-pocket-read-marker="" aria-hidden="true" style={{ height: 1 }} />}
    </article>
    </ImagePreviewGroup>
  );
}
