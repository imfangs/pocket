import { AppIcon } from "./ui/AppIcon";
import { IconButton } from "./ui/IconButton";
import { t, useLocale } from "./i18n";
import { Button } from "./ui/Button";
import AutoTextarea from "./AutoTextarea";
import ContextStatus from "./ContextStatus";
import RequestActions from "./RequestActions";
import StopExecution from "./StopExecution";
import TurnDuration from "./TurnDuration";
import QuestionPrompts from "./QuestionPrompts";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArchiveRestore, ArrowDown, ChevronDown, CornerLeftUp, ListPlus, RefreshCw, RotateCcw, Send, LoaderCircle } from "lucide-react";
import ComposerSelectionQuote from "./ComposerSelectionQuote";
import { appendQuoteToDraft, canRecallPreviousQuery, findLastRecallableUserQuery, MAX_QUOTE_MESSAGE_LENGTH, MAX_QUOTE_SELECTION_LENGTH } from "./composerInputAssist";
import "./composer-input-assist.css";
import { api } from "./api";
import { sameQueueFiles, useCodexQueue } from "./codexQueue";
import { visibleQueueEcho } from "./queueReceiptEcho";
import { createPinnedReceiptJournal, type PinnedReceiptRecord } from "./queueReceiptJournal";
import { useDraftReceiptMatch } from "./useDraftReceiptMatch";
import { forgetUploadReservation, queueFingerprint, reservationFingerprints, sameQueueDraft } from "./queueRequestIdentity";
import { CodexQueueReceipts } from "./CodexQueueReceipts";
import { isMissingOriginalReceipt, withManualNativeCheck } from "./receiptCheck";
import type { WithdrawalFor } from "./QueueWithdrawalAction";
import { unresolvedWithdrawal } from "./nativeQueueWithdrawal";
import { acknowledgedNativeDraft, bindNativeDraft, captureDraft } from "./draftTransaction";
import { isNetworkError, readableRequestError } from "./requestError";
import "./conversation-recovery.css";
import "./message-region-focus.css";
import { bindMessageRegionFocus } from "./messageRegionFocus";
import type { Thread } from "./types";
import ConversationMessage, { ProviderContext } from "./ConversationMessage";
import ConversationActivity from "./ConversationActivity";
import { conversationIsWorking } from "./conversationWorking";
import { observeConversationRuntime, conversationRuntimeFeedback, conversationRuntimeIsCurrent, runtimeObservationFreshMs, type RuntimeObservation } from "./conversationRuntimeActivity";
import ProgressDisclosure from "./ProgressDisclosure";
import { isMessageReadingProtected, useProgressMessages } from "./useProgressMessages";
import { rememberHistory, rememberTranscript, startConnectionFeed, startConversationFeed, startTranscriptFeed } from "./conversationFeed";
import type { History, HistoryCache, SavedTranscript, Message } from "./conversationFeed";
import { displayConversation } from "./transcript";
import RecordedTurnStatus from "./RecordedTurnStatus";
import type { ListRecordedActivity, NativeListObservation } from "./listActivityCache";
import { renderMessageKey } from "./displayMessageIdentity";
import { useConversationReadModel } from "./useConversationReadModel";
import { canAdoptReadingPreview } from "./conversationReadModel";
import { cachePreviewReadingProtected } from "./cachePreviewRead";
import TurnFailureMessage from "./TurnFailureMessage";
import { displayedTurnFailures, turnFailurePlacement } from "./turnFailures";
import { createLiveReadingAnchor } from "./liveReadingAnchor";
import { emptyConversationState } from "./conversationReadState";
import Outbox from "./Outbox";
import { verifyPinnedReceipt, waitForSubmission, type SubmissionReceipt as Receipt } from "./submissionReceipt";
import { requestSubmissionReceipt } from "./submissionTransport";
import { createSubmissionReadPolicy, readOriginalSubmissionReceipt } from "./submissionReadPolicy";
import { holdReload, useReloadGuard } from "./updateSafety";
import { connectionFailureHint, connectionFromHistory, isConnectionCompatibilityFailure, newerConnection } from "./threadConnection";
import type { ConnectOptions, OpenThreadResult, ThreadConnection } from "./threadConnection";
import { bindComposerConnectionIntent, createComposerConnectionIntent } from "./composerConnection";
import { bindConversationDwellConnection } from "./conversationDwell";
import "./composer-connection.css";
import { displayedPocketContent, observeVisiblePocketRead } from "./readObservation";
import { pocketReadState, type PocketContent } from "./pocketReadState";
import { createSubmissionFeedbackTracker } from "./submissionFeedback";
import type { AcceptedFeedback } from "./submissionFeedback";
import SubmittedQueryCards from "./SubmittedQueryCards";
import { createSubmittedQueryStore, submittedOutbox, visibleSubmittedQueries, withSubmittedQueryPost } from "./submittedQueries";
import type { SubmittedQuery, SubmittedQueryStore, SubmittedQueryReceipt } from "./submittedQueries";
import { attachmentDraftController, attachmentRefs, attachmentSize, hasDraftAttachments, MAX_ATTACHMENTS, readyAttachments, sameAttachments } from "./attachments";
import { attachmentSubmissionManager } from "./attachmentSubmissionManager";
import { AttachmentPicker, DraftAttachmentList } from "./AttachmentList";
import { useReadingComposer } from "./useReadingComposer";
import { bindMessageScrollDismiss } from "./messageScrollDismiss";
import { useEarlierConversation } from "./useEarlierConversation";
import { earlierMessageKey } from "./earlierHistory";
import EarlierHistoryMessage from "./earlierHistoryMessage";
import "./earlierHistory.css";
import type { ReadingCache } from "./readingCache";
import type { HoldTranscriptPrefetch, TranscriptRead } from "./transcriptReader";
import { currentMachineId } from "./machineScope";
import "./reading-composer.css";
import { queryTimeline, type TimelineQuery } from "./queryTimeline";
import { useDeferredQueryEcho } from "./useDeferredQueryEcho";
import "./query-timeline.css";
import { questionPresentationStore } from "./questionPresentation";
import { readAutoDirectPreference, shouldEnqueueNewMessage, subscribeSendingPreference } from "./sendingPreference";
import { compactionKeepsComposerExpanded, desktopComposerHint } from "./composerStatus";
import { recordUsageFailure, usage } from "./usageAnalytics";
import { useUsageConversation } from "./useUsageConversation";
import type { QueryDraft } from "./queryDraft";
export type { QueryDraft } from "./queryDraft";
const statuses: Record<string, string> = {
  active: "正在运行",
  systemError: "上次运行出错",
  unavailable: "未连接",
};
const emptyDraft: QueryDraft = { text: "" };
const emptyQueryTargets: ReadonlyMap<string, HTMLElement> = new Map();
const isTurnId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const pendingPin = (entries: readonly SubmittedQuery[], scope: string, text: string) => entries.find(item =>
  item.pinnedScope === scope && item.expectedTurnId && item.submittedTextSha256 && item.text.trim() === text &&
  !item.echoed && !item.dismissed && ["submitting", "pending", "unknown", "not_found"].includes(item.status));
export default function Conversation({
  thread,
  drafts,
  historyCache,
  readingCache,
  readingScope, trustedReceiptScope,
  readTranscript,
  holdPrefetch,
  submissions: providedSubmissions,
  onConnect,
  onRestore,
  onActivity,
  refreshTaskStatuses,
  onNativeListObservation, recordedActivity,
  onMacOpenCapability,
  managementBlocked = false,
  managementHint,
}: {
  thread: Thread;
  drafts: Map<string, QueryDraft>;
  historyCache: HistoryCache;
  readingCache?: ReadingCache | null;
  readingScope?: string;
  trustedReceiptScope?: string;
  readTranscript?: TranscriptRead;
  holdPrefetch?: HoldTranscriptPrefetch;
  submissions?: SubmittedQueryStore;
  onConnect: (options?: ConnectOptions) => Promise<OpenThreadResult>;
  onRestore?: () => Promise<void>;
  onActivity?: () => void;
  refreshTaskStatuses?: () => void;
  recordedActivity?: ListRecordedActivity;
  onNativeListObservation?: NativeListObservation;
  onMacOpenCapability?: (available: boolean) => void;
  managementBlocked?: boolean;
  managementHint?: string;
}) {
  useLocale();
  const provider = useContext(ProviderContext);
  const isClaude = provider === "claude";
  const nativeListObserver = useRef(onNativeListObservation); nativeListObserver.current = onNativeListObservation;
  const [localSubmissions] = useState(createSubmittedQueryStore);
  const submissions = providedSubmissions ?? localSubmissions;
  const autoDirect = useSyncExternalStore(subscribeSendingPreference, readAutoDirectPreference, readAutoDirectPreference);
  const submitted = useSyncExternalStore(submissions.subscribe, () => submissions.getThread(thread.id), () => submissions.getThread(thread.id));
  const [uploads] = useState(() => attachmentDraftController(drafts));
  const [uploadSubmissions] = useState(() => attachmentSubmissionManager(drafts, submissions));
  const uploadActions = useMemo(() => uploadSubmissions.actions(thread.id), [uploadSubmissions, thread.id]);
  const subscribeAttachments = useCallback((listener: () => void) => uploads.subscribe(thread.id, listener), [uploads, thread.id]);
  const attachments = useSyncExternalStore(subscribeAttachments, () => uploads.get(thread.id), () => uploads.get(thread.id));
  const readDraft = useCallback(() => drafts.get(thread.id) ?? emptyDraft, [drafts, thread.id]);
  const draft = useSyncExternalStore(subscribeAttachments, readDraft, readDraft);
  const [attachmentError, setAttachmentError] = useState("");
  const [attachmentRecoveryError, setAttachmentRecoveryError] = useState("");
  const [recoveringAttachments, setRecoveringAttachments] = useState(false);
  const checkingNativeDraft = useRef(false);
  // Only a known cancelled-queue recovery or capacity limit needs the larger
  // attachment area. A failed draft-list GET does not prove any files exist.
  const [attachmentRecoveryNeeded, setAttachmentRecoveryNeeded] = useState(false);
  const [history, setHistory] = useState<History | null>(() => historyCache.get(thread.id)?.history ?? null),
    [transcript, setTranscript] = useState<SavedTranscript | null>(() => historyCache.get(thread.id)?.transcript ?? null),
    [retryingHistory, setRetryingHistory] = useState(false),
    [loading, setLoading] = useState(true),
    [transcriptLoading, setTranscriptLoading] = useState(true),
    [sending, setSending] = useState(false),
    [restoring, setRestoring] = useState(false),
    [opening, setOpening] = useState(false),
    [contextInteraction, setContextInteraction] = useState(false),
    [stopInteraction, setStopInteraction] = useState(false),
    [connection, setConnection] = useState<ThreadConnection>(() => historyCache.get(thread.id)?.history?.connection ?? { status: "idle" }),
    [connectionError, setConnectionError] = useState(""),
    [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine !== false),
    [error, setError] = useState(""),
    [historyError, setHistoryError] = useState(""),
    [activityObserved, setActivityObserved] = useState(false),
    [notice, setNotice] = useState(""),
    [repeatReview, setRepeatReview] = useState<{ id: string; text: string } | null>(null),
    [awayFromLatest, setAwayFromLatest] = useState(() => historyCache.get(thread.id)?.nearBottom === false),
    [hasNewContent, setHasNewContent] = useState(false);
  const [feedbackTracker] = useState(createSubmissionFeedbackTracker);
  const [cachedPreview, setCachedPreview] = useState<SavedTranscript | null>(null);
  const receivedHistory = useRef(!!history), receivedTranscript = useRef(!!transcript);
  const networkObserved = useRef({ history: false, transcript: false });
  const liveSample = useRef<{ scope: string; nativeAt: number; receivedAt: number } | null>(null);
  const previewReadingTouched = useRef(false);
  const activityEpoch = useRef(0);
  const runScope = `${currentMachineId() ?? "local"}:${readingScope ?? "unscoped"}:${thread.id}`;
  const pinnedJournal = useMemo(() => createPinnedReceiptJournal(runScope, trustedReceiptScope), [runScope, trustedReceiptScope]);
  const pinnedFingerprints = useSyncExternalStore(pinnedJournal.subscribe, pinnedJournal.getFingerprints, pinnedJournal.getFingerprints);
  useEffect(() => { void pinnedJournal.pruneExpired(); }, [pinnedJournal]);
  const runScopeRef = useRef(runScope); runScopeRef.current = runScope;
  const [runObservation, setRunObservation] = useState<RuntimeObservation | null>(null);
  const [runAuthority, setRunAuthority] = useState<{ key: string; current: boolean } | null>(null);
  const activityLayoutFrame = useRef<number | null>(null);
  useEffect(() => {
    activityEpoch.current++;
    setActivityObserved(false); setRunObservation(null); setRunAuthority(null);
    return () => { if (activityLayoutFrame.current !== null) cancelAnimationFrame(activityLayoutFrame.current); };
  }, [runScope]);
  useEffect(() => {
    const machine = currentMachineId(); let active = true;
    if (!machine || !readingScope || !readingCache) return;
    void readingCache.loadTranscript(machine, readingScope, thread.id).then(snapshot => {
      if (!active || !snapshot || snapshot.scope !== readingScope || networkObserved.current.history || networkObserved.current.transcript) return;
      if (!canAdoptReadingPreview(snapshot.value, history, transcript, readingScope)) return;
      if (previewReadingTouched.current || !nearBottom.current || cachePreviewReadingProtected(messages.current, conversationRoot.current)) return;
      setCachedPreview(snapshot.value);
    });
    return () => { active = false; };
  }, [readingCache, readingScope, thread.id]);
  const [recentAccepted, setRecentAccepted] = useState(new Map<string, number>());
  const showAcceptedFeedback = useCallback((feedback: AcceptedFeedback) => {
    setRecentAccepted(previous => new Map(previous).set(feedback.requestId, feedback.expiresAt));
    setNotice(previous => /^(已加入|消息已交给|已在(?:原任务|会话)历史|发送结果尚未确认|连接中断，发送结果尚未确认|Pocket 已收到)/.test(previous) ? "" : previous);
  }, []);
  const confirmAccepted = useCallback((receipt: Receipt, source: AcceptedFeedback["source"] = "composer") => {
    const feedback = feedbackTracker.accept(receipt, source);
    if (feedback) showAcceptedFeedback(feedback);
  }, [feedbackTracker, showAcceptedFeedback]);
  useEffect(() => {
    if (!recentAccepted.size) return;
    const timer = setTimeout(() => setRecentAccepted(current => new Map([...current].filter(([, expiresAt]) => expiresAt > Date.now()))),
      Math.max(0, Math.min(...recentAccepted.values()) - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [recentAccepted]);
  const [readTarget, setReadTarget] = useState<HTMLDivElement | null>(null);
  const messages = useRef<HTMLDivElement>(null),
    conversationRoot = useRef<HTMLElement>(null),
    readSentinel = setReadTarget,
    latestPocketContent = useRef<PocketContent | null>(null),
    readViewGeneration = useRef(0),
    nearBottom = useRef(historyCache.get(thread.id)?.nearBottom ?? true),
    restoreScroll = useRef<number | null>(historyCache.get(thread.id)?.scrollTop ?? null),
    previousLatest = useRef<{ id: string; text: string } | null>(null),
    feed = useRef<ReturnType<typeof startConversationFeed> | null>(null),
    textFeed = useRef<ReturnType<typeof startTranscriptFeed> | null>(null);
  useLayoutEffect(() => messages.current ? bindMessageRegionFocus(messages.current) : undefined, [thread.id]);
  useLayoutEffect(() => {
    const root = messages.current;
    if (!root) return;
    const read = () => { previewReadingTouched.current = true; };
    const key = (event: KeyboardEvent) => { if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) read(); };
    root.addEventListener("wheel", read, { passive: true }); root.addEventListener("touchmove", read, { passive: true }); root.addEventListener("keydown", key);
    return () => { root.removeEventListener("wheel", read); root.removeEventListener("touchmove", read); root.removeEventListener("keydown", key); };
  }, [thread.id]);
  const readModel = useConversationReadModel({ threadId: thread.id, readingScope,
    history, transcript, submitted, cachedPreview,
    previewAllowed: !(networkObserved.current.history || networkObserved.current.transcript) });
  const { liveDisplay, showingDiskPreview, shownMessages, hasEarlierMessages, ambiguousMessageIds,
    questionsByMessage, unplacedQuestions } = readModel;
  const earlierWindow = useEarlierConversation({ threadId: thread.id, root: messages, conversationRoot, online, hasEarlierMessages,
    isComposing: () => keyboardDismiss.current.composing,
    onAutomaticStart: () => { nearBottom.current = false; setAwayFromLatest(true); } });
  const earlier = earlierWindow.state;
  const liveReadingAnchor = useMemo(() => createLiveReadingAnchor({ root: () => messages.current,
    enabled: () => !nearBottom.current && !earlierWindow.isActive() && !isMessageReadingProtected(messages.current) }), [earlierWindow.isActive]);
  liveReadingAnchor.updateReading();
  useEffect(() => {
    const machine = currentMachineId();
    if (!machine || !readingScope || !readingCache) return;
    const observedHistory = networkObserved.current.history ? history : null;
    const observedTranscript = networkObserved.current.transcript ? transcript : null;
    if (!observedHistory && !observedTranscript) return;
    const observedDisplay = displayConversation(observedHistory, observedTranscript);
    if (!observedDisplay.messages.length && !(networkObserved.current.history && networkObserved.current.transcript)) return;
    readingCache.rememberTranscript(machine, readingScope, thread.id, {
      source: "rollout", messages: observedDisplay.messages, hasMore: observedDisplay.hasMore,
      turnFailures: displayedTurnFailures(observedHistory, observedTranscript),
      checkedAt: Math.max(observedHistory?.checkedAt ?? 0, observedTranscript?.checkedAt ?? 0),
      pocketContent: displayedPocketContent(observedTranscript, observedDisplay.messages),
    });
  }, [readingCache, readingScope, thread.id, liveDisplay, history, transcript]);
  useUsageConversation(thread.id, conversationRoot, shownMessages, submitted, !!draft.text || attachments.length > 0);
  const toolbarTiming = history?.turnTiming && history.runtime !== "active" && history.turnTiming.status !== "inProgress" && history.turnTiming.turnId &&
    shownMessages.some(message => message.role === "assistant" && message.turnId === history.turnTiming!.turnId &&
      ["final", "final_answer"].includes(message.phase || "") && message.turnDurationMs != null) ? null : history?.turnTiming;
  const shownOutbox = useMemo(() => submittedOutbox(submitted, liveDisplay.messages, history?.outbox ?? []), [submitted, liveDisplay.messages, history?.outbox]);
  const visibleSubmissions = useMemo(() => visibleSubmittedQueries(submitted, liveDisplay.messages, shownOutbox), [submitted, liveDisplay.messages, shownOutbox]);
  const deferredQueries = useDeferredQueryEcho(liveDisplay.messages, submitted,
    { disabled: showingDiskPreview || !online || !!historyError,
      baselineReady: networkObserved.current.history && networkObserved.current.transcript,
      refresh: () => feed.current?.refresh() });
  const timeline = useMemo(() => queryTimeline(readModel.timelineMessages,
    submitted, visibleSubmissions, shownOutbox, deferredQueries),
    [readModel.timelineMessages, submitted, visibleSubmissions, shownOutbox, deferredQueries]);
  const [queryTargets, setQueryTargets] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map());
  const queryRefs = useRef(new Map<string, (node: HTMLDivElement | null) => void>());
  const queryRef = (requestId: string) => {
    let ref = queryRefs.current.get(requestId);
    if (!ref) {
      ref = node => setQueryTargets(previous => {
        if (previous.get(requestId) === node || !node && !previous.has(requestId)) return previous;
        const next = new Map(previous);
        if (node) next.set(requestId, node); else next.delete(requestId);
        return next;
      });
      queryRefs.current.set(requestId, ref);
    }
    return ref;
  };
  useLayoutEffect(() => { submissions.observeQueue(thread.id, history?.outbox ?? []); }, [submissions, thread.id, history?.outbox]);
  useEffect(() => { if (!showingDiskPreview) submissions.observeMessages(thread.id, liveDisplay.messages); }, [submissions, thread.id, liveDisplay.messages, submitted, showingDiskPreview]);
  const [questionStore] = useState(questionPresentationStore);
  const pocketContent = earlier.active ? null : readModel.pocketContent;
  const protectedProgressIds = useMemo(() => new Set([...questionsByMessage.keys(), ...(pocketContent?.messageId ? [pocketContent.messageId] : [])]), [questionsByMessage, pocketContent?.messageId]);
  const progress = useProgressMessages({ messages: shownMessages, protectedIds: protectedProgressIds,
    root: messages, nearBottom, away: awayFromLatest, cache: historyCache, threadId: thread.id,
    onPosition: atBottom => { setAwayFromLatest(!atBottom); if (atBottom) setHasNewContent(false); } });
  const failurePlacement = useMemo(() => turnFailurePlacement(progress.entries, readModel.turnFailures,
    readModel.failureTailTurnId), [progress.entries, readModel.turnFailures, readModel.failureTailTurnId]);
  const hasReadableFailure = failurePlacement.after.size > 0 || failurePlacement.tail.length > 0;
  const [expandedQueries, setExpandedQueries] = useState(() => new Set(historyCache.get(thread.id)?.expandedQueries ?? []));
  const toggleQuery = (message: Message, open: boolean, anchor: HTMLElement) => {
    const key = message.clientMessageId || message.id;
    progress.changeLayout(anchor, () => setExpandedQueries(current => {
      const visible = new Set(shownMessages.filter(item => item.role === "user").map(item => item.clientMessageId || item.id));
      for (const query of timeline.tail) visible.add(query.requestId);
      const next = new Set([...current].filter(id => visible.has(id)));
      if (open) next.add(key); else next.delete(key);
      return next;
    }));
  };
  const renderQuery = (query: TimelineQuery) => <ConversationMessage key={`query:${query.requestId}`}
    threadId={thread.id} message={query.message} changeLayout={progress.changeLayout}
    queryDisclosure={{ expanded: expandedQueries.has(query.requestId),
      toggle: (open, anchor) => toggleQuery(query.message, open, anchor) }}
    recentlySent={(recentAccepted.get(query.requestId) ?? 0) > Date.now()}
    queryDelivery={{ requestId: query.requestId, state: query.state, hasControls: query.hasControls,
      controls: <div className="query-controls" ref={queryRef(query.requestId)} /> }} />;
  useLayoutEffect(() => {
    const saved = historyCache.get(thread.id);
    if (saved) saved.expandedQueries = [...expandedQueries];
  }, [historyCache, thread.id, expandedQueries]);
  useLayoutEffect(() => { latestPocketContent.current = pocketContent; }, [pocketContent]);
  useLayoutEffect(() => {
    if (transcript?.pocketContent) pocketReadState.observeCatalog([{ id: thread.id, pocketContent: transcript.pocketContent,
      hasUnreadTurn: thread.hasUnreadTurn, needsInput: thread.needsInput }]);
  }, [thread.id, transcript?.pocketContent]);
  const observedConnection = connectionFromHistory(connection, history);
  const connecting = opening || observedConnection.status === "connecting";
  // Receipt polling has quiet gaps; keep speculative work paused throughout
  // the current interaction, not only while an individual HTTP request exists.
  useEffect(() => sending || restoring || connecting || retryingHistory ? holdPrefetch?.() : undefined,
    [sending, restoring, connecting, retryingHistory, holdPrefetch]);
  useReloadGuard(() => sending || connecting || restoring ? "操作尚未完成，请稍后更新。"
    : draft.text || draft.requestId || attachments.length ? "还有未发送或待核对的消息，请处理后再更新。" : submissions.reloadBlocker());
  const updateDraft = useCallback(
    (next: QueryDraft, preserveAttachments = true) => {
      const files = preserveAttachments ? uploads.get(thread.id) : next.attachments;
      const value = { ...next, attachments: files?.length ? files : undefined };
      if (value.text || value.requestId || hasDraftAttachments(value)) drafts.set(thread.id, value);
      else drafts.delete(thread.id);
      uploads.notify(thread.id);
    },
    [drafts, thread.id, uploads],
  );
  const addFiles = (files: File[]) => {
    try { uploads.add(thread.id, files); setAttachmentError(""); void inputConnection.current?.request(); }
    catch (failure) { setAttachmentError((failure as Error).message); }
  };
  const recoverAttachments = useCallback(async (active: () => boolean = () => true) => {
    const generation = readViewGeneration.current;
    const current = () => active() && generation === readViewGeneration.current;
    if (current()) setRecoveringAttachments(true);
    try {
      await uploads.recover(thread.id);
      if (current()) { setAttachmentRecoveryError(""); setAttachmentRecoveryNeeded(false); }
    } catch (failure) {
      if (current()) {
        setAttachmentRecoveryError(readableRequestError(failure, "附件暂未同步，请重试。"));
        if ((failure as Error & { code?: string }).code === "attachment_recovery_limit") setAttachmentRecoveryNeeded(true);
      }
    } finally { if (current()) setRecoveringAttachments(false); }
  }, [uploads, thread.id]);
  const load = useCallback(async () => { await Promise.all([feed.current?.refresh(), textFeed.current?.refresh()]); }, []);
  const returnToLatest = useCallback(() => {
    earlierWindow.leave();
    nearBottom.current = true;
    setAwayFromLatest(false);
    setHasNewContent(false);
    const element = messages.current;
    if (element) {
      element.focus({ preventScroll: true });
      element.scrollTop = element.scrollHeight;
    }
  }, [earlierWindow.leave]);
  const receiptRead = useRef<AbortController | null>(null);
  const checkingSubmissions = useRef(new Map<string, AbortController>());
  const submissionReadPolicy = useRef(createSubmissionReadPolicy());
  const connectionOpen = useRef<AbortController | null>(null);
  const passiveConnection = useRef(false);
  const inputPreferred = useRef(false);
  const stopDwell = useRef<(() => void) | null>(null);
  const preferInputConnection = () => { inputPreferred.current = true; stopDwell.current?.(); stopDwell.current = null; };
  const restorePending = useRef(false);
  const inputConnection = useRef<ReturnType<typeof createComposerConnectionIntent> | null>(null);
  useEffect(() => () => receiptRead.current?.abort(), [thread.id]);
  useEffect(() => () => {
    checkingSubmissions.current.forEach(controller => controller.abort()); checkingSubmissions.current.clear();
    submissionReadPolicy.current.reset();
  }, [thread.id]);
  useEffect(() => () => connectionOpen.current?.abort(), [thread.id]);
  useEffect(() => () => { readViewGeneration.current++; }, [thread.id]);
  useEffect(() => {
    const content = latestPocketContent.current;
    const root = messages.current, target = readTarget;
    if (!content || !root || !target) return;
    return observeVisiblePocketRead({
      root, target, content,
      getContent: () => progress.canObserve() ? latestPocketContent.current : null,
      onVisible: observed => pocketReadState.markSeen(thread.id, observed),
    });
  }, [thread.id, pocketContent?.scope, pocketContent?.revision, pocketContent?.version, pocketContent?.messageId, readTarget, progress.canObserve]);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);
  useEffect(() => {
    // A background/BFCache snapshot is reading context, not a current claim
    // that the remote owner is still working when this page becomes visible.
    const invalidate = () => { activityEpoch.current++; setActivityObserved(false); };
    document.addEventListener("visibilitychange", invalidate);
    window.addEventListener("pageshow", invalidate);
    return () => {
      document.removeEventListener("visibilitychange", invalidate);
      window.removeEventListener("pageshow", invalidate);
    };
  }, []);
  const targetAvailable = !thread.archived && !thread.missing && !managementBlocked;
  const eligibleQueueTarget = targetAvailable && !thread.sourceExcluded && !thread.separator;
  const codexQueue = useCodexQueue(thread.id, runScope, eligibleQueueTarget || history?.codexQueueSupported === true, online, trustedReceiptScope);
  const refreshedReceipts = useMemo(() => new Set<string>(), [runScope]);
  useEffect(() => {
    const received = codexQueue.items.filter(row => row.status === "accepted" && codexQueue.settledAt.has(row.requestId) &&
      !refreshedReceipts.has(row.requestId));
    if (!received.length) return;
    for (const row of received) refreshedReceipts.add(row.requestId);
    // Foreground subscriptions already refresh on resume. Only wake reads for a new acknowledgement.
    if (!online || document.visibilityState !== "visible") return;
    if (showingDiskPreview || received.some(row => !visibleQueueEcho(row, shownMessages))) void load();
    refreshTaskStatuses?.();
  }, [codexQueue.items, codexQueue.settledAt, refreshedReceipts, shownMessages, showingDiskPreview, online, load, refreshTaskStatuses]);

  useEffect(() => {
    if (!online || !codexQueue.needsReview.size && !codexQueue.items.some(row => ["pending", "unknown", "native_queued"].includes(row.status))) return;
    const controller = new AbortController();
    const observe = () => {
      if (document.visibilityState !== "visible") return;
      const sources = [networkObserved.current.history && history, networkObserved.current.transcript && transcript];
      for (const source of sources) if (source) {
        codexQueue.checkEcho(source);
        if (codexQueue.needsReview.size) void codexQueue.observeEcho(source, controller.signal);
      }
    };
    observe(); document.addEventListener("visibilitychange", observe);
    return () => { controller.abort(); document.removeEventListener("visibilitychange", observe); };
  }, [history, transcript, online, codexQueue.items, codexQueue.needsReview, codexQueue.observeEcho, codexQueue.checkEcho]);
  const feedbackNotice = repeatReview && codexQueue.needsReview.has(repeatReview.id) && draft.text.trim() === repeatReview.text
    ? "要再次发送相同内容，请先完成原消息的核对。" : notice;
  const withdrawalFor: WithdrawalFor = id => {
    const row = codexQueue.items.find(item => item.requestId === id);
    const receipt = codexQueue.withdrawals.get(id);
    const revision = codexQueue.withdrawable.get(id);
    const canWithdraw = eligibleQueueTarget && codexQueue.canWithdrawOwnQueued && row?.status === "native_queued" &&
      revision != null && revision === row.withdrawRevision && (!receipt || !unresolvedWithdrawal(receipt) && receipt.status !== "withdrawn" &&
      receipt.code !== "already_consumed" && row.withdrawal?.operationId === receipt.operationId);
    if (!receipt && !canWithdraw) return;
    return { receipt, canWithdraw, disabled:!online || !receipt && !targetAvailable || codexQueue.withdrawing.has(id),
      activate:() => canWithdraw ? codexQueue.withdraw(id,revision!) : codexQueue.checkWithdrawal(id) };
  };
  const observeWithdrawal = codexQueue.observeWithdrawal;
  useEffect(() => {
    for (const item of submitted) if (item.withdrawal) observeWithdrawal(item.withdrawal);
  }, [submitted, observeWithdrawal]);
  // A reservation can reach the native queue after this inspector's initial list.
  const observedReservations = useRef(new Set<string>());
  useEffect(() => {
    const candidates = [...codexQueue.items.filter(row => row.status === "native_queued" && !row.withdrawal).map(row => row.requestId),
      ...submitted.filter(row => row.nativeStatus === "native_queued").map(row => row.requestId),
      ...shownOutbox.filter(row => row.nativeStatus === "native_queued").map(row => row.id)];
    const fresh = candidates.filter(id => !observedReservations.current.has(id) && !codexQueue.withdrawable.has(id));
    if (!fresh.length || !online || !codexQueue.canWithdrawOwnQueued || codexQueue.discovery !== "ready") return;
    fresh.forEach(id => observedReservations.current.add(id));
    codexQueue.refresh();
  }, [submitted, shownOutbox, codexQueue, online]);
  useEffect(() => {
    // A draft-list read can finish on either side of the native receipt read.
    // Mark its confirmed files claimed even when this inspector did not send them.
    const released = new Set(submitted.filter(item => item.nativeStatus === "rejected").map(item => item.requestId));
    const confirmed = codexQueue.items.flatMap(row => !released.has(row.requestId) &&
      (row.status === "native_queued" || row.status === "accepted") ? row.attachmentIds ?? [] : []);
    uploads.consumeDraftFiles(thread.id, confirmed);
  }, [codexQueue.items, thread.id, uploads, submitted]);
  const newMessage = eligibleQueueTarget && !draft.requestId && (!!draft.text.trim() || !!attachments.length);
  const selectedIds = attachments.map(item => item.id);
  const filesReady = readyAttachments(attachments);
  const canDeliverText = eligibleQueueTarget && codexQueue.available;
  const canOpenOnMac = online && eligibleQueueTarget && codexQueue.canSendAndOpen;
  useEffect(() => { onMacOpenCapability?.(canOpenOnMac); }, [onMacOpenCapability, canOpenOnMac]);
  useEffect(() => {
    if (!targetAvailable) return;
    let active = true;
    const recover = () => { void recoverAttachments(() => active); };
    recover(); window.addEventListener("online", recover);
    return () => { active = false; window.removeEventListener("online", recover); };
  }, [recoverAttachments, targetAvailable]);
  const canQueue = !isClaude && targetAvailable && history?.canQueue !== false;
  const connectionFailureCode = observedConnection.status === "failed" ? observedConnection.code : undefined;
  const compatibilityCode = isConnectionCompatibilityFailure(history?.readOnlyReason) ? history?.readOnlyReason
    : isConnectionCompatibilityFailure(connectionFailureCode) ? connectionFailureCode : undefined;
  const canAttemptSend = targetAvailable && !compatibilityCode && !!(history?.canAttemptSend ?? history?.canSend);
  const staleConnection = observedConnection.status === "connected" && history?.source !== "desktop" && (history?.checkedAt ?? 0) > observedConnection.checkedAt;
  const showConnectionState = targetAvailable &&
    (history?.source !== "desktop" || connecting || observedConnection.status === "failed" || !!connectionError);
  const desktopHint = desktopComposerHint(history);
  const hasRestoreAction = thread.archived && !!onRestore && !draft.requestId;
  const connectionFailed = !!connectionError || staleConnection || observedConnection.status === "failed";
  const freshDesktop = () => online && activityObserved && !showingDiskPreview && !connecting && !connectionFailed &&
    !compatibilityCode && !historyError && history?.source === "desktop" && history.canSend &&
    liveSample.current?.scope === runScope && performance.now() - liveSample.current.receivedAt <= runtimeObservationFreshMs;
  const visibleTurn = autoDirect && !attachments.length && networkObserved.current.history && !showingDiskPreview && !compatibilityCode &&
    history?.source === "desktop" && history.canCheckActiveTurn &&
    history.canSend && history.resumeState === "resumed" && history.runtime === "active" && history.latestTurnStatus === "inProgress" &&
    !history.queuePaused && !history.outbox?.length && !history.pendingRequests?.length && !history.compaction?.active &&
    isTurnId(history.latestTurnId) ? history.latestTurnId : null;
  const visibleTurnMismatch = !!visibleTurn && !!history?.activeTurnId && history.activeTurnId !== visibleTurn;
  const useDeliveryQueue = newMessage && !visibleTurn && !freshDesktop();
  const nativePrimary = useDeliveryQueue && canDeliverText && (!attachments.length || codexQueue.canSendAttachments);
  const canRecheckOriginalTurn = autoDirect && !attachments.length && canDeliverText && !codexQueue.outstanding && networkObserved.current.history &&
    history?.source === "rollout" && history.canCheckActiveTurn && history.canAttemptSend !== false && !compatibilityCode &&
    !history.queuePaused && !history.outbox?.length && !history.pendingRequests?.length;
  const claudeWaitingForUploads = isClaude && attachments.length > 0 && !filesReady;
  const waitingForUploads = (nativePrimary && !filesReady && !codexQueue.canReserveNativeAttachments) || claudeWaitingForUploads;
  const imageBytesExceeded = nativePrimary && attachments.reduce((bytes, file) => bytes +
    (file.attachment?.kind === "image" ? file.attachment.size : 0), 0) > codexQueue.maxNativeImageBytes;
  const discoveringDelivery = !isClaude && useDeliveryQueue && !nativePrimary && codexQueue.discovery === "checking";
  const pocketOnly = !isClaude && useDeliveryQueue && !nativePrimary && !discoveringDelivery;
  const draftText = draft.text.trim();
  const knownReceipt = newMessage && ((!selectedIds.length && !!pendingPin(submitted, runScope, draftText)) ||
    codexQueue.items.some(row => (!!row.text || !!row.attachmentIds?.length) && row.text === draftText && sameQueueFiles(row.attachmentIds, selectedIds) &&
      (codexQueue.busy.has(row.requestId) || codexQueue.needsReview.has(row.requestId) || row.status === "pending" || row.status === "unknown")));
  const receiptMatch = useDraftReceiptMatch(runScope, newMessage ? draftText : "", newMessage ? selectedIds : [],
    pinnedFingerprints, codexQueue.unresolvedFingerprints, knownReceipt);
  const uncertainSameText = receiptMatch === "match";
  const working = conversationIsWorking(history, { observed: activityObserved,
    online, available: targetAvailable && !compatibilityCode && !showingDiskPreview && !earlier.active,
    connectionPending: connecting || connectionFailed, readFailed: !!historyError,
    recordedTiming: transcript?.turnTiming });
  const claudeBusyHint = isClaude && history?.source === "desktop" && !history.canSend &&
    (history.runtime === "active" || working) && !desktopHint
    ? "本轮仍在运行，完成后可继续发送。"
    : undefined;
  const connectionHint = managementHint || (thread.archived ? hasRestoreAction ? undefined : "已归档，取消归档后可继续对话。"
    : !targetAvailable ? "会话暂不可用" : history?.source === "desktop" ? (desktopHint || claudeBusyHint) : undefined);
  const observedRun = runObservation?.scope === runScope ? runObservation : null;
  const activityTurn = observedRun?.turnId ?? (working ? history?.activeTurnId : null);
  const activityKey = `${runScope}:${activityTurn ?? ""}`;
  const activityKeyRef = useRef(activityKey); activityKeyRef.current = activityKey;
  const recordedRunEnded = !!observedRun && transcript?.turnTiming?.turnId === observedRun.turnId &&
    ["completed", "failed", "interrupted"].includes(transcript.turnTiming.status);
  const activityAvailable = targetAvailable && !compatibilityCode && !showingDiskPreview && !earlier.active && !recordedRunEnded;
  const activityInput = { scope: runScope, history, observation: observedRun, working, available: activityAvailable,
    allowUnconfirmed: !online || !!historyError || !activityObserved || connecting || connectionFailed || history?.source !== "desktop" };
  const activityFeedbackAt = (now: number) => conversationRuntimeFeedback({ ...activityInput, now, includeRecent: true });
  const activityAuthorityAt = (now: number) => conversationRuntimeIsCurrent({ ...activityInput, now });
  const receiveRunAuthority = useCallback((current: boolean) => {
    if (activityKeyRef.current !== activityKey) return;
    setRunAuthority(previous => previous?.key === activityKey && previous.current === current ? previous : { key: activityKey, current });
  }, [activityKey]);
  const showNativeActivity = !!activityTurn && activityAvailable && !(online && recordedActivity && history?.source === "rollout");
  const runUnconfirmed = showNativeActivity && !!observedRun && runAuthority?.key === activityKey && !runAuthority.current;
  const prepareActivityLayout = useCallback(() => {
    const element = messages.current;
    if (!element || earlierWindow.isActive()) return;
    const key = activityKeyRef.current, scrollTop = element.scrollTop;
    const atLatest = nearBottom.current;
    liveReadingAnchor.prepare();
    if (activityLayoutFrame.current !== null) cancelAnimationFrame(activityLayoutFrame.current);
    activityLayoutFrame.current = requestAnimationFrame(() => {
      activityLayoutFrame.current = null;
      if (messages.current !== element || activityKeyRef.current !== key || earlierWindow.isActive()) return;
      liveReadingAnchor.updateReading();
      const focused = element.ownerDocument.activeElement;
      const editing = focused instanceof Element && !!focused.closest("textarea,input,[contenteditable=true]");
      if (atLatest && nearBottom.current && Math.abs(element.scrollTop - scrollTop) <= 2 && !editing && !progress.readingProtected())
        element.scrollTop = element.scrollHeight;
      else liveReadingAnchor.restore();
    });
  }, [earlierWindow.isActive, liveReadingAnchor, progress.readingProtected]);
  const connectionLabel = !online ? "离线" : canDeliverText && !freshDesktop() ? "可发送到 Codex" : connecting ? "连接中…"
    : compatibilityCode ? connectionFailureHint(compatibilityCode)
    : connectionFailed ? connectionFailureHint(connectionFailureCode)
    : observedConnection.status === "connected" ? "同步中…" : "未连接";
  const runtimeLabel = !targetAvailable ? "" : showConnectionState ? connectionLabel : !online ? "离线" : loading
    ? shownMessages.length ? "正在同步状态…" : "正在读取历史…"
    : historyError ? "" : history?.pendingRequests?.length ? "等待确认"
    : history?.latestTurnStatus === "interrupted" && history?.runtime === "idle" ? "已中断"
    : history?.compaction?.active ? "" : runUnconfirmed ? "状态待核对" : statuses[history?.runtime || ""] || "";
  // Queue storage only needs the Mac API; a stale desktop read is not a reason
  // to reject the user's next instruction. Dispatch still checks fresh state.
  const enqueue = !visibleTurn && shouldEnqueueNewMessage(autoDirect, history, !!compatibilityCode || !!historyError || useDeliveryQueue);
  const sendAndConnect = !compatibilityCode && enqueue && history?.runtime !== "active" && !history?.outbox?.length && history?.source !== "desktop";
  const composer = useReadingComposer({ hasContent: shownMessages.length > 0 || hasReadableFailure, hasDraft: draft.text.length > 0,
    hasAttachments: attachments.length > 0 || !!attachmentError || attachmentRecoveryNeeded,
    pending: sending || !!draft.requestId || contextInteraction || stopInteraction ||
      compactionKeepsComposerExpanded(history?.compactionRequest?.status) ||
      ["pending", "accepted", "unknown"].includes(history?.stopRequest?.status ?? ""),
    // Archived history still has an actionable unarchive button with no draft.
    feedback: !!(thread.archived || error || compatibilityCode) });
  const keyboardDismiss = useRef(composer);
  keyboardDismiss.current = composer;
  useEffect(() => {
    const root = messages.current;
    if (!root) return;
    return bindMessageScrollDismiss(root, {
      canDismiss: () => keyboardDismiss.current.canDismissKeyboard(),
      dismiss: () => {
        if (!earlierWindow.isActive()) { nearBottom.current = false; setAwayFromLatest(true); }
        keyboardDismiss.current.dismissKeyboard();
      },
      settled: () => {
        if (earlierWindow.isActive()) return;
        const atBottom = root.scrollHeight - root.scrollTop - root.clientHeight <= 1;
        nearBottom.current = atBottom; setAwayFromLatest(!atBottom);
        if (atBottom) setHasNewContent(false);
        const saved = historyCache.get(thread.id);
        if (saved) { saved.scrollTop = root.scrollTop; saved.nearBottom = atBottom; }
      },
    });
  }, [thread.id, historyCache]);
  useEffect(earlierWindow.bindScroll, [earlierWindow.bindScroll]);
  const checkSubmissionReceipt = useCallback(async (requestId: string, options: { automatic?: boolean } = {}) => {
    const entry = submissions.getThread(thread.id).find(item => item.requestId === requestId);
    const previous = checkingSubmissions.current.get(requestId);
    if (previous) {
      if (options.automatic || !entry?.nativeDelivery) return;
      previous.abort();
    }
    if (entry?.nativeStatus && options.automatic) {
      if (document.visibilityState !== "visible" || !submissionReadPolicy.current.claimNative(thread.id, requestId, entry.nativeStatus)) return;
    } else if (entry?.status === "unknown" && !submissionReadPolicy.current.claimUnknown(thread.id, requestId, !options.automatic)) return;
    const controller = new AbortController();
    checkingSubmissions.current.set(requestId, controller);
    try {
      const receipt = await readOriginalSubmissionReceipt(thread.id, requestId, submissions, api<SubmittedQueryReceipt>,
        { automatic: options.automatic, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(!options.automatic && entry?.nativeDelivery ? 20000 : 10000)]) });
      if (!controller.signal.aborted && receipt?.status === "accepted") {
        confirmAccepted({ requestId, status: "accepted" }); onActivity?.();
      }
      return controller.signal.aborted ? null : receipt;
    } finally { if (checkingSubmissions.current.get(requestId) === controller) checkingSubmissions.current.delete(requestId); }
  }, [thread.id, submissions, confirmAccepted, onActivity]);
  const checkSubmitted = async (item: SubmittedQuery) => {
    if (!["accepted", "not_queued"].includes(item.status)) {
      if (item.nativeStatus) {
        const receipt = await withManualNativeCheck(item.requestId, () => checkSubmissionReceipt(item.requestId), codexQueue.reportManualCheck);
        if (!receipt || receipt.status === "not_found") return;
      } else await checkSubmissionReceipt(item.requestId);
    }
    await load();
  };
  const restoreSubmitted = async (item: SubmittedQuery) => {
    if (!["rejected", "not_found"].includes(item.status)) return;
    const generation = readViewGeneration.current;
    const fromSubmission = await uploadSubmissions.restore(thread.id, item.requestId, item.text, () => generation === readViewGeneration.current);
    if (!fromSubmission) await uploads.restoreDraft(thread.id, item, () => generation === readViewGeneration.current);
    submissions.dismiss(thread.id, item.requestId); setAttachmentError("");
  };
  const connectingId = observedConnection.status === "connecting" ? observedConnection.requestId : null;
  useEffect(() => {
    if (!connectingId || managementBlocked) return;
    const subscription = startConnectionFeed({
      request: signal => api<ThreadConnection>(`/api/tasks/${thread.id}/connection`, "GET", undefined, { signal }),
      onData(data) {
        const wasPassive = passiveConnection.current;
        if (data.status !== "connecting") passiveConnection.current = false;
        setConnectionError("");
        setConnection(previous => data.status === "idle" && previous.status === "connecting" && previous.requestId === connectingId
          ? { ...previous, status: wasPassive ? "skipped" : "failed", checkedAt: Date.now(), code: "connection_unknown" }
          : newerConnection(previous, data));
        if (data.status !== "connecting") void load();
      },
      onError() { if (!passiveConnection.current) setConnectionError("连接状态待确认"); },
    });
    return () => subscription.stop();
  }, [thread.id, connectingId, load, managementBlocked]);
  useEffect(() => {
    let observer = nativeListObserver.current, startedAt = performance.now();
    const subscription = startTranscriptFeed({
      request: signal => {
        observer = nativeListObserver.current;
        startedAt = performance.now();
        return readTranscript ? readTranscript(thread.id, signal)
          : api<SavedTranscript>(`/api/tasks/${thread.id}/transcript`, "GET", undefined, { signal });
      },
      onData(data) {
        observer?.(thread.id, data, startedAt);
        liveReadingAnchor.prepare();
        networkObserved.current.transcript = true;
        receivedTranscript.current = true;
        if (data.messages.length || receivedHistory.current) setCachedPreview(null);
        rememberTranscript(historyCache, thread.id, data);
        setTranscript(data);
        setTranscriptLoading(false);
      },
      onError(failure) {
        recordUsageFailure("transcript", failure, thread.id);
        setTranscriptLoading(false);
        // Keep readable content and let the native feed report connection state.
      },
    });
    textFeed.current = subscription;
    return () => { subscription.stop(); if (textFeed.current === subscription) textFeed.current = null; };
  }, [thread.id, historyCache, readTranscript, liveReadingAnchor]);
  useEffect(() => {
    if (managementBlocked) { setLoading(false); return; }
    let readingActivityEpoch = activityEpoch.current;
    let readingRunScope = runScopeRef.current;
    let readingListObserver = nativeListObserver.current;
    let readingListStartedAt = performance.now();
    const subscription = startConversationFeed({
      request: (signal) => {
        // The feed owns one request at a time. A read already in flight when
        // pageshow queued its successor may still supply reading context, but
        // cannot renew the running animation for the restored page.
        readingActivityEpoch = activityEpoch.current;
        readingRunScope = runScopeRef.current;
        readingListObserver = nativeListObserver.current;
        readingListStartedAt = performance.now();
        return api<History>(`/api/tasks/${thread.id}/history`, "GET", undefined, { signal });
      },
      onData(data) {
        liveReadingAnchor.prepare();
        networkObserved.current.history = true;
        setActivityObserved(readingActivityEpoch === activityEpoch.current);
        if (readingActivityEpoch === activityEpoch.current && readingRunScope === runScopeRef.current && data.source === "desktop") {
          const receivedScope = readingRunScope, receivedEpoch = readingActivityEpoch, receivedAt = performance.now();
          if (data.canSend && (liveSample.current?.scope !== receivedScope || liveSample.current.nativeAt !== data.checkedAt))
            liveSample.current = { scope: receivedScope, nativeAt: data.checkedAt, receivedAt };
          setRunObservation(previous => receivedScope === runScopeRef.current && receivedEpoch === activityEpoch.current
            ? observeConversationRuntime(data, { scope: receivedScope, receivedAt, previous }) : previous);
        }
        if (readingActivityEpoch === activityEpoch.current) readingListObserver?.(thread.id, data, readingListStartedAt);
        receivedHistory.current = true;
        if (data.messages.length || receivedTranscript.current) setCachedPreview(null);
        const originals = new Map(submissions.getThread(thread.id).map(item => [item.requestId, item]));
        feedbackTracker.observeHistory(data, id => !!originals.get(id)?.expectedTurnId).forEach(showAcceptedFeedback);
        const cancelledRequests = new Set(submissions.getThread(thread.id).filter(item => item.status === "cancelled").map(item => item.requestId));
        uploads.claim(thread.id, [...(data.outbox ?? []).filter(item => !cancelledRequests.has(item.id)).flatMap(item => item.attachments?.map(file => file.id) ?? []), ...data.messages.flatMap(message => message.attachments?.map(file => file.id) ?? [])]);
        const queueChecks = new Set(submissions.observeQueue(thread.id, data.outbox ?? []));
        if (data.source === "desktop") for (const message of data.messages) {
          if (message.role === "user" && message.clientMessageId) {
            const original = originals.get(message.clientMessageId);
            if (original?.uploadProgress || original?.expectedTurnId) queueChecks.add(message.clientMessageId);
            else submissions.receipt(thread.id, { requestId: message.clientMessageId, status: "accepted" });
          }
        }
        const queuedIds = new Set((data.outbox ?? []).map(item => item.id));
        const entries = submissions.getThread(thread.id);
        submissionReadPolicy.current.observe(thread.id, entries);
        for (const entry of entries) {
          if (!entry.echoed && !entry.dismissed && (entry.status === "unknown" || queueChecks.has(entry.requestId) || (!queuedIds.has(entry.requestId) && ["pending", "queued"].includes(entry.status))))
            void checkSubmissionReceipt(entry.requestId, { automatic: true }).catch(() => {});
        }
        rememberHistory(historyCache, thread.id, data);
        setHistory(data);
        setConnection(previous => connectionFromHistory(newerConnection(previous, data.connection), data));
        if (data.source === "desktop" && data.resumeState === "resumed") setConnectionError("");
        setHistoryError("");
        setLoading(false);
        const saved = drafts.get(thread.id);
        if (
          saved?.requestId && data.source === "desktop" && !entries.some(entry => entry.requestId === saved.requestId && entry.expectedTurnId) &&
          data.messages.some((m) => m.role === "user" && m.clientMessageId === saved.requestId && !m.truncated && m.text.trim() === saved.text.trim()
            && sameAttachments(attachmentRefs(saved.attachments ?? []), m.attachments))
        ) {
          updateDraft({ text: "" }, false);
          if (data.source === "desktop" && data.messages.some(message => message.role === "user" && message.clientMessageId === saved.requestId)) {
            confirmAccepted({ requestId: saved.requestId, status: "accepted" });
            setNotice("");
          } else setNotice("已在会话历史中确认这条消息。");
        }
      },
      onError(error) {
        setActivityObserved(false);
        recordUsageFailure("history", error, thread.id);
        setHistoryError(readableRequestError(error, "暂时无法读取，请重试。"));
        setLoading(false);
      },
    });
    feed.current = subscription;
    return () => {
      subscription.stop();
      if (feed.current === subscription) feed.current = null;
    };
  }, [thread.id, drafts, historyCache, updateDraft, managementBlocked, feedbackTracker, showAcceptedFeedback, confirmAccepted, submissions, checkSubmissionReceipt, uploads, liveReadingAnchor]);
  useLayoutEffect(() => {
    const element = messages.current;
    if (!element || earlier.active) return;
    liveReadingAnchor.restore();
    const latest = shownMessages.at(-1), previous = previousLatest.current;
    if (nearBottom.current && !progress.readingProtected()) {
      element.scrollTop = element.scrollHeight;
      setAwayFromLatest(false);
      setHasNewContent(false);
    } else {
      if (restoreScroll.current !== null) element.scrollTop = restoreScroll.current;
      if (latest && previous && (latest.id !== previous.id || latest.text !== previous.text)) setHasNewContent(true);
    }
    previousLatest.current = latest ? { id: latest.id, text: latest.text } : null;
    restoreScroll.current = null;
  }, [shownMessages, visibleSubmissions, shownOutbox, queryTargets, progress.entries, progress.readingProtected, earlier.active, working, liveReadingAnchor]);
  useLayoutEffect(() => {
    const element = messages.current;
    if (!element) return;
    // Composer growth and the software keyboard resize the reading area even
    // when no message changes. Follow only while the reader is already at bottom.
    const observer = new ResizeObserver(() => {
      if (!earlierWindow.isActive() && nearBottom.current && !progress.readingProtected()) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [progress.readingProtected]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (draft.text || uploads.get(thread.id).length || submissions.reloadBlocker()) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft.text, submissions, uploads, thread.id]);
  useEffect(() => {
    if (!/^(消息已交给|已加入(?: Mac )?待发|已在(?:原任务|会话)历史|当前执行已中断|这一轮已经结束|草稿已接近字数上限)/.test(notice)) return;
    const timer = setTimeout(() => setNotice(""), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  const receive = (receipt: Receipt) => {
    submissions.receipt(thread.id, receipt);
    if (receipt.status === "accepted" || receipt.status === "queued") {
      if (receipt.status === "accepted") { onActivity?.(); confirmAccepted(receipt); }
      else feedbackTracker.trackQueued(receipt.requestId);
      // The immutable message card owns queued/accepted feedback.
      setNotice("");
      // submit() already follows this message. A late receipt must preserve
      // any reading position the user chose while waiting for confirmation.
    } else if (
      receipt.status === "rejected" ||
      receipt.status === "not_found"
    ) {
      setError(
        receipt.status === "not_found"
          ? "未收到这次提交，可以重新发送。"
          : receipt.expectedTurnId && receipt.code === "thread_changed" ? "会话状态已变化，本次操作已停止，请确认后再操作。"
          : receipt.code === "desktop_preflight_timeout" ? "连接超时，这次没有发送，可以重试。"
          : "会话暂时无法接收消息，请稍后重试。",
      );
    } // Pending/unknown feedback belongs to the original submission card.
  };
  useEffect(() => {
    if (composer.composing || drafts.get(thread.id) !== draft || !acknowledgedNativeDraft(draft, runScope, codexQueue.items)) return;
    updateDraft({ text: "" }, false);
    uploads.consumeDraftFiles(thread.id, (draft.attachments ?? []).map(file => file.id));
  }, [composer.composing, draft, drafts, thread.id, runScope, codexQueue.items, updateDraft, uploads]);
  const performSubmit = async (saveInPocket: boolean) => {
    if (!online || sending || composer.composing || checkingNativeDraft.current || codexQueue.preparing || (!draft.requestId && ((!draft.text.trim() && !attachments.length) || attachments.length > MAX_ATTACHMENTS ||
      attachments.some(item => item.status === "removing" || item.deletePending)))) return;
    if (!draft.requestId && !targetAvailable) return;
    const original = captureDraft(drafts, thread.id), generation = readViewGeneration.current;
    const submittingMachine = currentMachineId();
    const owns = () => original.current() && generation === readViewGeneration.current && runScopeRef.current === runScope &&
      currentMachineId() === submittingMachine;
    const consumeNativeDraft = () => {
      if (owns()) updateDraft({text:""}, false);
      else if (original.clear()) uploads.notify(thread.id);
      uploads.consumeDraftFiles(thread.id, selectedIds);
    };
    const checkPinned = async (record: PinnedReceiptRecord) => {
      setSending(true);
      const {requestId, expectedTurnId, submittedTextSha256} = record;
      submissions.seed({ threadId: thread.id, requestId, expectedTurnId, submittedTextSha256, pinnedScope: runScope, text: draft.text, status: "unknown" });
      try {
        const receipt = await api<Receipt>(`/api/tasks/${thread.id}/messages/${requestId}`, "GET", undefined, { timeoutMs: 10000 });
        if (isMissingOriginalReceipt(receipt, requestId)) {
          if (owns()) setNotice("暂未查到新的回执，可以稍后再核对。");
          return;
        }
        verifyPinnedReceipt(record, receipt);
        submissions.receipt(thread.id, receipt);
        if (receipt.status === "accepted" || receipt.status === "rejected") {
          if (owns() && receipt.status === "accepted") { updateDraft({ text: "" }, false); confirmAccepted(receipt); }
          if (owns() && receipt.status === "rejected") setNotice("未能发送");
          await pinnedJournal.settle(record);
        } else if (owns()) setNotice("暂未查到新的回执，可以稍后再核对。");
      } finally { if (generation === readViewGeneration.current) setSending(false); }
    };
    const plainText = !draft.requestId && !!draft.text.trim() && !attachments.length;
    if (plainText) {
      checkingNativeDraft.current = true;
      try {
        let previous = await pinnedJournal.match(draft.text);
        if (!previous) {
          const local = pendingPin(submissions.getThread(thread.id), runScope, draftText);
          if (local?.expectedTurnId && local.submittedTextSha256) previous = { route: "messages", requestId: local.requestId,
            expectedTurnId: local.expectedTurnId, submittedTextSha256: local.submittedTextSha256,
            fingerprint: await queueFingerprint(runScope, draft.text.trim(), []) };
        }
        if (!owns() || uploads.get(thread.id).length) return;
        if (previous) { await checkPinned(previous); return; }
      } catch (failure) {
        if (owns()) setError(readableRequestError(failure, "暂未查到新的回执，可以稍后再核对。"));
        return;
      } finally { checkingNativeDraft.current = false; }
    }
    // Keep the turn the user saw, including while the transport or the receipt
    // journal is busy. Only the original executor can admit this follow-up.
    const displayed = plainText && !saveInPocket ? visibleTurn : null;
    let expectedTurnId = displayed;
    let visibleTurnChanged = !!displayed && visibleTurnMismatch;
    // Older capable Macs supplied the latest live turn without a separate active
    // ID. Confirm that turn, and recheck a live sample that expired before Send.
    const recheckDisplayed = !!displayed && !visibleTurnChanged && (!history?.activeTurnId || !freshDesktop());
    if (!uncertainSameText && (recheckDisplayed || newMessage && !saveInPocket && canRecheckOriginalTurn && !codexQueue.hasOutstanding())) {
      checkingNativeDraft.current = true;
      setSending(true);
      try {
        const target = await api<{ threadId: string; activeTurnId: string | null }>(
          `/api/tasks/${thread.id}/send`, "GET", undefined, { timeoutMs: 1500 });
        if (!target || target.threadId !== thread.id || (target.activeTurnId !== null && !isTurnId(target.activeTurnId))) {
          if (owns()) setError("暂时无法读取，请重试。");
          return;
        }
        if (displayed) visibleTurnChanged = target.activeTurnId !== displayed;
        else expectedTurnId = target.activeTurnId;
      } catch (error) {
        // A slow or unreachable owner made no submission. A response from
        // the wrong Mac or an expired login must never initiate a write.
        if (displayed || !isNetworkError(error) && ((error as { status?: number }).status ?? 0) < 500) {
          if (owns()) setError(readableRequestError(error, "暂时无法读取，请重试。"));
          return;
        }
      } finally {
        checkingNativeDraft.current = false;
        if (generation === readViewGeneration.current) setSending(false);
      }
      if (!owns() || currentMachineId() !== submittingMachine || !readAutoDirectPreference() ||
          uploads.get(thread.id).length || navigator.onLine === false) return;
    }
    const reservations = !draft.requestId && selectedIds.length ? reservationFingerprints(runScope) : null;
    if (!draft.requestId && (reservations?.size || codexQueue.hasOutstanding())) {
      checkingNativeDraft.current = true;
      try {
        if (reservations?.size) {
          const hash = await queueFingerprint(runScope, draft.text.trim(), selectedIds);
          const prior = [...reservations].find(([, value]) => sameQueueDraft(value, hash));
          if (!owns()) return;
          if (prior) {
            const [id, expected] = prior;
            try {
              const receipt = await api<Receipt>(`/api/tasks/${thread.id}/messages/${id}?depth=deep`, "GET");
              const receivedFiles = receipt.attachmentUploads?.map(file => file.id) ?? [];
              const received = await queueFingerprint(runScope, draft.text.trim(), receivedFiles);
              if (!owns()) return;
              if (receipt.requestId !== id || receipt.nativeDelivery !== "queue-and-open" ||
                  receipt.status === "accepted" && (receipt.nativeStatus !== "accepted" || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(receipt.turnId ?? "")) ||
                  received !== expected) throw Error();
              if (["accepted", "cancelled", "rejected"].includes(receipt.status)) {
                forgetUploadReservation(runScope, id);
                if (receipt.status === "accepted") consumeNativeDraft();
              }
              setNotice(receipt.status === "accepted" ? "原会话已接收" : receipt.status === "rejected" ? "未能发送" :
                receipt.status === "cancelled" ? "已取消发送" : "已找到原附件提交，等待更新。");
            } catch { if (generation === readViewGeneration.current && runScopeRef.current === runScope) setNotice("暂未查到新的回执，可以稍后再核对。"); }
            return;
          }
        }
        const existing = await codexQueue.matchUnknown(draft.text.trim(), selectedIds);
        if (!owns()) return;
        if (existing) {
          if (existing.status === "accepted" || existing.status === "native_queued") {
            setRepeatReview({ id: existing.requestId, text: draft.text.trim() }); return;
          }
          if (selectedIds.length) codexQueue.claimVerifiedDraft(existing.requestId, consumeNativeDraft);
          await codexQueue.check(existing); return;
        }
      } finally { checkingNativeDraft.current = false; }
    }
    // Another view may already have settled the receipt shown on this button.
    // A tap on "check" may read the original, but must never become a fresh send.
    if (uncertainSameText) return;
    if (visibleTurnChanged) {
      if (owns()) { setError("会话状态已变化，本次操作已停止，请确认后再操作。"); void load(); }
      return;
    }
    const native = !expectedTurnId && newMessage && !freshDesktop() && !saveInPocket;
    const submitQueued = enqueue && !expectedTurnId;
    if (native && (!canDeliverText || (attachments.length > 0 && (!codexQueue.canSendAttachments || imageBytesExceeded ||
      !filesReady && !codexQueue.canReserveNativeAttachments)))) return;
    if (native && filesReady) {
      earlierWindow.leave(); nearBottom.current = true;
      await codexQueue.add(draft.text, attachmentRefs(attachments), owns, id => {
        bindNativeDraft(draft, runScope, id);
        return consumeNativeDraft;
      });
      return;
    }
    const requestId = draft.requestId || crypto.randomUUID();
    let pinned: PinnedReceiptRecord | null = null;
    if (expectedTurnId) {
      checkingNativeDraft.current = true;
      try {
        const claim = await pinnedJournal.reserve(draft.text, requestId, expectedTurnId);
        if (claim.kind === "unavailable") {
          if (owns()) setError("无法保存原消息编号，请稍后重试。");
          return;
        }
        if (!owns() || uploads.get(thread.id).length || !readAutoDirectPreference() || navigator.onLine === false) {
          if (claim.kind === "reserved") await pinnedJournal.settle(claim.record);
          return;
        }
        if (claim.kind === "existing") { await checkPinned(claim.record); return; }
        pinned = claim.record;
      } catch (failure) {
        if (owns()) setError(readableRequestError(failure, "无法保存原消息编号，请稍后重试。"));
        return;
      } finally { checkingNativeDraft.current = false; }
    }
    earlierWindow.leave();
    const release = holdReload();
    setSending(true);
    setError("");
    setNotice("");
    const controller = new AbortController();
    const submittedText = draft.text;
    if (!draft.requestId && attachments.length && !readyAttachments(attachments)) {
      const ownsView = () => !controller.signal.aborted && receiptRead.current === controller;
      receiptRead.current = controller; nearBottom.current = true;
      feedbackTracker.trackQueued(requestId, { uploadProgress: { total: attachments.length,
        uploaded: attachmentRefs(attachments).length, status: "uploading" } });
      usage.submit(thread.id, requestId, { action: "send", mode: enqueue ? "queue" : "direct", attachment_count: attachments.length });
      const submitted = uploadSubmissions.submit({ threadId: thread.id, requestId, text: submittedText, files: attachments, autoDirect, enqueue,
        ...(native ? {nativeDelivery:"queue-and-open" as const, nativeScope:runScope} : {}) });
      if (uploadSubmissions.hasSubmission(thread.id, requestId)) { updateDraft({ text: "" }, false); setAttachmentError(""); }
      try {
        const receipt = await submitted;
        usage.receipt(thread.id, requestId, receipt.status);
        if (ownsView()) { if (receipt.status === "accepted") receive(receipt); void load(); }
      } catch (failure) {
        if (ownsView() && (failure as Error & { status?: number }).status && (failure as Error & { status: number }).status < 500)
          setError((failure as Error).message);
      } finally {
        release();
        if (receiptRead.current === controller) { receiptRead.current = null; if (!controller.signal.aborted) setSending(false); }
      }
      return;
    }
    const submittedAttachments = attachmentRefs(attachments);
    usage.submit(thread.id, requestId, { action: draft.requestId ? "check" : "send", mode: submitQueued ? "queue" : "direct", attachment_count: submittedAttachments.length });
    receiptRead.current = controller;
    nearBottom.current = true;
    // Capture before clearing the composer. Every later receipt updates this
    // request's immutable snapshot, never whatever the user is typing next.
    submissions.seed({ threadId: thread.id, requestId, text: submittedText,
      ...(pinned ? { expectedTurnId: pinned.expectedTurnId, submittedTextSha256: pinned.submittedTextSha256, pinnedScope: runScope } : {}),
      attachments: submittedAttachments, status: draft.requestId ? "unknown" : sendAndConnect && !expectedTurnId ? "connecting" : "submitting" });
    uploads.claim(thread.id, submittedAttachments.map(item => item.id));
    updateDraft({ text: "" }, false); setAttachmentError("");
    const ownsView = () => !controller.signal.aborted && receiptRead.current === controller;
    try {
      let receipt: Receipt;
      if (draft.requestId) {
        receipt = await requestSubmissionReceipt(requestId, signal => api<Receipt>(
          `/api/tasks/${thread.id}/messages/${requestId}`, "GET", undefined, { signal },
        ), { kind: "read", viewSignal: controller.signal });
      } else {
        receipt = await withSubmittedQueryPost(submissions, thread.id, requestId, () => requestSubmissionReceipt(
          requestId, signal => api<Receipt>(`/api/tasks/${thread.id}/messages`, "POST", {
            text: submittedText,
            requestId,
            autoDirect,
            ...(submittedAttachments.length ? { attachments: submittedAttachments.map(item => item.id) } : {}),
            ...(submitQueued ? { enqueue: true } : {}),
            ...(expectedTurnId ? { expectedTurnId } : {}),
          }, { signal }), { kind: "post", viewSignal: controller.signal },
        ));
      }
      if (pinned) verifyPinnedReceipt(pinned, receipt);
      usage.receipt(thread.id, requestId, receipt.status);
      submissions.receipt(thread.id, receipt);
      if (!ownsView()) return;
      // The submission card already shows this request is being confirmed.
      const confirmed = await waitForSubmission(receipt, signal => api<Receipt>(`/api/tasks/${thread.id}/messages/${requestId}`, "GET", undefined, { signal }), controller.signal);
      if (pinned) verifyPinnedReceipt(pinned, confirmed);
      usage.receipt(thread.id, requestId, confirmed.status);
      submissions.receipt(thread.id, confirmed);
      if (!ownsView()) return;
      receive(confirmed);
      if (pinned && (confirmed.status === "accepted" || confirmed.status === "rejected")) await pinnedJournal.settle(pinned);
      void load();
    } catch (e) {
      const status = (e as Error & { status?: number }).status;
      recordUsageFailure("submit", e, thread.id);
      usage.receipt(thread.id, requestId, status && status < 500 ? "rejected" : "unknown");
      submissions.receipt(thread.id, { requestId, status: status && status < 500 ? "rejected" : "unknown" });
      if (!ownsView()) return;
      if (status && status < 500) {
        setError((e as Error).message);
      } // Unknown stays on its original card; never add a second notice.
    } finally {
      release();
      usage.waitEnded(thread.id, requestId, ownsView());
      if (receiptRead.current === controller) {
        receiptRead.current = null;
        if (!controller.signal.aborted) setSending(false);
      }
    }
  };
  const submit = async (e: React.SyntheticEvent, saveInPocket = false) => {
    e.preventDefault();
    if (draft.requestId || !draft.text.trim() || attachments.length) return performSubmit(saveInPocket);
    const original = captureDraft(drafts, thread.id), generation = readViewGeneration.current, machine = currentMachineId();
    const current = () => original.current() && generation === readViewGeneration.current &&
      machine === currentMachineId() && runScopeRef.current === runScope && !uploads.get(thread.id).length;
    try {
      const acquired = await pinnedJournal.withSendLock(draft.text, async () => { if (current()) await performSubmit(saveInPocket); });
      if (!acquired && current()) setNotice("这条消息正在处理中，请稍后核对。");
    } catch (failure) {
      if (current()) setError(readableRequestError(failure, "无法保存原消息编号，请稍后重试。"));
    }
  };
  const connect = async (intent?: "reading") => {
    const promote = intent !== "reading" && passiveConnection.current;
    if ((connecting || connectionOpen.current) && !promote || !online || !targetAvailable || compatibilityCode) return;
    if (intent !== "reading") preferInputConnection();
    if (promote) connectionOpen.current?.abort();
    passiveConnection.current = intent === "reading";
    const controller = new AbortController();
    connectionOpen.current = controller;
    setOpening(true);
    if (intent !== "reading") { setError(""); setConnectionError(""); }
    const ownsView = () => !controller.signal.aborted && connectionOpen.current === controller;
    try {
      const result = await onConnect({ quiet: true, ...(intent ? { intent } : {}) });
      if (!ownsView()) return;
      if (result.status === "skipped") { passiveConnection.current = false; return; }
      setConnectionError("");
      if (result.connection) setConnection(previous => newerConnection(previous, result.connection));
      else setConnectionError("连接状态待确认");
      void load();
    } catch (error) {
      if (ownsView()) passiveConnection.current = false;
      if (ownsView() && intent !== "reading") setConnectionError("连接失败");
    } finally {
      if (ownsView()) { connectionOpen.current = null; setOpening(false); }
    }
  };
  const restore = async () => {
    if (!onRestore || !thread.archived || thread.missing || managementBlocked || restorePending.current || sending || !online || draft.requestId) return;
    restorePending.current = true;
    const generation = readViewGeneration.current;
    const release = holdReload();
    setRestoring(true); setError("");
    try { await onRestore(); }
    catch (failure) { if (generation === readViewGeneration.current) setError((failure as Error).message || "取消归档未完成，请重试。"); }
    finally { restorePending.current = false; release(); if (generation === readViewGeneration.current) setRestoring(false); }
  };
  const deferImplicitOpen = !draft.requestId && ((!attachments.length || codexQueue.canSendAttachments) && canDeliverText ||
    eligibleQueueTarget && codexQueue.discovery === "checking");
  const preconnectBlocked = !!thread.sourceExcluded || thread.separator || !!draft.requestId || sending || restoring || !!compatibilityCode || history?.canAttemptSend === false || !!history?.pendingRequests?.length ||
    !!history?.compaction?.active || !!history?.queuePaused ||
    ["pending", "accepted", "unknown"].includes(history?.compactionRequest?.status ?? "") ||
    ["pending", "accepted", "unknown"].includes(history?.stopRequest?.status ?? "") ||
    shownOutbox.some(item => ["pending", "unknown"].includes(item.status)) ||
    visibleSubmissions.some(item => ["pending", "submitting", "connecting", "unknown"].includes(item.status));
  const hasComposerContent = !!draft.text.trim() || attachments.length > 0;
  const canEditDraft = eligibleQueueTarget && !draft.requestId && !sending && !codexQueue.preparing && !composer.composing;
  const recallCandidate = useMemo(() => findLastRecallableUserQuery(shownMessages), [shownMessages]);
  const hasUnresolvedSubmission = !!draft.requestId ||
    pinnedFingerprints.length > 0 ||
    codexQueue.unresolvedFingerprints.length > 0 ||
    codexQueue.preparing ||
    [...codexQueue.withdrawals.values()].some(unresolvedWithdrawal) ||
    shownOutbox.some(item => ["pending", "unknown"].includes(item.status)) ||
    visibleSubmissions.some(item => ["pending", "submitting", "connecting", "unknown", "uploading", "upload_failed", "not_found"].includes(item.status)) ||
    codexQueue.needsReview.size > 0 ||
    codexQueue.items.some(row => row.status === "pending" || row.status === "unknown");
  const canRecall = canRecallPreviousQuery({
    targetAvailable: eligibleQueueTarget,
    draftText: draft.text,
    hasAttachments: attachments.length > 0,
    hasDraftRequestId: !!draft.requestId,
    hasUnresolvedSubmission,
    sending,
    composing: composer.composing,
    hasCandidate: !!recallCandidate,
  });
  const pendingCaretRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const pos = pendingCaretRef.current;
    if (pos === null) return;
    pendingCaretRef.current = null;
    const target = composer.ref.current?.querySelector("textarea");
    if (!target) return;
    target.focus({ preventScroll: true });
    const clamped = Math.min(pos, target.value.length);
    target.setSelectionRange(clamped, clamped);
    target.scrollTop = target.scrollHeight;
  }, [draft.text, composer.ref]);
  const focusComposerEnd = useCallback((nextLength: number) => {
    pendingCaretRef.current = nextLength;
    composer.expand();
    const input = composer.ref.current?.querySelector("textarea");
    if (input) input.focus({ preventScroll: true });
  }, [composer]);
  const quoteIntoDraft = useCallback((text: string, options?: { fromSelection?: boolean }) => {
    if (!canEditDraft) return;
    const current = drafts.get(thread.id)?.text ?? "";
    const result = appendQuoteToDraft(current, text, {
      maxQuoteLength: options?.fromSelection ? MAX_QUOTE_SELECTION_LENGTH : MAX_QUOTE_MESSAGE_LENGTH,
    });
    if (!result.ok) {
      if (result.reason === "draft_full") setNotice("草稿已接近字数上限，未能插入引用。");
      return;
    }
    updateDraft({ text: result.text });
    focusComposerEnd(result.text.length);
    void inputConnection.current?.request();
  }, [canEditDraft, drafts, thread.id, updateDraft, focusComposerEnd]);
  const recallPreviousQuery = useCallback(() => {
    if (!canRecall || !recallCandidate) return;
    updateDraft({ text: recallCandidate.text });
    focusComposerEnd(recallCandidate.text.length);
    void inputConnection.current?.request();
  }, [canRecall, recallCandidate, updateDraft, focusComposerEnd]);
  const restoreOnlyAction = hasRestoreAction;
  const retryConnection = showConnectionState && connectionFailed && !compatibilityCode && !hasComposerContent && !draft.requestId && !preconnectBlocked;
  const connectionOnlyAction = !canDeliverText && !hasComposerContent && !draft.requestId && (retryConnection || connecting);
  const connectionContext = useRef<{ connect: () => Promise<void>; available: () => boolean }>({ connect, available: () => false });
  connectionContext.current = { connect, available: () => online && targetAvailable && !deferImplicitOpen && !preconnectBlocked && (!connecting || passiveConnection.current) &&
    (history?.source !== "desktop" || !!historyError) && (observedConnection.status !== "connected" || staleConnection) &&
    document.visibilityState !== "hidden" && !!composer.ref.current?.isConnected &&
    !composer.ref.current.closest('[inert], [aria-hidden="true"]') && !document.querySelector("[data-reading-overlay]") };
  useEffect(() => {
    const form = composer.ref.current;
    if (!form) return;
    const controller = createComposerConnectionIntent({ available: () => connectionContext.current.available(), connect: () => connectionContext.current.connect() });
    inputConnection.current = controller;
    const unbind = bindComposerConnectionIntent(form, () => { preferInputConnection(); void controller.request(); });
    return () => { unbind(); controller.dispose(); if (inputConnection.current === controller) inputConnection.current = null; };
  }, [thread.id]);
  const dwellContext = useRef<{ available: () => boolean; connect: () => Promise<void> }>({ available: () => false, connect: () => Promise.resolve() });
  dwellContext.current = {
    available: () => !inputPreferred.current && !connecting && !connectionOpen.current && connectionContext.current.available() && !shownOutbox.length &&
      !submitted.some(item => ["pending", "submitting", "connecting", "queued", "editing", "unknown"].includes(item.status)),
    connect: () => connect("reading"),
  };
  useEffect(() => {
    const document = composer.ref.current?.ownerDocument;
    if (!document || inputPreferred.current) return;
    const dispose = bindConversationDwellConnection(document, {
      available: () => dwellContext.current.available(), connect: () => dwellContext.current.connect(),
      visible: () => !!composer.ref.current?.isConnected && !composer.ref.current.closest('[inert], [aria-hidden="true"]'),
    });
    stopDwell.current = dispose;
    return () => { dispose(); if (stopDwell.current === dispose) stopDwell.current = null; };
  }, [thread.id]);
  const recoveryVisible = online && !compatibilityCode && !thread.archived && !managementBlocked
    && !!(historyError || !canDeliverText && (connectionError || connectionFailed));
  const recoveryMessage = readableRequestError(historyError || connectionError || connectionLabel);
  const emptyReadState = hasReadableFailure ? null : emptyConversationState({ online, loading, transcriptLoading, historyFailed: !!historyError,
    messageCount: shownMessages.length, submissionCount: visibleSubmissions.length, outboxCount: shownOutbox.length });
  const emptyReadRecovery = recoveryVisible && !!historyError && !loading && !transcriptLoading
    && !shownMessages.length && !visibleSubmissions.length && !shownOutbox.length && !hasReadableFailure;
  const inlineRecovery = recoveryVisible && !emptyReadRecovery && (!canDeliverText || !shownMessages.length) && (!connectionOnlyAction || composer.compact);
  const inlineAttachmentRecovery = online && targetAvailable && !inlineRecovery && !emptyReadRecovery &&
    !!attachmentRecoveryError && !attachmentRecoveryNeeded;
  const recoverConnection = async () => {
    if (retryingHistory || !online) return;
    const generation = readViewGeneration.current;
    setRetryingHistory(true);
    try {
      codexQueue.refresh();
      await Promise.all([load(), attachmentRecoveryError ? recoverAttachments() : undefined]);
    } finally {
      if (generation === readViewGeneration.current) setRetryingHistory(false);
    }
  };
  const inlineConnectionLabel = !online ? "离线" : canDeliverText && !freshDesktop() ? "可发送到 Codex" : connecting ? "连接中" : compatibilityCode ? "暂不可连接"
    : connectionFailed ? "连接失败" : observedConnection.status === "connected" ? "同步中" : "未连接";
  const messageOccurrences = new Map<string, number>();
  const messageKey = (message: Message) => {
    const occurrence = messageOccurrences.get(message.id) ?? 0;
    messageOccurrences.set(message.id, occurrence + 1);
    return renderMessageKey(message, occurrence);
  };
  const primaryAction = (() => {
    if (restoreOnlyAction) return restoring ? { label: t("取消归档中…"), icon: LoaderCircle } : { label: t("取消归档"), icon: ArchiveRestore };
    if (connectionOnlyAction) return connecting ? { label: t("连接中…"), icon: LoaderCircle } : { label: t("重试连接"), icon: RefreshCw };
    if (sending || codexQueue.preparing) return { label: t("提交中…"), icon: Send };
    if (claudeWaitingForUploads) return { label: t("上传中…"), icon: LoaderCircle };
    if (draft.requestId || uncertainSameText) return { label: t("核对发送状态"), icon: RefreshCw };
    if (managementBlocked) return { label: t("暂不可发送"), icon: Send };
    if (receiptMatch === "checking") return { label: t("核对后发送"), icon: RefreshCw };
    if (discoveringDelivery) return { label: t("正在检查发送方式…"), icon: Send };
    if (pocketOnly && !isClaude) return { label: t("留在 Pocket 待发"), icon: ListPlus };
    if (newMessage && visibleTurnMismatch) return { label: t("核对本轮"), icon: RefreshCw };
    if (newMessage && visibleTurn) return { label: t("引导本轮"), icon: CornerLeftUp };
    if (nativePrimary && canRecheckOriginalTurn) return { label: t("核对后发送"), icon: Send };
    if (!hasComposerContent && (canDeliverText || sendAndConnect)) return { label: t("发送"), icon: Send };
    if ((nativePrimary || enqueue) && !isClaude) return { label: t("排队"), icon: ListPlus };
    return { label: t("发送"), icon: Send };
  })();
  return (
    <section ref={conversationRoot} className="conversation" aria-label={t("会话历史与发送")}>
      <div className="conversation-feed">
      <div
        className="conversation-messages"
        role="region"
        aria-label={t("会话正文")}
        tabIndex={0}
        data-message-focus-origin="programmatic"
        ref={messages}
        onScroll={() => {
          if (earlierWindow.isActive()) return;
          const el = messages.current;
          if (el) {
            nearBottom.current =
              !earlierWindow.isAutomaticLoad() && el.scrollHeight - el.scrollTop - el.clientHeight < 100;
            setAwayFromLatest(!nearBottom.current);
            if (nearBottom.current) setHasNewContent(false);
            const cached = historyCache.get(thread.id);
            if (cached) {
              cached.scrollTop = el.scrollTop;
              cached.nearBottom = nearBottom.current;
            }
          }
        }}
      >
        {(hasEarlierMessages || earlier.active || earlier.loading || earlier.error || earlier.ready) && <div className="earlier-history-boundary">
          {earlier.active && <span>{t("正在查看较早消息")}</span>}
          {earlier.error && <p role="status">{t(earlier.error)}</p>}
          {earlier.ready && <p role="status">{earlier.ready === "newer" ? t("较新消息已载入，可在下方查看。") : t("消息已载入，当前阅读位置保持不变。")}</p>}
          {earlier.expired ? <button type="button" disabled={!online || earlier.loading} onClick={() => { void earlierWindow.restart(); }}>{earlier.loading ? t("正在重新核对…") : t("重新核对")}</button>
            : !earlier.active || earlier.hasOlder || earlier.ready && earlier.ready !== "newer" ? <button type="button" disabled={!online || earlier.loading}
              onClick={() => earlier.ready && earlier.ready !== "newer" ? earlierWindow.applyReady() : earlierWindow.older()}>{earlier.loading ? t("正在加载消息…") : earlier.ready && earlier.ready !== "newer" ? t("查看已加载的消息") : earlier.error ? t("重试加载更早消息") : t("加载更早消息")}</button>
            : <span>{t("已到最早消息")}</span>}
        </div>}
        <div className="conversation-live" hidden={earlier.active}>
        {emptyReadState === "loading" && <div className="conversation-read-loading" role="status">
          <AppIcon icon={LoaderCircle} kind="auxiliary" className="composer-connection-spinner" aria-hidden="true" />
          <span>{t("正在读取消息…")}</span>
        </div>}
        {emptyReadState === "empty" && (
          <div className="history-empty conversation-empty">
            <h3>{targetAvailable ? t("从一句话开始") : t("暂时没有可显示的消息")}</h3>
            {targetAvailable && <p>{t("写下你想讨论或完成的事。")}</p>}
          </div>
        )}
        {emptyReadRecovery && <div className="history-empty conversation-empty conversation-read-recovery" role="status">
          <h3>{t("暂时无法读取会话")}</h3>
          {recoveryMessage && <p>{t(recoveryMessage)}</p>}
          <Button type="button" variant="soft" color="gray" disabled={retryingHistory}
            onClick={() => void recoverConnection()}>
            <AppIcon icon={RefreshCw} kind="auxiliary" aria-hidden="true" />
            {retryingHistory ? t("正在读取…") : t("重新读取")}
          </Button>
        </div>}
        {[...progress.entries.flatMap((entry, index) => {
          const failureCards = (failurePlacement.after.get(index) ?? []).map(failure => <TurnFailureMessage key={`failure:${failure.turnId}`} failure={failure} changeLayout={progress.changeLayout} />);
          if (entry.type === "progress") return [<ProgressDisclosure key={entry.id} id={entry.id} count={entry.messages.length}
            open={progress.expanded.has(entry.id)} onOpenChange={open => progress.toggle(entry.id, open)}>
            {entry.messages.map(message => <ConversationMessage key={messageKey(message)} threadId={thread.id} message={message}
              readMarker={message.id === pocketContent?.messageId ? readSentinel : undefined} />)}
          </ProgressDisclosure>, ...failureCards];
          const message = entry.message;
          const key = messageKey(message);
          // Conflicting source rows have distinct render keys, but ID-indexed
          // receipt/question placement cannot choose between them. Keep both
          // readable records rather than hiding or replacing the wrong row.
          const ambiguous = ambiguousMessageIds.has(message.id);
          if (!ambiguous && timeline.hiddenMessages.has(message.id)) return failureCards;
          const query = ambiguous ? undefined : timeline.byMessage.get(message.id);
          if (query) return [renderQuery(query), ...failureCards];
          const messageQuestions = ambiguous ? undefined : questionsByMessage.get(message.id);
          return [messageQuestions?.length ? <QuestionPrompts key={key} threadId={thread.id} questions={messageQuestions} sourceText={message.text} sourceImages={message.images} sourceFiles={message.files} sourceTruncated={message.truncated}
            readMarker={message.id === pocketContent?.messageId ? { sourceMessageId: message.id, markerRef: readSentinel } : undefined}
            disabled={loading || !!historyError || !targetAvailable || !history?.canSend} drafts={drafts} refresh={load} presentationStore={questionStore} />
            : <ConversationMessage key={key} threadId={thread.id} message={message}
              readMarker={message.id === pocketContent?.messageId ? readSentinel : undefined}
              changeLayout={progress.changeLayout}
              onQuote={canEditDraft ? quoteIntoDraft : undefined}
              queryDisclosure={message.role === "user" ? { expanded: expandedQueries.has(message.clientMessageId || message.id),
                toggle: (open, anchor) => toggleQuery(message, open, anchor) } : undefined}
              recentlySent={!!message.clientMessageId && (recentAccepted.get(message.clientMessageId) ?? 0) > Date.now()} />, ...failureCards];
        }), ...timeline.tail.map(renderQuery)]}
        {failurePlacement.tail.map(failure => <TurnFailureMessage key={`failure:${failure.turnId}`} failure={failure} changeLayout={progress.changeLayout} />)}
        {!!unplacedQuestions.length && <QuestionPrompts threadId={thread.id} questions={unplacedQuestions}
          disabled={loading || !!historyError || !targetAvailable || !history?.canSend} drafts={drafts} refresh={load} presentationStore={questionStore} />}
        <SubmittedQueryCards withdrawalFor={withdrawalFor} manualChecks={codexQueue.manualChecks} items={visibleSubmissions} inlineTargets={earlier.active ? emptyQueryTargets : queryTargets} connecting={connecting || history?.source !== "desktop"} paused={!!history?.queuePaused}
          disabled={!online || managementBlocked} suppressNetworkErrors={!!historyError || connectionFailed || !online} check={checkSubmitted} dismiss={requestId => uploadSubmissions.dismiss(thread.id, requestId)} restore={restoreSubmitted} uploadActions={uploadActions} />
        <CodexQueueReceipts {...codexQueue} withdrawalFor={withdrawalFor} items={[...codexQueue.items, ...[...codexQueue.withdrawals.values()].filter(op => unresolvedWithdrawal(op) && !codexQueue.items.some(row => row.requestId === op.originalRequestId))
          .map(op => ({requestId:op.originalRequestId,status:"unknown" as const,text:""}))].filter(row =>
          !visibleSubmissions.some(item => item.requestId === row.requestId && item.nativeDelivery) &&
          !shownOutbox.some(item => item.id === row.requestId && item.nativeDelivery))}
          messages={shownMessages} online={online} canOpenOnMac={canOpenOnMac} />
        {!showNativeActivity && !showingDiskPreview && !thread.missing && !thread.sourceExcluded && <RecordedTurnStatus activity={online ? recordedActivity : undefined}
          history={networkObserved.current.history ? history : null} transcript={networkObserved.current.transcript ? transcript : null} />}
        {showNativeActivity && activityTurn && <ConversationActivity key={activityKey} turnId={activityTurn} working={working}
          feedbackAt={activityFeedbackAt} authorityAt={activityAuthorityAt} refresh={load}
          onLayoutChange={prepareActivityLayout} onAuthorityChange={receiveRunAuthority} />}
        </div>
        {earlier.active && <div className="earlier-history-messages">
          {earlier.messages.map(message => <EarlierHistoryMessage key={earlierMessageKey(message)} threadId={thread.id} message={message}
            onQuote={canEditDraft ? quoteIntoDraft : undefined} />)}
          {earlier.hasNewer && <div className="earlier-history-boundary earlier-history-newer">
            <span>{t("较新消息未显示")}</span>
            {earlier.canLoadNewer && <button type="button" disabled={!online || earlier.loading || earlier.expired}
              onClick={() => { void earlierWindow.newer(); }}>{earlier.loading ? t("正在加载…") : earlier.ready === "newer" ? t("查看已加载的较新消息") : t("查看较新消息")}</button>}
          </div>}
        </div>}
      </div>
      {(awayFromLatest || earlier.active) && <button type="button" className="conversation-latest" onClick={returnToLatest}>
        <AppIcon icon={ArrowDown} kind="auxiliary" aria-hidden="true" />
        {!earlier.active && hasNewContent ? t("有新内容 · 返回最新") : t("返回最新消息")}
      </button>}
      </div>
      <div className="conversation-status">
        {connectionHint && (!recoveryVisible || thread.archived || managementBlocked || compatibilityCode) && <div className="conversation-connection">
        {connectionHint && <p role="status">{t(connectionHint)}</p>}
        </div>}
        {(error || feedbackNotice) && <div className="conversation-feedback">
          {error ? <p className="conversation-action-error" role="alert">{t(readableRequestError(error))}</p>
            : <p className={`message-notice${/^已加入(?: Mac )?待发/.test(feedbackNotice) ? " queue-receipt-notice" : ""}`} role="status">{t(feedbackNotice)}</p>}
        </div>}
      </div>
      <RequestActions threadId={thread.id} requests={history?.pendingRequests ?? []} disabled={loading || !!historyError || thread.archived || thread.missing || managementBlocked} refresh={load} drafts={drafts} />
      <Outbox withdrawalFor={withdrawalFor} manualChecks={codexQueue.manualChecks} reportManualCheck={codexQueue.reportManualCheck} threadId={thread.id} suppressNetworkErrors={!!historyError || connectionFailed || !online} items={shownOutbox} inlineTargets={earlier.active ? emptyQueryTargets : queryTargets} focusRoot={messages} paused={history?.queuePaused} disabled={!online || managementBlocked} allowSend={canAttemptSend} connectionPending={history?.source !== "desktop"} refresh={load} drafts={drafts} submissions={submissions} uploadActions={uploadActions} onActivity={onActivity}
        onAccepted={receipt => confirmAccepted(receipt, "queue")} onAttachmentRecovery={(recovered, error) => {
          setAttachmentRecoveryError(error ? readableRequestError(error, "附件暂未同步，请重试。") : ""); setAttachmentRecoveryNeeded(!!error);
          setNotice(error ? "待发消息已删除，附件可重新载入草稿。" : recovered ? "待发消息已删除，附件已放回草稿。" : "待发消息已删除。");
        }} />
      <ComposerSelectionQuote messagesRef={messages} enabled={canEditDraft} resetKey={`${thread.id}:${earlier.active}`} onQuote={text => quoteIntoDraft(text, { fromSelection: true })} />
      <form ref={composer.ref} className={`conversation-composer${composer.compact ? " is-compact" : ""}`}
        data-composer-state={composer.compact ? "compact" : "expanded"}
        onCompositionStart={composer.onCompositionStart} onCompositionEnd={composer.onCompositionEnd}
        onSubmit={(e) => void submit(e)}>
        <div className="composer-overview">
          <div className="runtime-summary">
            {!showConnectionState && runtimeLabel && <span role="status" className={!runUnconfirmed && working && !loading && !historyError && !history?.pendingRequests?.length && history?.runtime === "active" ? "runtime-active" : ""}>{t(runtimeLabel)}</span>}
            <TurnDuration timing={toolbarTiming} live={!runUnconfirmed && !loading && !historyError && history?.source === "desktop" && history.runtime === "active"} />
          </div>
          <StopExecution threadId={thread.id} history={history} disabled={loading || !!historyError || thread.archived || thread.missing || managementBlocked}
            refresh={load} notify={setNotice} onInteractionChange={setStopInteraction} />
        </div>
        <div className="composer-input">
        <DraftAttachmentList threadId={thread.id} items={attachments} controller={uploads} disabled={!online || !targetAvailable || !!draft.requestId}
          error={attachmentError || (attachmentRecoveryNeeded ? attachmentRecoveryError : undefined)}
          localRemovalAllowed={targetAvailable && !draft.requestId}
          onRecover={attachmentRecoveryNeeded ? () => void recoverAttachments() : undefined} />
        <label className="sr-only" htmlFor="user-query">{t("发送消息")}</label>
        <div className="composer-text-field" onClick={event => {
          const input = event.currentTarget.querySelector("textarea");
          if (input && event.target !== input && event.isTrusted && event.button === 0 &&
              !(event.target instanceof Element && event.target.closest("[data-composer-reading-control]"))) {
            composer.expand();
            input.focus({ preventScroll: true });
            void inputConnection.current?.request();
          }
        }}>
        <div className="composer-editable" data-draft-preview={composer.compact && draft.text.length > 0 || undefined}>
        <AutoTextarea
          id="user-query"
          aria-label={t("发送消息")}
          rows={composer.compact ? 1 : 2}
          placeholder={thread.archived ? t("取消归档后可继续对话…") : composer.compact ? t("继续对话…") : !isClaude && enqueue ? t("写下下一步，稍后依次发送…") : t("写下想法，继续这段对话…")}
          value={draft.text}
          maxLength={16000}
          onFocus={() => usage.focus(thread.id)}
          onChange={(e) => updateDraft({ text: e.target.value })}
          onInput={(e) => updateDraft({ text: e.currentTarget.value })}
          onKeyDown={event => {
            if (event.key === "ArrowUp" && !event.repeat && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
              !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !composer.composing && canRecall &&
              event.currentTarget.value === "" &&
              event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
              event.preventDefault();
              recallPreviousQuery();
              return;
            }
            if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229 || composer.composing || !newMessage) return;
            // When delivery is unavailable, keeping a draft in Pocket requires pressing that named action.
            if (!online || !uncertainSameText && (pocketOnly || discoveringDelivery || waitingForUploads || imageBytesExceeded)) return;
            event.preventDefault();
            if (!event.repeat) event.currentTarget.form?.requestSubmit();
          }}
          onPaste={event => {
            const files = [...event.clipboardData.items].filter(item => item.kind === "file" && item.type.startsWith("image/")).flatMap(item => { const file = item.getAsFile(); return file ? [file] : []; });
            if (files.length) { event.preventDefault(); if (targetAvailable && !draft.requestId) addFiles(files); }
          }}
        />
        {composer.compact && draft.text.length > 0 && <span className="composer-draft-preview" aria-hidden="true">
          {draft.text.replace(/\s+/g, " ").trim() || t("未发送的草稿")}
        </span>}
        </div>
        {inlineRecovery && <button type="button" className="composer-recovery" data-composer-reading-control=""
          disabled={retryingHistory || connecting} title={t(recoveryMessage)}
          aria-label={t("重新读取")}
          onClick={event => { event.stopPropagation(); void recoverConnection(); }}>
          {retryingHistory || connecting ? <AppIcon icon={LoaderCircle} kind="auxiliary" className="composer-connection-spinner" aria-hidden="true" /> : <AppIcon icon={RefreshCw} kind="auxiliary" aria-hidden="true" />}
          <span>{retryingHistory || connecting ? t("重试中…") : /较慢/.test(recoveryMessage) ? t("连接较慢") : t("连接中断")}</span>
          {!retryingHistory && !connecting && <span className="composer-recovery-action">{t("重试")}</span>}
        </button>}
        {inlineAttachmentRecovery && <button type="button" className="composer-recovery composer-attachment-recovery" data-composer-reading-control=""
          disabled={recoveringAttachments} title={t(attachmentRecoveryError)} aria-label={t("重新读取附件")}
          onClick={event => { event.stopPropagation(); void recoverAttachments(); }}>
          {recoveringAttachments ? <AppIcon icon={LoaderCircle} kind="auxiliary" className="composer-connection-spinner" aria-hidden="true" /> : <AppIcon icon={RefreshCw} kind="auxiliary" aria-hidden="true" />}
          <span>{recoveringAttachments ? t("读取中…") : t("附件未同步")}</span>
          {!recoveringAttachments && <span className="composer-recovery-action">{t("重试")}</span>}
        </button>}
        {!emptyReadRecovery && !inlineRecovery && !inlineAttachmentRecovery && (showConnectionState || !online) &&
          !(online && connecting && connectionOnlyAction && !composer.compact) && <span className="composer-inline-state" role="status" title={t(connectionLabel)} aria-label={t(connectionLabel)}
          data-state={!online || !canDeliverText && (connectionFailed || compatibilityCode) ? "warning" : connecting && !canDeliverText ? "connecting" : "idle"}>
          {connecting && !canDeliverText && <AppIcon icon={LoaderCircle} kind="auxiliary" className="composer-connection-spinner" aria-hidden="true" />}
          <span>{t(inlineConnectionLabel)}</span>
        </span>}
        {!recoveryVisible && !inlineAttachmentRecovery && !showConnectionState && online && !historyError && history?.runtime === "active" && !history.compaction?.active && !history.pendingRequests?.length && <span className="composer-inline-state composer-inline-runtime" role="status" data-state="running">{t("运行中")}</span>}
        </div>
        </div>
        {newMessage && visibleTurn && (!history?.activeTurnId || !freshDesktop()) && <small className="composer-delivery-hint" data-composer-reading-control="">
          {t("发送前会核对这一轮。只有这一轮仍在运行时才会发送。")}
        </small>}
        {nativePrimary && <small className="composer-delivery-hint" data-composer-reading-control="">
          {imageBytesExceeded ? t("图片总量超过此 Mac 的 {{limit}} 上限，请移除部分图片。", {limit: attachmentSize(codexQueue.maxNativeImageBytes)}) :
            attachments.length ? waitingForUploads ? t("附件上传完成后即可发送到 Codex。") :
              t("附件和消息一起送入原会话。忙时排队，本轮完成后自动续发。") :
            canRecheckOriginalTurn ? t("发送前会核对原会话。能引导当前轮时直接发送，否则加入 Codex 队列。") :
            codexQueue.canSendAndOpen ? t("可能在所选 Mac 打开此会话。忙时排队，本轮完成后自动进入下一轮。") : t("通过 Codex 队列发送。原会话忙时，本轮完成后自动续发。")}
        </small>}
        <div className="composer-actions">
          <AttachmentPicker disabled={!targetAvailable || !!draft.requestId || attachments.length >= MAX_ATTACHMENTS} onFiles={addFiles} onPickingChange={composer.setPicking} preserveFocus />
          {canRecall && <IconButton
            type="button"
            className="composer-recall"
            aria-label={t("重用上一条提问")}
            title={t("重用上一条提问")}
            onMouseDown={event => { if (event.button === 0 && !composer.composing) event.preventDefault(); }}
            onClick={recallPreviousQuery}
          >
            <AppIcon icon={RotateCcw} kind="action" aria-hidden="true" />
          </IconButton>}
          <button type="button" className="composer-collapse icon-button" aria-label={t("收起输入")} title={t("收起输入")}
            disabled={!composer.canCollapse} onPointerDown={event => { if (event.button === 0 && event.pointerType !== "touch") event.preventDefault(); }} onClick={composer.collapse}>
            <AppIcon icon={ChevronDown} kind="action" aria-hidden="true" />
          </button>
          {(!isClaude || !!history?.contextUsage || !!history?.compaction) && <ContextStatus threadId={thread.id} history={compatibilityCode && history ? { ...history, canCompact: false, canAttemptCompact: false } : history}
            compact={composer.compact} disabled={!online || thread.archived || thread.missing || managementBlocked} refresh={load} onInteractionChange={setContextInteraction} />}
          {!isClaude && pocketOnly && codexQueue.discovery !== "unsupported" && <Button type="button" variant="soft"
            disabled={!online || sending || restoring || codexQueue.preparing}
            onMouseDown={event => { if (event.button === 0 && !composer.composing) event.preventDefault(); }}
            className="composer-retry-delivery" onClick={codexQueue.refresh}>{t("重试发送连接")}</Button>}
          <Button
            className="primary"
            type={restoreOnlyAction || connectionOnlyAction || (!isClaude && pocketOnly && !uncertainSameText) ? "button" : "submit"}
            onMouseDown={event => {
              // Keep an active editor through the tap's synthetic mouse phase.
              // Cancelling touch pointerdown instead would swallow WebKit clicks.
              const input = composer.ref.current?.querySelector("textarea");
              if (event.button === 0 && !composer.composing && !restoreOnlyAction && !connectionOnlyAction && !draft.requestId &&
                  input && document.activeElement === input) event.preventDefault();
            }}
            onClick={restoreOnlyAction ? () => { void restore(); } : connectionOnlyAction && retryConnection ? () => { void connect(); }
              : (!isClaude && pocketOnly && !uncertainSameText) ? event => { void submit(event, true); } : undefined}
            disabled={
              restoreOnlyAction ? !online || thread.missing || managementBlocked || restoring || sending : connectionOnlyAction ? !online || connecting || preconnectBlocked : sending || restoring || codexQueue.preparing || !uncertainSameText && (discoveringDelivery || waitingForUploads || imageBytesExceeded) || composer.composing ||
              !online ||
              (!draft.requestId && (!hasComposerContent || attachments.length > MAX_ATTACHMENTS || attachments.some(item => item.status === "removing" || item.deletePending) ||
                (!nativePrimary && !uncertainSameText && (enqueue ? !canQueue : !targetAvailable || !history?.canSend))))
            }
          >
            <AppIcon icon={primaryAction.icon} kind="action" className={primaryAction.icon === LoaderCircle ? "composer-connection-spinner" : undefined} />
            {primaryAction.label}
          </Button>
        </div>
      </form>
    </section>
  );
}
