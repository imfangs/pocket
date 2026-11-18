// Downloads own a separate short-lived URL, so closing a preview can release
// its image lease without interrupting the browser's local file handoff.
export function saveBrowserDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url; link.download = name; link.rel = "noopener"; link.hidden = true;
    document.body.append(link);
    try { link.click(); } finally { link.remove(); }
  } finally { window.setTimeout(() => URL.revokeObjectURL(url), 60000); }
}
