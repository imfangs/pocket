const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function unconfirmedQueueRequests(key: string, storage?: Storage | null): Map<string, string> {
  try {
    const values: unknown = JSON.parse((storage === undefined ? sessionStorage : storage)?.getItem(key) ?? "{}");
    if (values && typeof values === "object") return new Map(Object.entries(values).filter(([id, hash]) =>
      uuid.test(id) && typeof hash === "string" && /^(?:[a-f\d]{64}\.)?[a-f\d]{64}$/.test(hash)));
  } catch { /* Optional tab storage; in-memory owners retain the actual request. */ }
  return new Map();
}
export function persistQueueFingerprint(key: string, id: string, hash?: string, storage?: Storage | null) {
  try {
    const target = storage === undefined ? sessionStorage : storage;
    if (!target) return false;
    const saved = unconfirmedQueueRequests(key, target);
    if (hash) saved.set(id, hash); else saved.delete(id);
    if (saved.size) target.setItem(key, JSON.stringify(Object.fromEntries(saved))); else target.removeItem(key);
    return true;
  } catch { return false; }
}
export async function sha256Text(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
export function hashParts(parts: readonly unknown[]) {
  return sha256Text(JSON.stringify(parts));
}
export async function queueFingerprint(scope: string, text: string, ids: readonly string[]) {
  // The server lists unbound draft files by upload completion time. The content
  // digest identifies that restored selection even when its display order changes.
  // The separate ordered manifest digest verifies the original delivery receipt.
  if (!ids.length) return hashParts([scope, text]);
  return (await Promise.all([hashParts([scope, ids]), hashParts([scope, text, [...ids].sort()])])).join(".");
}
export function sameQueueDraft(saved: string | undefined, candidate: string) {
  return !!saved && saved.slice(saved.lastIndexOf(".") + 1) === candidate.slice(candidate.lastIndexOf(".") + 1);
}
const pendingUploads = new Map<string, Map<string, string>>();
const reservationKey = (scope: string) => `pocket.native-upload.pending.v1.${scope}`;
export function reservationFingerprints(scope: string) {
  return new Map([...unconfirmedQueueRequests(reservationKey(scope)), ...(pendingUploads.get(scope) ?? [])]);
}
export async function rememberUploadReservation(scope: string, id: string, text: string, ids: readonly string[]) {
  const hash = await queueFingerprint(scope, text, ids);
  const values = pendingUploads.get(scope) ?? new Map(); values.set(id, hash); pendingUploads.set(scope, values);
  persistQueueFingerprint(reservationKey(scope), id, hash);
}
export function forgetUploadReservation(scope: string, id: string) {
  const values = pendingUploads.get(scope); values?.delete(id); if (!values?.size) pendingUploads.delete(scope);
  persistQueueFingerprint(reservationKey(scope), id);
}
