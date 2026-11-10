import { hasTauriBridge } from '../store/credentials.js';
import { saveBrowserDownload } from './browser-download.js';
export async function saveStudioExport(name: string, mime: string, bytes: Uint8Array, options?: { stillAuthorized(): boolean }): Promise<{ saved: boolean; confirmed: boolean }> {
  const current = () => options?.stillAuthorized() !== false;
  const cancelled = { saved: false, confirmed: false };
  if (!current()) return cancelled;
  if (!hasTauriBridge()) return saveBrowserDownload(name, mime, bytes);
  const { invoke } = await import('@tauri-apps/api/core');
  if (!current()) return cancelled;
  const id = await invoke<string | null>('studio_export_begin', { name, total: bytes.length });
  if (!id) return { saved: false, confirmed: false };
  try {
    // The dialog may remain open after a frame closes or permission changes.
    // Check before sending bytes; finally removes an unused temporary file.
    if (!current()) return cancelled;
    let saved = false;
    for (let offset = 0; offset < bytes.length; offset += 8 * 1024 * 1024) {
      if (!current()) return cancelled;
      saved = await invoke<boolean>('studio_export_chunk', { id, offset, bytes: Array.from(bytes.subarray(offset, offset + 8 * 1024 * 1024)) });
    }
    return { saved, confirmed: saved };
  } finally { await invoke('studio_export_cancel', { id }).catch(() => {}); }
}
