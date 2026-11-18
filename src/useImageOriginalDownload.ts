import { useLayoutEffect, useRef, useState } from "react";
import { imageReadCache } from "./imageReadCache";
import { fetchOriginalAttachment, originalImageFilename, originalImageSource, originalImageDownloadError } from "./imageOriginalDownload";
import { currentMachineId, type MachineId } from "./machineScope";
import { saveBrowserDownload } from "./saveBrowserDownload";

export function useImageOriginalDownload({ src, name, machine, enabled, blob, isCurrent }: {
  src: string; name: string; machine: MachineId | null; enabled: boolean; blob?: Blob; isCurrent?: () => boolean;
}) {
  const key = JSON.stringify([src, machine, enabled]), identity = useRef({ key, blob }); identity.current = { key, blob };
  const active = useRef<AbortController | null>(null);
  const [pendingKey, setPendingKey] = useState(""), [feedback, setFeedback] = useState({ key: "", error: "", notice: "" });
  useLayoutEffect(() => {
    setPendingKey("");
    setFeedback({ key, error: "", notice: "" });
    return () => { active.current?.abort(); active.current = null; };
  }, [key, blob, isCurrent]);
  const source = originalImageSource(src);
  const available = enabled && !!machine && !!source && isCurrent?.() === true && (source.attachment || !!blob);
  const cancel = () => { active.current?.abort(); };
  const download = async () => {
    if (!available || !machine || active.current || isCurrent?.() !== true) return;
    const controller = new AbortController(), version = imageReadCache.version(); active.current = controller;
    setPendingKey(key); setFeedback({ key, error: "", notice: "" });
    // Revocation or a new source epoch cancels pending bytes, even if the
    // viewer has not yet unmounted. Navigation owns the shown frame identity.
    const unsubscribe = imageReadCache.subscribe(() => { if (imageReadCache.version() !== version) controller.abort(); });
    const valid = () => active.current === controller && !controller.signal.aborted && identity.current.key === key && identity.current.blob === blob
      && currentMachineId() === machine && imageReadCache.version() === version && isCurrent?.() === true;
    try {
      let result: { blob: Blob; name: string; original: boolean };
      if (originalImageSource(src)!.attachment) result = await fetchOriginalAttachment(src, name, { machine, signal: controller.signal });
      else result = { blob: blob!, name: originalImageFilename(name, blob!.type), original: true };
      if (!valid()) return;
      saveBrowserDownload(result.blob, result.name);
      if (!result.original) setFeedback({ key, error: "", notice: "已下载当前图片格式。" });
    } catch (error) {
      if (!valid()) return;
      const failure = error as Error & { status?: number };
      const message = failure.name === "TimeoutError" ? "下载较慢，请稍后重试。"
        : failure.status ? originalImageDownloadError(failure.status)
          : error instanceof Error && /[\u3400-\u9fff]/.test(error.message) ? error.message : "下载未完成，请检查连接后重试。";
      setFeedback({ key, error: message, notice: "" });
      if (failure.status === 401) window.dispatchEvent(new CustomEvent("navigator-auth-expired", { detail: { machine } }));
    } finally {
      unsubscribe();
      if (active.current === controller) { active.current = null; setPendingKey(""); }
    }
  };
  return { available, pending: pendingKey === key, error: feedback.key === key ? feedback.error : "",
    notice: feedback.key === key ? feedback.notice : "", download, cancel };
}
