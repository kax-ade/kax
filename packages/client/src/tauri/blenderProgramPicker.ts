import { hasTauriBridge } from '../store/credentials.js';

/** Lexical conversion only. The daemon probes and validates after a separate confirmation. */
export function blenderExecutablePath(picked: unknown): string | null {
  if (typeof picked !== 'string' || !picked.startsWith('/') || picked.includes('\0') || picked.length >= 4000) return null;
  const path = picked.replace(/\/+$/, '');
  if (path.toLowerCase().endsWith('.app')) return `${path}/Contents/MacOS/Blender`;
  return path.endsWith('/Blender') ? path : null;
}
export const blenderProgramPicker = {
  supported: () => hasTauriBridge() && typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform),
  async pick(): Promise<string | null> {
    if (!this.supported()) return null;
    const { invoke } = await import('@tauri-apps/api/core');
    return blenderExecutablePath(await invoke<unknown>('pick_blender_program'));
  },
};
