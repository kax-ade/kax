import { hasTauriBridge } from "../store/credentials.js";

/** Save bytes on the viewer's computer. Only the native dialog can choose a desktop path. */
export async function saveAsepriteExport(name: string, mimeType: string, bytes: Uint8Array): Promise<{ saved: boolean; confirmed: boolean }> {
  if (hasTauriBridge()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const saved = await invoke<boolean>("save_aseprite_export", { suggestedName: name, contents: Array.from(bytes) });
    return { saved, confirmed: saved };
  }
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
  // Browsers cannot confirm whether the user accepted or the browser blocked the download.
  return { saved: true, confirmed: false };
}
