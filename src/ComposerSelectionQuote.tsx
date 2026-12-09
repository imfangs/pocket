import { useEffect, useRef, useState, type RefObject } from "react";
import { Quote, X } from "lucide-react";
import { AppIcon } from "./ui/AppIcon";
import { t, useLocale } from "./i18n";
import { previewQuoteText } from "./composerInputAssist";

const excludedSelector = "textarea, input, button, .message-footer, .code-block-header, .query-controls, .submitted-query-actions, .submitted-query-primary-actions, .outbox-inline-actions";
const cloneStripSelector = `${excludedSelector}, .progress-disclosure-toggle`;
const readableContainerSelector = ".conversation-message, .question-card, .question-source-text";
const blockTags = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DETAILS", "DIV", "DL", "DT",
  "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6",
  "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "TR", "UL",
]);

function nodeElement(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function isValidSelectionRange(range: Range, root: HTMLElement, requireReadableContainer: boolean): boolean {
  const start = nodeElement(range.startContainer);
  if (!start || !root.contains(start) || start.closest(excludedSelector) || start.closest("[hidden], [inert]")) return false;
  if (requireReadableContainer) {
    const startContainer = start.closest(readableContainerSelector);
    if (!startContainer || !root.contains(startContainer)) return false;
  }
  const end = nodeElement(range.endContainer);
  if (!end || !root.contains(end)) return false;
  if (range.endOffset !== 0) {
    if (end.closest(excludedSelector) || end.closest("[hidden], [inert]")) return false;
    if (requireReadableContainer) {
      const endContainer = end.closest(readableContainerSelector);
      if (!endContainer || !root.contains(endContainer)) return false;
    }
  }
  return true;
}

function extractFragmentText(fragment: DocumentFragment): string {
  const parts: string[] = [];
  const pushNewline = () => {
    const last = parts[parts.length - 1];
    if (!last || last.endsWith("\n")) return;
    parts.push("\n");
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      if (value) parts.push(value);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    const tag = node.nodeType === Node.ELEMENT_NODE ? (node as Element).tagName : "";
    if (tag === "BR") {
      parts.push("\n");
      return;
    }
    const isBlock = blockTags.has(tag);
    if (isBlock) pushNewline();
    for (let child = node.firstChild; child; child = child.nextSibling) {
      walk(child);
    }
    if (isBlock) pushNewline();
  };
  walk(fragment);
  return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function readSelectionInRoot(root: HTMLElement | null, requireReadableContainer: boolean): string {
  if (!root || root.closest("[hidden], [inert]")) return "";
  if (root.ownerDocument.querySelector("dialog[open]")) return "";
  const selection = root.ownerDocument.defaultView?.getSelection?.();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  const fragments: DocumentFragment[] = [];
  let strippedExcluded = false;
  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (!isValidSelectionRange(range, root, requireReadableContainer)) return "";
    const fragment = range.cloneContents();
    for (const node of fragment.querySelectorAll(cloneStripSelector)) {
      if (node.textContent?.trim()) strippedExcluded = true;
      node.remove();
    }
    fragments.push(fragment);
  }
  if (!strippedExcluded && selection.rangeCount === 1) {
    return selection.toString().trim();
  }
  return fragments.map(extractFragmentText).filter(Boolean).join("\n\n").trim();
}

export function selectedTextInside(container: HTMLElement | null): string {
  return readSelectionInRoot(container, false);
}

function readConversationSelection(root: HTMLElement | null): string {
  return readSelectionInRoot(root, true);
}

export default function ComposerSelectionQuote({
  messagesRef,
  enabled,
  resetKey,
  onQuote,
}: {
  messagesRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  resetKey?: string;
  onQuote: (text: string) => void;
}) {
  useLocale();
  const [selectedText, setSelectedText] = useState("");
  const snapshotRef = useRef("");
  const preservingRef = useRef(false);
  const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const clearReleaseTimer = () => {
    if (releaseTimerRef.current !== null) {
      clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
  };

  useEffect(() => {
    clearReleaseTimer();
    preservingRef.current = false;
    if (!enabled) {
      snapshotRef.current = "";
      setSelectedText("");
      return;
    }
    const doc = messagesRef.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!doc) return;
    const win = doc.defaultView ?? (typeof window !== "undefined" ? window : null);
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
        clearReleaseTimer();
      } else if (preservingRef.current || releaseTimerRef.current !== null) {
        clearReleaseTimer();
        preservingRef.current = false;
      }
    };
    const handlePointerRelease = () => {
      if (!preservingRef.current) return;
      clearReleaseTimer();
      releaseTimerRef.current = setTimeout(() => {
        releaseTimerRef.current = null;
        if (!preservingRef.current) return;
        preservingRef.current = false;
        sync();
      }, 300);
    };
    snapshotRef.current = "";
    setSelectedText("");
    sync();
    doc.addEventListener("selectionchange", sync);
    doc.addEventListener("pointerdown", handlePointerDown, true);
    doc.addEventListener("pointerup", handlePointerRelease, true);
    doc.addEventListener("pointercancel", handlePointerRelease, true);
    win?.addEventListener("pocket-reading-visibility-change", sync);
    return () => {
      clearReleaseTimer();
      doc.removeEventListener("selectionchange", sync);
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      doc.removeEventListener("pointerup", handlePointerRelease, true);
      doc.removeEventListener("pointercancel", handlePointerRelease, true);
      win?.removeEventListener("pocket-reading-visibility-change", sync);
    };
  }, [enabled, messagesRef, resetKey]);

  if (!enabled || !selectedText) return null;

  const clearSelection = () => {
    clearReleaseTimer();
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
        onClick={event => {
          const fromKeyboard = event.detail === 0;
          clearSelection();
          if (fromKeyboard) messagesRef.current?.focus({ preventScroll: true });
        }}
      >
        <AppIcon icon={X} kind="auxiliary" aria-hidden="true" />
      </button>
    </div>
  );
}
