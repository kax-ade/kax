import { saveStudioExport } from "../platform/studio-export.js";
import { registerMachinePluginBridgeMethod, pluginBridgeBinaryResult, type PluginMachineBridgeIdentity } from '../workbench/pluginBridge.js';
import { pluginScopeKey } from '../workbench/pluginContext.js';
import { beginPluginSave, finishPluginSave } from '../workbench/pluginSaves.js';
import { requirePluginHostRuntime } from './hostRuntime.js';
import { DownloadToken } from './assetStudioContract.js';
import { readAsepriteDraft } from './asepriteDrafts.js';

const LIMIT = 160 * 1024 * 1024, CHUNK = 8 * 1024 * 1024, BUDGET = 320 * 1024 * 1024;
type Draft = { bytes: Uint8Array; name: string; path: string; workspace: string; fingerprint: string | null; changed: boolean };
const recovered = new Map<string, Draft>();
const recoveredLatest = new Map<string, string>();
let database: Promise<IDBDatabase> | undefined;
const scope = (identity: PluginMachineBridgeIdentity) => pluginScopeKey(identity);
const draftKey = (identity: PluginMachineBridgeIdentity, path: string, workspace: string) => JSON.stringify([scope(identity), identity.machineId, identity.sessionId, workspace, path]);
function db(): Promise<IDBDatabase> {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('cadre.asset-studio.documents', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('drafts');
    req.onsuccess = () => { req.result.onversionchange = () => { req.result.close(); database = undefined; }; resolve(req.result); };
    req.onerror = () => { database = undefined; reject(req.error); };
    req.onblocked = () => { database = undefined; reject(new Error('Draft storage is busy.')); };
  });
}
async function draftStore(key: string, draft?: Draft, pointer?: string): Promise<Draft | undefined> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const tx = database.transaction('drafts', draft ? 'readwrite' : 'readonly'), store = tx.objectStore('drafts');
    const req = draft ? store.put(draft, key) : store.get(key);
    if (draft && pointer) store.put({ key }, pointer);
    tx.oncomplete = () => resolve(draft ?? req.result); tx.onabort = tx.onerror = () => reject(tx.error ?? req.error);
  });
}
function object(raw: unknown): Record<string, unknown> { if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid Studio parameters.'); return raw as Record<string, unknown>; }
function string(raw: unknown): string { if (typeof raw !== 'string' || !raw || raw.length > 2048 || raw.includes('\0')) throw new Error('Invalid Studio identifier.'); return raw; }
export function registerStudioWorkspaceBridge(): () => void {
  const disposers: (() => void)[] = [];
  type Transfer = { controller: AbortController; bytes: Uint8Array; offset: number; total: number; meta: Record<string, unknown>; scope: string; timer: ReturnType<typeof setTimeout>; finish?: (ok: boolean) => void };
  const transfers = new Map<string, Transfer>(); let reserved = 0;
  function drop(id: string, ok = false) { const item = transfers.get(id); if (!item) return; transfers.delete(id); reserved -= item.total; clearTimeout(item.timer); item.controller.abort(); item.finish?.(ok); }
  function allocate(id: string, identity: PluginMachineBridgeIdentity, total: number, meta: Record<string, unknown>, bytes?: Uint8Array): Transfer {
    if (!Number.isSafeInteger(total) || total < 1 || total > LIMIT || reserved + total > BUDGET || transfers.has(id)) throw new Error('Studio transfer memory budget exceeded.');
    const result = { controller: new AbortController(), bytes: bytes ?? new Uint8Array(total), offset: 0, total, meta, scope: scope(identity), timer: setTimeout(() => drop(id), 600_000) };
    transfers.set(id, result); reserved += total; return result;
  }
  function own(id: string, identity: PluginMachineBridgeIdentity): Transfer { const item = transfers.get(id); if (!item || item.scope !== scope(identity)) throw new Error('Transfer expired.'); return item; }
  const register = (method: string, options: Parameters<typeof registerMachinePluginBridgeMethod>[3]) => disposers.push(registerMachinePluginBridgeMethod('cadre.asset-studio', 'cadre.asset-studio.editor', method, options));
  register('host.appearance', { handler: () => ({ dark: document.documentElement.classList.contains('dark') }) });
  register('host.bytes.put', { inputBytesLimit: CHUNK, retainOnReload: true, handler: async (raw, identity, context) => {
    const p = object(raw), id = `${scope(identity)}:${string(p.id)}`, bytes = context.bytes;
    if (!bytes?.length || bytes.length > CHUNK || typeof p.kind !== 'string' || !['draft', 'stage', 'export'].includes(p.kind)) throw new Error('Invalid Studio transfer.');
    if (p.kind === 'stage' && !context.canWrite) throw new Error('This workspace is read-only.');
    let transfer = transfers.get(id);
    if (!transfer) {
      if (p.offset !== 0) throw new Error('Transfer does not start at zero.');
      // Mark the newest edit before admission, so a refused allocation cannot be cleared by an older save.
      const save = p.kind === 'draft' ? beginPluginSave(identity, context.registerCleanup) : undefined;
      // `allocate` refuses anything but a safe positive integer, so the cast only names what it checks.
      try { transfer = allocate(id, identity, p.total as number, p); }
      catch (error) { if (save) finishPluginSave(identity, save, false); throw error; }
      if (save) transfer.finish = ok => finishPluginSave(identity, save, ok);
    }
    try {
      if (p.offset !== transfer.offset || p.total !== transfer.total || p.kind !== transfer.meta.kind || transfer.offset + bytes.length > transfer.total) throw new Error('Out-of-order Studio transfer.');
      transfer.bytes.set(bytes, transfer.offset); transfer.offset += bytes.length;
      if (transfer.offset !== transfer.total) return { received: transfer.offset };
      const meta = transfer.meta;
      if (meta.kind === 'draft') {
        const draft: Draft = { bytes: transfer.bytes, name: string(meta.name), path: string(meta.path), workspace: string(meta.workspace), fingerprint: typeof meta.fingerprint === 'string' ? meta.fingerprint : null, changed: meta.changed !== false };
        const key = draftKey(identity, draft.path, draft.workspace), pointer = `last:${scope(identity)}:${draft.workspace}`; recovered.set(key, draft); recoveredLatest.set(pointer, key);
        await draftStore(key, draft, pointer); if (recovered.get(key) === draft) { recovered.delete(key); if (recoveredLatest.get(pointer) === key) recoveredLatest.delete(pointer); }
        drop(id, true); return { saved: true };
      }
      if (meta.kind === 'export') {
        const name = string(meta.name), mime = string(meta.mime);
        // eslint-disable-next-line no-control-regex -- a control character, matched on purpose
        if (/[\\/:\x00-\x1f]/.test(name) || !/\.(png|jpe?g|webp|gif|ase|aseprite|json|zip)$/i.test(name)) throw new Error('Invalid export filename.');
        const result = await saveStudioExport(name, mime, transfer.bytes); drop(id, result.saved); return result;
      }
      const stage = requirePluginHostRuntime().stage; if (!stage) throw new Error('File staging is unavailable.');
      const path = await stage(identity, transfer.bytes, transfer.controller.signal); if (!transfers.has(id)) throw new Error('Transfer cancelled.'); drop(id, true); return { stagedPath: path };
    } catch (error) { drop(id); return { error: error instanceof Error ? error.message : 'Transfer failed; your source is unchanged.' }; }
  } });
  register('host.bytes.cancel', { handler: (raw, identity) => {
    const p = object(raw), id = `${scope(identity)}:${string(p.id)}`, transfer = transfers.get(id);
    if (transfer?.meta.kind === 'draft') throw new Error('Accepted drafts cannot be cancelled.');
    drop(id); return { cancelled: true };
  } });
  register('host.draft.clear', { retainOnReload: true, handler: async (raw, identity, context) => {
    const p = object(raw), path = string(p.path), workspace = string(p.workspace), key = draftKey(identity, path, workspace), pointer = `last:${scope(identity)}:${workspace}`;
    const draft: Draft = { bytes: new Uint8Array(0), name: path, path, workspace, fingerprint: null, changed: false };
    const save = beginPluginSave(identity, context.registerCleanup);
    recovered.set(key, draft); recoveredLatest.set(pointer, key);
    try { await draftStore(key, draft, pointer); if (recovered.get(key) === draft) { recovered.delete(key); if (recoveredLatest.get(pointer) === key) recoveredLatest.delete(pointer); } finishPluginSave(identity, save, true); return { cleared: true }; }
    catch (error) { finishPluginSave(identity, save, false); throw error; }
  } });
  register('host.bytes.open', { handler: async (raw, identity) => {
    const p = object(raw); let bytes: Uint8Array, metadata: Record<string, unknown>;
    if (p.kind === 'latest') {
      const pointerKey = `last:${scope(identity)}:${string(p.workspace)}`;
      const pointer = recoveredLatest.has(pointerKey) ? { key: recoveredLatest.get(pointerKey)! } : await draftStore(pointerKey) as unknown as { key: string } | undefined;
      const draft = pointer ? recovered.get(pointer.key) ?? await draftStore(pointer.key) : undefined;
      if (!draft || !draft.bytes.length) return { empty: true, path: draft?.path };
      bytes = draft.bytes; const { bytes: _, ...rest } = draft; metadata = rest;
    } else if (p.kind === 'draft') {
      const path = string(p.path), workspace = string(p.workspace), key = draftKey(identity, path, workspace);
      const draft = recovered.get(key) ?? await draftStore(key);
      if (!draft || !draft.bytes.length) return { empty: true, path: draft?.path };
      bytes = draft.bytes; const { bytes: _, ...rest } = draft; metadata = rest;
    } else if (p.kind === 'legacy') {
      const draft = await readAsepriteDraft(identity, async () => {
        const { getService, IDialogService } = await import('@codingame/monaco-vscode-api');
        const dialog = await getService(IDialogService);
        return (await dialog.confirm({ type: 'question', message: 'Recover the legacy Pixel Studio draft into this connection?', detail: 'Older drafts have no connection identity. The original draft will be retained.', primaryButton: 'Recover copy' })).confirmed;
      }, true);
      if (!draft) return { empty: true }; bytes = draft.bytes; metadata = { name: draft.name };
    } else {
      const token = DownloadToken.parse(p.token);
      // Reserve before the asynchronous download, without allocating a second full buffer.
      const id = crypto.randomUUID(), transfer = allocate(id, identity, token.byteLength, {}, new Uint8Array(0));
      try {
        const result = await requirePluginHostRuntime().download(identity, token);
        if (!transfers.has(id) || result.bytes.byteLength !== token.byteLength) throw new Error('Incomplete or expired document download.');
        transfer.bytes = result.bytes;
        return { id, size: transfer.total, mime: result.mime, name: result.filename };
      } catch (error) { drop(id); throw error; }
    }
    const id = crypto.randomUUID(), transfer = allocate(id, identity, bytes.byteLength, {}, bytes);
    return { id, size: transfer.total, ...metadata };
  } });
  register('host.bytes.read', { handler: (raw, identity) => {
    const p = object(raw), transfer = own(string(p.id), identity), offset = p.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= transfer.total) throw new Error('Invalid read offset.');
    return pluginBridgeBinaryResult(transfer.bytes.slice(offset, offset + CHUNK));
  } });
  register('host.bytes.close', { handler: (raw, identity) => { const p = object(raw), id = string(p.id); own(id, identity); drop(id, true); return { closed: true }; } });
  return () => { for (const dispose of disposers) dispose(); for (const id of transfers.keys()) drop(id); };
}
