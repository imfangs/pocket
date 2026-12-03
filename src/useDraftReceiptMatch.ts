import { useEffect, useState } from "react";
import { queueFingerprint, sameQueueDraft } from "./queueRequestIdentity";

/** Present an existing receipt before a tap. The submit path still verifies it under its lock. */
export function useDraftReceiptMatch(scope: string, text: string, fileIds: readonly string[],
  pinned: readonly string[], native: readonly string[], known: boolean) {
  const files = fileIds.join(",");
  const needsHash = !known && !!(text || files) && ((!files && pinned.length > 0) ||
    native.some(hash => hash.includes(".") === !!files));
  const [checked, setChecked] = useState<{ scope: string; text: string; files: string; hash: string }>();
  useEffect(() => {
    if (!needsHash) return;
    let active = true;
    const timer = setTimeout(() => {
      void queueFingerprint(scope, text, files ? files.split(",") : []).then(hash => {
        if (active) setChecked({ scope, text, files, hash });
      }).catch(() => { /* The click can still report a receipt lookup failure. */ });
    }, 80);
    return () => { active = false; clearTimeout(timer); };
  }, [scope, text, files, needsHash]);
  if (known) return "match";
  if (!needsHash) return "none";
  if (checked?.scope !== scope || checked.text !== text || checked.files !== files) return "checking";
  return ((!files && pinned.includes(checked.hash)) || native.some(hash => sameQueueDraft(hash, checked.hash))) ? "match" : "none";
}
