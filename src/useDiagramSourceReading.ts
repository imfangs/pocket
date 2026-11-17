import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";

// Reading a temporary source fallback should hold its DOM only for that
// interaction. It must not become a persistent choice of presentation mode.
export function useDiagramSourceReading(frame: RefObject<HTMLDivElement | null>) {
  const source = useRef<HTMLPreElement>(null);
  const pointer = useRef<number | null>(null), pointerFocus = useRef(false), focused = useRef(false);
  const [held, setHeld] = useState(false);
  const attachSource = useCallback((element: HTMLPreElement | null) => {
    if (source.current === element) return;
    source.current = element;
    // React may remove a focused fallback without sending blur. Pointer origin
    // belongs to that DOM node, never to a later source fallback.
    pointer.current = null; pointerFocus.current = false; focused.current = false;
  }, []);
  const update = useCallback(() => {
    const element = source.current, selection = element?.ownerDocument.getSelection();
    const selected = !!element && !!selection && !selection.isCollapsed && selection.rangeCount > 0 &&
      selection.getRangeAt(0).intersectsNode(element);
    setHeld(pointer.current !== null || focused.current || selected);
  }, []);
  useEffect(() => {
    const document = frame.current?.ownerDocument, browser = document?.defaultView;
    if (!document || !browser) return;
    const releasePointer = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== pointer.current) return;
      pointer.current = null; update();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Tab") pointerFocus.current = false;
      if (event.target === source.current) { pointerFocus.current = false; focused.current = true; update(); }
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("keydown", keyboard, true);
    browser.addEventListener("pointerup", releasePointer, true);
    browser.addEventListener("pointercancel", releasePointer, true);
    return () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("keydown", keyboard, true);
      browser.removeEventListener("pointerup", releasePointer, true);
      browser.removeEventListener("pointercancel", releasePointer, true);
    };
  }, [frame, update]);
  const release = () => {
    pointer.current = null; pointerFocus.current = false; focused.current = false; setHeld(false);
  };
  return { held, update, release, source: attachSource, handlers: {
    onPointerDown(event: PointerEvent<HTMLPreElement>) {
      pointer.current = event.pointerId; pointerFocus.current = true; focused.current = false; update();
    },
    onFocus() { focused.current = !pointerFocus.current; update(); },
    onBlur() { focused.current = false; pointerFocus.current = false; update(); },
  } };
}
