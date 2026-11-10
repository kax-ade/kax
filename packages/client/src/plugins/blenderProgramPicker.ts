import { registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from '../workbench/pluginBridge.js';
import { requirePluginHostRuntime } from './hostRuntime.js';
import { blenderProgramPicker } from '../tauri/blenderProgramPicker.js';

export interface BlenderProgramPicker {
  supported(): boolean;
  pick(): Promise<string | null>;
}
/** Local paths stay in the original, live local tab. Picking never executes or remembers a program. */
export function registerBlenderProgramPicker(options: {
  isLocal(identity: PluginMachineBridgeIdentity): boolean;
  subscribe(listener: () => void): () => void;
  native?: BlenderProgramPicker;
}): () => void {
  const native = options.native ?? blenderProgramPicker;
  let pending = false;
  let disposed = false;
  const disposers = ['host.blenderProgramPicker', 'host.chooseBlenderProgram'].map(method =>
    registerMachinePluginBridgeMethod('cadre.3d-previewer', 'cadre.3d-previewer.editor', method, {
      requiresWrite: true,
      effect: 'read',
      async handler(params, identity, context) {
        if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length) throw new Error('The Blender picker takes no options.');
        const runtime = requirePluginHostRuntime();
        let cancelled = false;
        const current = () => !disposed && !cancelled && identity.contextId === 'local' && native.supported()
          && options.isLocal(identity) && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId);
        if (method === 'host.blenderProgramPicker') return { ok: true, value: { available: current() } };
        if (!current() || pending) throw new Error('The native Blender chooser is unavailable.');
        const off = context.registerCleanup(() => { cancelled = true; });
        // Latch an intervening context/permission loss, even if access returns before the dialog.
        const unwatch = options.subscribe(() => { if (!current()) cancelled = true; });
        pending = true;
        try {
          const executable = await native.pick();
          if (!current()) throw new Error('The original Blender tab changed.');
          return { ok: true, value: { executable } };
        } finally { pending = false; unwatch(); off(); }
      },
    }));
  return () => { disposed = true; for (const dispose of disposers) dispose(); };
}
