import { clientVersionHeaders } from "./clientVersion.ts";
import { checkMachineResponse, machineApiPath, requireMachine, type MachineId } from "./machineScope.ts";
import { createRequestDeadline } from "./requestDeadline.ts";

const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const sourcePattern = new RegExp(`^/api/tasks/(${uuid})/(images/[a-f0-9]{64}|files/[a-f0-9]{64}/image|attachments/${uuid})$`, "i");
const extensions: Record<string, readonly string[]> = { "image/png": ["png"], "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"], "image/webp": ["webp"], "image/heic": ["heic", "heif"], "image/heif": ["heif", "heic"] };
export const maxOriginalImageDownloadBytes = 20 * 1024 * 1024;
export function originalImageSource(src: string) {
  const match = sourcePattern.exec(src);
  return match ? { src, attachment: match[2].startsWith("attachments/") } : null;
}
export function originalImageFilename(name: string, mime: string) {
  const allowed = Object.hasOwn(extensions, mime) ? extensions[mime] : undefined;
  if (!allowed) throw new Error("原图暂时无法读取，请重试。");
  let base = String(name).split(/[\\/]/).at(-1)?.replace(/[<>:"|?*\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, "_").trim().replace(/^\.+|[. ]+$/g, "") || "image";
  const ext = /\.([a-z0-9]{1,10})$/i.exec(base)?.[1].toLowerCase();
  const extension = ext && allowed.includes(ext) ? ext : allowed[0];
  if (ext) base = base.slice(0, -ext.length - 1);
  if (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = `image-${base || "download"}`;
  return `${[...base].slice(0, 120).join("")}.${extension}`;
}
function dispositionFilename(value: string | null) {
  if (!value) return "";
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8''([^;]*)/i.exec(value)?.[1];
  if (encoded) { try { return decodeURIComponent(encoded.trim()); } catch { return ""; } }
  return /(?:^|;)\s*filename\s*=\s*"([^"\r\n]*)"/i.exec(value)?.[1] ?? "";
}
export function originalImageDownloadError(status: number) {
  return status === 401 ? "登录已过期，请重新登录后重试。"
    : status === 404 || status === 410 ? "原图已移动或无法读取，请刷新会话后重试。"
      : status === 409 ? "原图已更新，请刷新会话后重试。"
        : status === 413 ? "图片超过20 MB，请在电脑上下载。" : "原图暂时无法读取，请重试。";
}
// Only an existing registered attachment capability can select its original
// variant. This is a download-only read; HEIC never enters the display cache.
export async function fetchOriginalAttachment(src: string, name: string, options: {
  machine: MachineId; signal?: AbortSignal; request?: typeof fetch;
}): Promise<{ blob: Blob; name: string; original: boolean }> {
  const source = originalImageSource(src);
  if (!source?.attachment) throw new Error("原图暂时无法读取，请重试。");
  const machine = requireMachine(options.machine), deadline = createRequestDeadline(options.signal, 60000);
  let response: Response | undefined;
  try {
    response = await (options.request ?? fetch)(machineApiPath(src + "?original=1", machine), {
      method: "GET", credentials: "same-origin", mode: "same-origin", cache: "no-store", redirect: "error", signal: deadline.signal,
      headers: { ...clientVersionHeaders(), Accept: "image/*" },
    });
    checkMachineResponse(response, machine); deadline.signal.throwIfAborted();
    if (response.status !== 200) throw Object.assign(new Error(originalImageDownloadError(response.status)), { status: response.status });
    const mime = (response.headers.get("Content-Type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (!Object.hasOwn(extensions, mime)) throw new Error("原图暂时无法读取，请重试。");
    const length = response.headers.get("Content-Length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxOriginalImageDownloadBytes)) throw new Error("图片超过20 MB，请在电脑上下载。");
    if (!response.body) throw new Error("原图暂时无法读取，请重试。");
    const reader = response.body.getReader(), chunks: Uint8Array<ArrayBuffer>[] = []; let bytes = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    deadline.signal.addEventListener("abort", cancel, { once: true });
    try {
      while (true) {
        deadline.signal.throwIfAborted(); const result = await reader.read(); deadline.signal.throwIfAborted();
        if (result.done) break;
        bytes += result.value.byteLength;
        if (bytes > maxOriginalImageDownloadBytes) throw new Error("图片超过20 MB，请在电脑上下载。");
        chunks.push(new Uint8Array(result.value));
      }
    } finally { deadline.signal.removeEventListener("abort", cancel); cancel(); reader.releaseLock(); }
    if (!bytes || length !== null && bytes !== Number(length)) throw new Error("下载未完成，请检查连接后重试。");
    const blob = new Blob(chunks, { type: mime }), original = response.headers.get("X-Pocket-Original-Available") === "1";
    const sha = response.headers.get("X-Pocket-File-Sha256");
    if (sha !== null || original) {
      if (!sha || !/^[a-f0-9]{64}$/i.test(sha)) throw new Error("下载未完成，请检查连接后重试。");
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
      deadline.signal.throwIfAborted();
      if ([...digest].map(v => v.toString(16).padStart(2, "0")).join("") !== sha.toLowerCase()) throw new Error("下载未完成，请检查连接后重试。");
    }
    deadline.signal.throwIfAborted();
    return { blob, name: originalImageFilename(dispositionFilename(response.headers.get("Content-Disposition")) || name, mime), original };
  } catch (error) {
    if (deadline.signal.aborted) throw deadline.signal.reason;
    throw error;
  } finally { deadline.dispose(); if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {}); }
}
