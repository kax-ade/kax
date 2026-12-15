import { blenderCustody } from './blenderCustody.js';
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
      || !machinePlugin(identity.machineId, 'kax.3d-previewer')?.enabled
      || (['blender.editor.export', 'blender.putBack'].includes(method) && !machinePlugin(identity.machineId, 'kax.game-design')?.enabled)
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
          if (!machinePlugin(identity.machineId, 'kax.game-design')?.enabled) throw new Error('Enable Game Design for retained Blender editing.');
          const input = structuredClone(params) as Record<string, unknown>;
          let cancelled = false;
          const stop = context.registerCleanup(() => { cancelled = true; void runtime.call(identity, 'blender.cancel', {}).catch(() => undefined); });
          try {
            const model = value<{ gameId: string; path: string; version: string; things: { id: string; file: string | null; final: boolean }[] }>(await runtime.call({ ...identity, pluginId: 'kax.game-design', contributionId: 'kax.game-design.assets' }, 'model.read', { path: input.path }));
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
    return registerMachinePluginBridgeMethod('kax.3d-previewer', 'kax.3d-previewer.editor', method, registration);
  });
  const { importMethod, putBack } = blenderCustody<PluginMachineBridgeIdentity>(
    requirePluginHostRuntime,
    machineId => machinePlugin(machineId, 'kax.game-design')?.enabled === true,
    structuredClone,
  );
  disposers.push(registerMachinePluginBridgeMethod('kax.3d-previewer', 'kax.3d-previewer.editor', 'blender.import', importMethod));
  savedActions.set('blender.putBack', putBack.handler);
  owned.set('blender.putBack', putBack.handler);
  disposers.push(registerMachinePluginBridgeMethod('kax.3d-previewer', 'kax.3d-previewer.editor', 'blender.putBack', putBack));
  return () => { for (const dispose of disposers) dispose(); for (const [method, handler] of owned) { if (savedActions.get(method) === handler) savedActions.delete(method); } };
}
