import { registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity, type PluginMachineBridgeMethodHandler } from '../workbench/pluginBridge.js';
import { requirePluginHostRuntime } from './hostRuntime.js';
import { machinePlugin, onMachinePluginsChanged } from '../workbench/pluginRegistry.js';
import { confirmPluginAction, pluginEffectLabelKey } from './pluginConfirm.js';

const savedActions = new Map<string, PluginMachineBridgeMethodHandler>();
/** Host-owned cards reuse the exact import/export handlers, never a parallel import path. */
export async function runBlenderSaveAction(identity: PluginMachineBridgeIdentity, method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
  if (!['blender.editor.export', 'blender.putBack', 'blender.restore', 'blender.editor.dismissSave', 'blender.editor.bindChat', 'blender.editor.closeSave'].includes(method)) throw new Error('Unknown Blender save-card action.');
  const handler = savedActions.get(method);
  if (!handler) throw new Error('Blender save-card actions are unavailable.');
  const runtime = requirePluginHostRuntime();
  const lifetime = new AbortController();
  const current = () => {
    if (signal.aborted || lifetime.signal.aborted || (runtime.currentContextId && runtime.currentContextId() !== identity.contextId)
      || !machinePlugin(identity.machineId, 'cadre.3d-previewer')?.enabled
      || (['blender.editor.export', 'blender.putBack'].includes(method) && !machinePlugin(identity.machineId, 'cadre.game-design')?.enabled)
      || !runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) throw new Error('The original Blender chat or its permission changed.');
  };
  const abort = () => lifetime.abort();
  const changed = () => { try { current(); } catch { abort(); } };
  signal.addEventListener('abort', abort, { once: true });
  const offAnchors = runtime.onAnchorStateChanged?.(changed);
  const offPlugins = onMachinePluginsChanged(changed);
  try {
    current();
    const input = structuredClone(params);
    if (!runtime.pluginConfirmationsOff?.() && !await confirmPluginAction({ ...identity, nonce: crypto.randomUUID(), method, params: input, effect: 'confirm' }, { pluginName: '3D Asset Studio', effectLabel: pluginEffectLabelKey(method) }, lifetime.signal)) throw new Error('Blender action was not confirmed.');
    current();
    const answer = await handler(input, identity, { canWrite: true, takeBlob: () => undefined, registerCleanup: cleanup => {
      if (lifetime.signal.aborted) { cleanup(); return () => undefined; }
      lifetime.signal.addEventListener('abort', cleanup, { once: true });
      return () => lifetime.signal.removeEventListener('abort', cleanup);
    } });
    // A committed import receipt survives navigation and must not be reported as an uncommitted failure.
    if (method !== 'blender.putBack') current();
    return answer;
  } finally { offAnchors?.(); offPlugins(); signal.removeEventListener('abort', abort); }
}

function value<T>(answer: unknown): T {
  const reply = answer as { ok?: boolean; value?: T; error?: { message?: string } };
  if (!reply?.ok) throw new Error(reply?.error?.message ?? 'Blender operation failed.');
  return reply.value as T;
}
export function registerBlenderToolsBridge(): () => void {
  const owned = new Map<string, PluginMachineBridgeMethodHandler>();
  const disposers = ['blender.program.discover', 'blender.program.select', 'blender.program.reset', 'blender.editor.saves', 'blender.editor.bindChat', 'blender.editor.dismissSave', 'blender.editor.closeSave', 'blender.editor.storage', 'blender.editor.forgetStored', 'blender.editor.open', 'blender.editor.reopen', 'blender.editor.export', 'blender.editor.history', 'blender.editor.forget', 'blender.probe', 'blender.run', 'blender.page', 'blender.thumbnail', 'blender.discard', 'blender.cancel', 'blender.history', 'blender.restore', 'blender.forget', 'blender.storage', 'blender.forgetStored'].map(method => {
    const registration = {
      requiresWrite: true,
      effect: ['blender.program.select', 'blender.program.reset', 'blender.editor.bindChat', 'blender.editor.dismissSave', 'blender.editor.closeSave', 'blender.editor.forgetStored', 'blender.editor.open', 'blender.editor.reopen', 'blender.editor.export', 'blender.editor.forget', 'blender.probe', 'blender.run', 'blender.restore', 'blender.forget', 'blender.forgetStored'].includes(method) ? 'confirm' as const : 'read' as const,
      async handler(params, identity, context) {
        const runtime = requirePluginHostRuntime();
        if (method === 'blender.editor.open' || method === 'blender.editor.export') {
          if (!machinePlugin(identity.machineId, 'cadre.game-design')?.enabled) throw new Error('Enable Game Design for retained Blender editing.');
          const input = structuredClone(params) as Record<string, unknown>;
          let cancelled = false;
          const stop = context.registerCleanup(() => { cancelled = true; void runtime.call(identity, 'blender.cancel', {}).catch(() => undefined); });
          try {
            const model = value<{ gameId: string; path: string; version: string; things: { id: string; file: string | null; final: boolean }[] }>(await runtime.call({ ...identity, pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.assets' }, 'model.read', { path: input.path }));
            if (cancelled) throw new Error('The original Blender tab changed.');
            if (model.gameId !== input.expectedGameId || model.path !== input.path || model.version !== input.expectedVersion || !model.things.some(row => row.id === input.thing && row.file === model.path && !row.final)) throw new Error('Choose the exact non-Final game thing currently wearing this model.');
            return await runtime.call(identity, method, input);
          } finally { stop(); }
        }
        const off = ['blender.program.select', 'blender.editor.open', 'blender.editor.reopen', 'blender.editor.export', 'blender.run', 'blender.probe'].includes(method) ? context.registerCleanup(() => { void runtime.call(identity, 'blender.cancel', {}).catch(() => undefined); }) : undefined;
        try { return await runtime.call(identity, method, params ?? {}); } finally { off?.(); }
      },
    } satisfies Parameters<typeof registerMachinePluginBridgeMethod>[3];
    savedActions.set(method, registration.handler);
    owned.set(method, registration.handler);
    return registerMachinePluginBridgeMethod('cadre.3d-previewer', 'cadre.3d-previewer.editor', method, registration);
  });
  const importMethod: Parameters<typeof registerMachinePluginBridgeMethod>[3] = {
    requiresWrite: true, effect: 'confirm',
    async handler(params, identity, context) {
      if (!machinePlugin(identity.machineId, 'cadre.game-design')?.enabled) throw new Error('Enable Game Design to import the reviewed result.');
      const input = params as { id?: unknown; expectedGameId?: unknown };
      if (!input || typeof input.id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.id)
        || typeof input.expectedGameId !== 'string' || input.expectedGameId.length > 160) throw new Error('Invalid Blender import.');
      let cancelled = false;
      const off = context.registerCleanup(() => { cancelled = true; });
      const current = () => { if (cancelled) throw new Error('The original Blender tab changed.'); };
      const runtime = requirePluginHostRuntime();
      const design = { ...identity, pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.assets' };
      let upload: string | undefined;
      let attemptId: string | undefined;
      try {
        // Download once into bounded host memory, verify the exact bytes, then use the existing
        // Game Design import custody. The frame supplies neither paths nor file bytes.
        let offset = 0, size = 0, hash = '', bytes: Uint8Array | undefined;
        do {
          current();
          const page = value<{ offset: number; size: number; sha256: string; base64: string; next: number | null }>(await runtime.call(identity, 'blender.page', { id: input.id, offset }));
          current();
          if (!Number.isSafeInteger(page.size) || page.size < 1 || page.size > 4 * 1024 * 1024 || page.offset !== offset
            || !/^[a-f0-9]{64}$/.test(page.sha256) || typeof page.base64 !== 'string' || page.base64.length > 32768) throw new Error('Invalid Blender result page.');
          if (!bytes) { size = page.size; hash = page.sha256; bytes = new Uint8Array(size); }
          if (page.size !== size || page.sha256 !== hash) throw new Error('The Blender result changed.');
          const part = Uint8Array.from(atob(page.base64), c => c.charCodeAt(0));
          if (part.length !== Math.min(24576, size - offset)) throw new Error('Invalid Blender result chunk size.');
          bytes.set(part, offset); offset += part.length;
          if (page.next !== (offset < size ? offset : null)) throw new Error('Invalid Blender result continuation.');
        } while (offset < size);
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes!.slice().buffer))].map(n => n.toString(16).padStart(2, '0')).join('');
        current(); if (digest !== hash) throw new Error('Blender result integrity check failed.');
        const attempt = value<{ attemptId: string }>(await runtime.call(identity, 'blender.importing', { id: input.id, expectedGameId: input.expectedGameId }));
        attemptId = attempt.attemptId;
        current();
        upload = value<{ id: string }>(await runtime.call(design, 'catalogue.import.begin', { expectedGameId: input.expectedGameId, name: 'blender-model.glb', size })).id;
        for (let start = 0; start < size; start += 24576) {
          current();
          const base64 = btoa(String.fromCharCode(...bytes!.subarray(start, Math.min(start + 24576, size))));
          value(await runtime.call(design, 'catalogue.import.chunk', { expectedGameId: input.expectedGameId, id: upload, offset: start, base64 }));
        }
        current();
        const result = value<{ path: string; version: string }>(await runtime.call(design, 'catalogue.import.finish', { expectedGameId: input.expectedGameId, id: upload }));
        // Finish may already have committed when the originating tab closes. Preserve that
        // receipt; a late cancellation must not report a committed asset as a failed import.
        upload = undefined;
        // Native code verifies the committed asset before recording its durable import receipt.
        // A lost acknowledgement leaves a ready/uncertain result, never an automatic retry.
        try { if (!cancelled) { value(await runtime.call(identity, 'blender.imported', { id: input.id, path: result.path, version: result.version, attemptId: attempt.attemptId, expectedGameId: input.expectedGameId })); attemptId = undefined; } }
        catch { /* A committed receipt still returns; retained history explains import uncertainty. */ }
        return { ok: true, value: result };
      } finally {
        try {
          if (upload && !cancelled) { try { await runtime.call(design, 'catalogue.import.discard', { expectedGameId: input.expectedGameId, id: upload }); } catch { /* Keep checked import recovery evidence. */ } }
          if (attemptId && !cancelled) { try { await runtime.call(identity, 'blender.importEnded', { id: input.id, attemptId }); } catch { /* Remain conservatively in progress until daemon restart if acknowledgement is unavailable. */ } }
        } finally { off(); }
      }
    },
  };
  disposers.push(registerMachinePluginBridgeMethod('cadre.3d-previewer', 'cadre.3d-previewer.editor', 'blender.import', importMethod));
  const putBack = {
    requiresWrite: true, effect: 'confirm',
    async handler(params, identity, context) {
      const input = structuredClone(params) as { id?: unknown; expectedGameId?: unknown; expectedThingsVersion?: unknown; review?: unknown };
      if (!input || typeof input.id !== 'string' || typeof input.expectedGameId !== 'string'
        || !(input.expectedThingsVersion === null || (typeof input.expectedThingsVersion === 'string' && /^[a-f0-9]{64}$/.test(input.expectedThingsVersion)))) throw new Error('Inspect the current game thing before putting back Blender edits.');
      let cancelled = false;
      let bindingIntent: {id:string;settlementToken:string} | undefined;
      const off = context.registerCleanup(() => { cancelled = true; });
      try {
        const runtime = requirePluginHostRuntime();
        const history = value<{ receipts: { id: string; status: string; gameId: string; sha256: string; options: { operation: string }; report: { editor?: { thing: string; sourcePath: string; sourceVersion: string; savedVersion: string; gameId: string; chatId?: string | null }; saveEventId?: string; exportChatId?: string | null } }[] }>(await runtime.call(identity, 'blender.history', {}));
        if (cancelled) throw new Error('The original Blender tab changed.');
        const receipt = history.receipts.find(row => row.id === input.id && row.gameId === input.expectedGameId && row.status === 'ready' && row.options.operation === 'editor-export');
        const editor = receipt?.report.editor;
        if (receipt && Object.hasOwn(receipt.report, 'exportChatId') && receipt.report.exportChatId !== (identity.sessionId ?? null)) throw new Error('This save export belongs to its original chat.');
        if (!editor || editor.gameId !== input.expectedGameId || typeof editor.thing !== 'string' || typeof editor.sourcePath !== 'string' || !/^[a-f0-9]{64}$/.test(editor.sourceVersion)) throw new Error('Choose a reviewed saved-editor export for this game.');
        const review = { thing: editor.thing, sourcePath: editor.sourcePath, sourceVersion: editor.sourceVersion, savedVersion: editor.savedVersion, resultSha256: receipt!.sha256 };
        if (JSON.stringify(input.review) !== JSON.stringify(review)) throw new Error('The confirmed saved revision or result changed. Review the saved export again.');
        bindingIntent = value<{ id: string; settlementToken: string }>(await runtime.call(identity, 'blender.bindIntent', { id: input.id, expectedGameId: input.expectedGameId, expectedThingsVersion: input.expectedThingsVersion, review }));
        if (cancelled) throw new Error('The original Blender tab changed.');
        const imported = value<{ path: string; version: string }>(await importMethod.handler({ id: input.id, expectedGameId: input.expectedGameId }, identity, context));
        // Import may have committed even after navigation or before a catalogue conflict.
        // Preserve the immutable asset receipt and never retry its binding automatically.
        if (cancelled) return { ok: true, value: { ...imported, bound: false, bindError: 'The original tab changed after import. The imported asset was kept.' } };
        try {
          const bound = value<{ id: string; path: string; version: string }>(await runtime.call({ ...identity, pluginId: 'cadre.game-design', contributionId: 'cadre.game-design.assets' }, 'model.replace', {
            expectedGameId: editor.gameId, path: editor.sourcePath, expectedVersion: editor.sourceVersion,
            thing: editor.thing, expectedThingsVersion: input.expectedThingsVersion, source: imported.path, expectedSourceVersion: imported.version, blenderResultId: input.id, blenderIntentId: bindingIntent.id,
          }));
          return { ok: true, value: { ...bound, bound: true } };
        } catch (error) { return { ok: true, value: { ...imported, bound: false, bindError: error instanceof Error ? error.message : 'Game binding failed; imported asset kept.' } }; }
      } finally {
        if (bindingIntent) { try { value(await requirePluginHostRuntime().call(identity, 'blender.bindingEnded', { id: input.id, intentId: bindingIntent.id, settlementToken: bindingIntent.settlementToken })); } catch { /* Keep durable active/uncertain evidence until restart if acknowledgement was lost. */ } }
        off();
      }
    },
  } satisfies Parameters<typeof registerMachinePluginBridgeMethod>[3];
  savedActions.set('blender.putBack', putBack.handler);
  owned.set('blender.putBack', putBack.handler);
  disposers.push(registerMachinePluginBridgeMethod('cadre.3d-previewer', 'cadre.3d-previewer.editor', 'blender.putBack', putBack));
  return () => { for (const dispose of disposers) dispose(); for (const [method, handler] of owned) { if (savedActions.get(method) === handler) savedActions.delete(method); } };
}
