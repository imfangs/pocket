import { useEffect, useState } from "react";

/** A picker File is a local preview only, never an uploaded-file or cache proof. */
export function useLocalDraftImage(file?: File) {
  const [preview, setPreview] = useState<{ file: File; url: string } | null>(null);
  const [failedFile, setFailedFile] = useState<File | null>(null);

  useEffect(() => {
    if (!file) {
      setPreview(null);
      setFailedFile(null);
      return;
    }
    if (file === failedFile) return;
    let url: string;
    try { url = URL.createObjectURL(file); }
    catch { return; }
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file, failedFile]);

  // Changing File must not paint the previous selection before its effect runs.
  const url = file && file !== failedFile && preview?.file === file ? preview.url : null;
  return { url, reject: () => { if (file) setFailedFile(file); } };
}
