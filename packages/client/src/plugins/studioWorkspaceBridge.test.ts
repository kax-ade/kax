import { afterEach, expect, it, vi } from 'vitest';
import { registerStudioWorkspaceBridge } from './studioWorkspaceBridge.js';
import { pluginSaveDirty, discardPluginSave } from '../workbench/pluginSaves.js';
const { handlers, download } = vi.hoisted(() => ({ handlers: new Map<string, any>(), download: vi.fn() }));
vi.mock('../workbench/pluginBridge.js', () => ({
  registerMachinePluginBridgeMethod: (_plugin: string, _contribution: string, method: string, options: any) => { handlers.set(method, options.handler); return () => handlers.delete(method); },
  pluginBridgeBinaryResult: (bytes: Uint8Array) => ({ bytes }),
}));
vi.mock('./hostRuntime.js', () => ({ requirePluginHostRuntime: () => ({ download }) }));
const identity = { machineId: 'm', sessionId: 's', pluginId: 'cadre.asset-studio', contributionId: 'cadre.asset-studio.editor', instanceId: 'frame' };
const context = { canWrite: true, bytes: new Uint8Array([1]), registerCleanup: () => () => {} };
let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); discardPluginSave(identity); vi.unstubAllGlobals(); vi.clearAllMocks(); });
const run = (method: string, params: object, ctx = context) => handlers.get(method)(params, identity, ctx);
function unavailableStorage() {
  vi.stubGlobal('indexedDB', { open: () => { const request: any = { error: new Error('Storage full') }; queueMicrotask(() => request.onerror()); return request; } });
}
it('keeps a new failed draft and its latest pointer recoverable without IndexedDB', async () => {
  unavailableStorage(); dispose = registerStudioWorkspaceBridge();
  expect(await run('host.bytes.put', { id: 'draft', offset: 0, total: 1, kind: 'draft', workspace: '/recovery', path: 'new.png', name: 'new.png' })).toEqual({ error: 'Storage full' });
  expect(pluginSaveDirty(identity)).toBe(true);
  const opened = await run('host.bytes.open', { kind: 'latest', workspace: '/recovery' });
  expect(opened.path).toBe('new.png');
  expect((await run('host.bytes.read', { id: opened.id, offset: 0 })).bytes).toEqual(new Uint8Array([1]));
});
it('a rejected newest allocation keeps the close guard dirty when older transfers finish', async () => {
  unavailableStorage(); dispose = registerStudioWorkspaceBridge();
  await run('host.bytes.put', { id: 'older', offset: 0, total: 1, kind: 'draft', workspace: '/guard', path: 'old.png', name: 'old.png' });
  await expect(run('host.bytes.put', { id: 'newest', offset: 0, total: 161 * 1024 * 1024, kind: 'draft' })).rejects.toThrow('budget');
  expect(pluginSaveDirty(identity)).toBe(true);
});
it('reserves concurrent download memory before any download can resolve and releases failed reservations', async () => {
  dispose = registerStudioWorkspaceBridge();
  let reject!: (reason: Error) => void;
  download.mockImplementation(() => new Promise((_resolve, no) => { reject = no; }));
  const token = { token: 'a'.repeat(32), filename: 'large.aseprite', mime: 'application/octet-stream', byteLength: 160 * 1024 * 1024, expiresAt: new Date().toISOString() };
  const one = run('host.bytes.open', { token }); void one.catch(() => {});
  const firstReject = reject;
  const two = run('host.bytes.open', { token }); void two.catch(() => {});
  await expect(run('host.bytes.open', { token })).rejects.toThrow('budget');
  expect(download).toHaveBeenCalledTimes(2);
  firstReject(new Error('Disconnected')); reject(new Error('Disconnected'));
  await expect(one).rejects.toThrow('Disconnected'); await expect(two).rejects.toThrow('Disconnected');
  download.mockResolvedValue({ bytes: new Uint8Array([7]), mime: 'image/png', filename: 'tiny.png' });
  expect((await run('host.bytes.open', { token: { ...token, byteLength: 1 } })).size).toBe(1);
});
it('refuses incomplete streams and workspace staging from read-only sessions', async () => {
  dispose = registerStudioWorkspaceBridge();
  await expect(run('host.bytes.put', { id: 'readonly', offset: 0, total: 1, kind: 'stage' }, { ...context, canWrite: false })).rejects.toThrow('read-only');
  await run('host.bytes.put', { id: 'gap', offset: 0, total: 3, kind: 'draft' });
  expect(await run('host.bytes.put', { id: 'gap', offset: 2, total: 3, kind: 'draft' })).toEqual({ error: 'Out-of-order Studio transfer.' });
  expect(pluginSaveDirty(identity)).toBe(true);
});
it('an explicit discard remains discarded in recovery when the replacement is preview-only', async () => {
  unavailableStorage(); dispose = registerStudioWorkspaceBridge();
  await run('host.bytes.put', { id: 'preview', offset: 0, total: 1, kind: 'draft', workspace: '/preview', path: 'changed.webp', name: 'changed.webp' });
  await expect(run('host.draft.clear', { workspace: '/preview', path: 'changed.webp' })).rejects.toThrow('Storage full');
  expect(await run('host.bytes.open', { kind: 'draft', workspace: '/preview', path: 'changed.webp' })).toEqual({ empty: true, path: 'changed.webp' });
  expect(await run('host.bytes.open', { kind: 'latest', workspace: '/preview' })).toEqual({ empty: true, path: 'changed.webp' });
});
