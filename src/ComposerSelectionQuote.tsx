import { useEffect, useRef, useState, type RefObject } from "react";
import { Quote, X } from "lucide-react";
import { AppIcon } from "./ui/AppIcon";
import { t, useLocale } from "./i18n";
import { previewQuoteText } from "./composerInputAssist";

const excludedSelector = "textarea, input, button, .message-footer, .query-controls, .submitted-query-actions, .submitted-query-primary-actions, .outbox-inline-actions";

function nodeElement(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function isReadableMessageNode(node: Node | null, root: HTMLElement): boolean {
  const element = nodeElement(node);
  if (!element || !root.contains(element)) return false;
  if (element.closest(excludedSelector)) return false;
  const container = element.closest(".conversation-message, .question-card");
  return !!container && root.contains(container);
}

export function selectedTextInside(container: HTMLElement | null): string {
  if (!container) return "";
  const selection = container.ownerDocument.defaultView?.getSelection?.();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  const text = selection.toString().trim();
  if (!text) return "";
  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (!container.contains(range.commonAncestorContainer)) return "";
    const anchor = nodeElement(range.startContainer);
    const focus = nodeElement(range.endContainer);
    if (anchor?.closest(excludedSelector) || focus?.closest(excludedSelector)) return "";
  }
  return text;
}

function readConversationSelection(root: HTMLElement | null): string {
  if (!root) return "";
  const selection = root.ownerDocument.defaultView?.getSelection?.();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  const range = selection.getRangeAt(0);
  if (!isReadableMessageNode(range.startContainer, root) || !isReadableMessageNode(range.endContainer, root)) return "";
  return selection.toString().trim();
}

export default function ComposerSelectionQuote({
  messagesRef,
  enabled,
  onQuote,
}: {
  messagesRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  onQuote: (text: string) => void;
}) {
  useLocale();
  const [selectedText, setSelectedText] = useState("");
  const snapshotRef = useRef("");
  const preservingRef = useRef(false);
  const releaseFrameRef = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!enabled) {
      snapshotRef.current = "";
      preservingRef.current = false;
      setSelectedText("");
      return;
    }
    const doc = messagesRef.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!doc) return;
    const sync = () => {
      if (preservingRef.current) return;
      const next = readConversationSelection(messagesRef.current);
      snapshotRef.current = next;
      setSelectedText(next);
    };
    const handlePointerDown = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && containerRef.current?.contains(target)) {
        // Keep the captured selection across touch/mouse pointerdown so the
        // browser clearing selection before click does not unmount this bar.
        preservingRef.current = true;
        if (releaseFrameRef.current !== null) {
          cancelAnimationFrame(releaseFrameRef.current);
          releaseFrameRef.current = null;
        }
      }
    };
    const handlePointerRelease = () => {
      if (!preservingRef.current) return;
      if (releaseFrameRef.current !== null) cancelAnimationFrame(releaseFrameRef.current);
      releaseFrameRef.current = requestAnimationFrame(() => {
        releaseFrameRef.current = null;
        if (!preservingRef.current) return;
        preservingRef.current = false;
        sync();
      });
    };
    sync();
    doc.addEventListener("selectionchange", sync);
    doc.addEventListener("pointerdown", handlePointerDown, true);
    doc.addEventListener("pointerup", handlePointerRelease, true);
    doc.addEventListener("pointercancel", handlePointerRelease, true);
    return () => {
      if (releaseFrameRef.current !== null) cancelAnimationFrame(releaseFrameRef.current);
      doc.removeEventListener("selectionchange", sync);
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      doc.removeEventListener("pointerup", handlePointerRelease, true);
      doc.removeEventListener("pointercancel", handlePointerRelease, true);
    };
  }, [enabled, messagesRef]);

  if (!enabled || !selectedText) return null;

  const clearSelection = () => {
    preservingRef.current = false;
    snapshotRef.current = "";
    setSelectedText("");
    messagesRef.current?.ownerDocument.defaultView?.getSelection?.()?.removeAllRanges();
  };

  const commit = () => {
    const text = snapshotRef.current || selectedText;
    if (!text) return;
    clearSelection();
    onQuote(text);
  };

  return (
    <div
      ref={containerRef}
      className="composer-selection-quote"
      data-composer-reading-control=""
      role="region"
      aria-label={t("引用选中内容")}
    >
      <button
        type="button"
        className="composer-selection-quote-action"
        onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
        onClick={commit}
      >
        <AppIcon icon={Quote} kind="auxiliary" aria-hidden="true" />
        <span className="composer-selection-quote-label">{t("引用并追问")}</span>
        <span className="composer-selection-quote-preview">{previewQuoteText(selectedText, 48)}</span>
      </button>
      <button
        type="button"
        className="composer-selection-quote-dismiss icon-button"
        aria-label={t("取消引用")}
        title={t("取消引用")}
        onMouseDown={event => { if (event.button === 0) event.preventDefault(); }}
        onClick={clearSelection}
      >
        <AppIcon icon={X} kind="auxiliary" aria-hidden="true" />
      </button>
    </div>
  );
}
