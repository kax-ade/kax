/**
 * Save bytes through the browser's own download path. Used only where no native dialog exists
 * (the web build); the desktop app streams through `studio_export_*` instead. Browsers cannot say
 * whether the user accepted or the browser blocked the download, so `confirmed` is always false.
 */
export async function saveBrowserDownload(name: string, mimeType: string, bytes: Uint8Array): Promise<{ saved: boolean; confirmed: boolean }> {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  try { anchor.click(); } finally {
    anchor.remove();
    // Let the browser begin reading before releasing the bytes (especially Firefox).
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return { saved: true, confirmed: false };
}
