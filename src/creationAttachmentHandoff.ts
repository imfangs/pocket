import type { CreationArrivalDraft } from "./creationArrival";
import type { TaskOperation } from "./taskOperations";
import type { AttachmentSubmissionManager } from "./attachmentSubmissionManager";

// The lifecycle service has already reserved this exact first-message ID.
// Hand over local Files only after its verified thread and manifest arrive.
export function createCreationAttachmentHandoff({ draft, releaseFiles, manager }: {
  draft: (requestId: string) => CreationArrivalDraft | undefined;
  releaseFiles: (requestId: string) => void;
  manager: AttachmentSubmissionManager;
}) {
  const pending = new Map<string, Promise<void>>(), completed = new Set<string>(), abandoned = new Set<string>();
  const errors = new Map<string, string>(), listeners = new Set<() => void>();
  let revision = 0;
  const notify = () => { revision++; listeners.forEach(listener => listener()); };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => revision,
    error: (requestId: string) => errors.get(requestId),
    observe(operation: TaskOperation): Promise<void> {
      if (operation.operation === "create" && ["cancelled", "rejected", "changed"].includes(operation.status)) abandoned.add(operation.requestId);
      const saved = draft(operation.requestId), message = operation.initialMessage;
      if (operation.operation !== "create" || ["cancelled", "rejected", "changed"].includes(operation.status) || completed.has(operation.requestId) || !saved?.attachments?.length ||
        operation.creationStatus !== "created" || !operation.threadId || !message?.uploadProgress || !message.attachmentUploads ||
        !["queued", "editing", "pending", "accepted"].includes(message.status)) return Promise.resolve();
      const previous = pending.get(operation.requestId);
      if (previous) return previous;
      const work = Promise.resolve().then(() => {
        // Retirement may happen after this effect schedules work but before
        // its microtask runs. Do not upload an explicitly abandoned selection.
        if (abandoned.has(operation.requestId) || draft(operation.requestId) !== saved || !saved.attachments?.length) return false;
        manager.adoptReserved({ threadId: operation.threadId!,
        requestId: message.requestId, text: saved.input.initialQuery ?? "", files: saved.attachments!,
        autoDirect: saved.input.autoDirect ?? true, enqueue: true },
          { threadId: operation.threadId!, machine: saved.machine ?? null, receipt: { ...message, status: message.status as "queued" | "editing" | "pending" | "accepted" } });
        return true;
      }).then(adopted => {
          if (!adopted) return;
          completed.add(operation.requestId); releaseFiles(operation.requestId);
          if (errors.delete(operation.requestId)) notify();
        }).catch(failure => {
          const text = (failure as Error).message;
          if (errors.get(operation.requestId) !== text) { errors.set(operation.requestId, text); notify(); }
        }).finally(() => pending.delete(operation.requestId));
      pending.set(operation.requestId, work); return work;
    },
  };
}
