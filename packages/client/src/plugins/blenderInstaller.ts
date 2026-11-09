import { PluginBridgeRefusal, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from '../workbench/pluginBridge.js';
import { requirePluginHostRuntime } from './hostRuntime.js';

/** Public immutable release facts; independently validated by native code before any effects. */
export const BLENDER_RELEASE = Object.freeze({
  version: '5.2.1',
  url: 'https://download.blender.org/release/Blender5.2/blender-5.2.1-macos-arm64.dmg',
  sha256: '6409e21de80994db5f4c4a34486b6fd43cea21085b912f7491c53e923acb65a3',
  downloadBytes: 346264899,
  maxExpandedBytes: 2 * 1024 * 1024 * 1024,
  destination: 'daemon-private blender-toolchains',
  action: 'download, verify, copy and version-check; do not launch or remember',
});
export const BLENDER_INSTALL_HOST_TIMEOUT_MS = 2_410_000;
const same = (a: PluginMachineBridgeIdentity, b: PluginMachineBridgeIdentity) =>
  a.machineId === b.machineId && a.contextId === b.contextId && a.workspacePath === b.workspacePath
  && a.sessionId === b.sessionId && a.instanceId === b.instanceId;

export function registerBlenderInstaller(options: {
  isLocal(identity: PluginMachineBridgeIdentity): boolean;
  subscribe(listener: () => void): () => void;
}): () => void {
  let disposed = false;
  const operations = new Map<string, { identity: PluginMachineBridgeIdentity; cancel(): Promise<boolean> }>();
  const confirmationRevokers = new Set<() => void>();
  const disposers = ['blender.program.installation', 'blender.program.install'].map(method =>
    registerMachinePluginBridgeMethod('cadre.3d-previewer', 'cadre.3d-previewer.editor', method, {
      requiresWrite: true,
      effect: method === 'blender.program.install' ? 'gesture' : 'read',
      observeConfirmation(identity, revoke) {
        const runtime = requirePluginHostRuntime();
        const check = () => { if (disposed || identity.machineId === undefined || identity.contextId !== 'local' || !options.isLocal(identity as PluginMachineBridgeIdentity)
          || !runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) revoke(); };
        confirmationRevokers.add(revoke);
        const off = options.subscribe(check); check();
        return () => { off(); confirmationRevokers.delete(revoke); };
      },
      prepare(params) {
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw new PluginBridgeRefusal('Refresh Blender installation information before confirming.');
        const input = params as Record<string, unknown>;
        if (method === 'blender.program.installation') {
          if (Object.keys(input).length) throw new PluginBridgeRefusal('Blender installation information takes no options.');
          return {};
        }
        if (Object.keys(input).length !== 1 || !(input.expectedInstall === null
          || (typeof input.expectedInstall === 'string' && /^[a-f0-9]{64}$/.test(input.expectedInstall)))) {
          throw new PluginBridgeRefusal('Refresh Blender installation information before confirming.');
        }
        // Exactly these values are shown in the host confirmation and passed to native admission.
        return { expectedInstall: input.expectedInstall, release: { ...BLENDER_RELEASE } };
      },
      async handler(params, identity, context) {
        const runtime = requirePluginHostRuntime();
        let cancelled = false;
        const current = () => !disposed && !cancelled && identity.contextId === 'local' && options.isLocal(identity)
          && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId);
        if (!current()) throw new PluginBridgeRefusal('Private Blender installation requires the original local owner workspace.');
        if (method === 'blender.program.install' && [...operations.values()].some(op => same(op.identity, identity))) throw new PluginBridgeRefusal('Wait for this tab’s current installation and cleanup to finish.');
        const operationId = method === 'blender.program.install' ? crypto.randomUUID() : undefined;
        let cancellationDelivery: Promise<boolean> | undefined;
        const cancel = (): Promise<boolean> => {
          cancelled = true;
          if (!operationId) return Promise.resolve(false);
          // Revocation is latched; unsuccessful delivery may still be retried by explicit Cancel.
          cancellationDelivery ??= runtime.call(identity, 'blender.program.cancelInstall', { operationId })
            .then(raw => { const reply = raw as { ok?: boolean; value?: { cancelled?: boolean } }; return reply?.ok === true && reply.value?.cancelled === true; })
            .catch(() => false).finally(() => { cancellationDelivery = undefined; });
          return cancellationDelivery;
        };
        const off = context.registerCleanup(() => { void cancel(); });
        const unwatch = options.subscribe(() => { if (!current()) void cancel(); });
        if (operationId) operations.set(operationId, { identity, cancel });
        try {
          if (!current()) throw new PluginBridgeRefusal('The original Blender installation tab changed.');
          const progressOperation = operationId ?? [...operations].find(([, operation]) => same(operation.identity, identity))?.[0];
          const result = await runtime.call(identity, method, progressOperation ? { ...params as object, operationId: progressOperation } : params);
          if (!current()) throw new PluginBridgeRefusal('The original tab changed. Installation may have committed; inspect its information before retrying.');
          return result;
        } catch (error) { void cancel(); throw error; }
        finally { unwatch(); off(); if (operationId) operations.delete(operationId); }
      },
    }));
  disposers.push(registerMachinePluginBridgeMethod('cadre.3d-previewer', 'cadre.3d-previewer.editor', 'host.cancelBlenderInstall', {
    effect: 'read',
    async handler(params, identity) {
      if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length) throw new PluginBridgeRefusal('Blender installation cancellation takes no options.');
      const owned = [...operations.values()].filter(operation => same(operation.identity, identity));
      const acknowledgements = await Promise.all(owned.map(operation => operation.cancel()));
      return { ok: true, value: { cancelled: acknowledgements.some(Boolean) } };
    },
  }));
  return () => { disposed = true; for (const revoke of confirmationRevokers) revoke(); for (const operation of operations.values()) void operation.cancel(); for (const off of disposers) off(); };
}
