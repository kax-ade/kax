import { hasTauriBridge } from '../store/credentials.js';
import { saveBrowserDownload } from './browser-download.js';
export async function saveStudioExport(name: string, mime: string, bytes: Uint8Array): Promise<{ saved: boolean; confirmed: boolean }> {
  if (!hasTauriBridge()) return saveBrowserDownload(name, mime, bytes);
  const { invoke } = await import('@tauri-apps/api/core');
  const id = await invoke<string | null>('studio_export_begin', { name, total: bytes.length });
  if (!id) return { saved: false, confirmed: false };
  try {
    let saved = false;
    for (let offset = 0; offset < bytes.length; offset += 8 * 1024 * 1024) saved = await invoke<boolean>('studio_export_chunk', { id, offset, bytes: Array.from(bytes.subarray(offset, offset + 8 * 1024 * 1024)) });
    return { saved, confirmed: saved };
  } finally { await invoke('studio_export_cancel', { id }).catch(() => {}); }
}
