import { z } from "../zod.js";
import { StaticEvidenceSurface } from "../evidence/staticSurface.js";
import { EvidenceRepository } from "../evidence/storage.js";
import { EvidenceError, evidenceScopeKey } from "../evidence/schema.js";
import { reviewEvidence } from "../evidence/review.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { commonEvidenceMethods, evidenceSchemas, handleEvidenceMethod } from "./evidenceMethods.js";
import { pluginHostRuntime } from "./hostRuntime.js";
import type { StaticEvidenceHostDeps } from "./imageEvidenceHost.js";
const modelParams = z.strictObject({ model: z.string().min(1).max(4096), settings: z.string().max(16 * 1024) });
export interface ModelEvidenceBinding { token: string; resources: { path: string; sha256: string }[] }
/** Pixel/resource association is explicitly unverified: the sandbox supplied the model-view pixels. */
export function registerModelEvidenceBridge(deps: StaticEvidenceHostDeps & {
  resources(identity: PluginMachineBridgeIdentity, model: string): ModelEvidenceBinding | undefined;
}): () => void {
  const repository = new EvidenceRepository(), surfaces = new Map<string, { surface: StaticEvidenceSurface; clear(): void; current(): boolean }>();
  const disposers: (() => void)[] = [];
  const keyOf = (identity: PluginMachineBridgeIdentity) => JSON.stringify(identity);
  const get = (identity: PluginMachineBridgeIdentity) => {
    const key = keyOf(identity), prior = surfaces.get(key); if (prior?.current()) return prior;
    prior?.clear(); const initial = deps.scopeFor(identity), runtime = pluginHostRuntime();
    if (!initial || !runtime) throw new EvidenceError("unavailable", "Local model evidence custody is unavailable");
    const generation = crypto.randomUUID(); let alive = true;
    const current = () => {
      try { const scope = deps.scopeFor(identity); return alive && pluginHostRuntime() === runtime && !!scope && evidenceScopeKey(scope) === evidenceScopeKey(initial)
        && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId); } catch { return false; }
    };
    const surface = new StaticEvidenceSurface({ pluginId: identity.pluginId, contributionId: identity.contributionId!, sessionId: identity.sessionId, repository,
      access: () => current() ? { scope: initial, generation } : undefined,
      async read() { throw new EvidenceError("invalid", "Capture this model view first"); },
      reviewRecovery: saved => reviewEvidence({ title: "Review historical model evidence", description: "These are retained pixels. The viewer supplied the model/resource association; it is unverified.", confirmLabel: "Use retained evidence", pluginId: identity.pluginId, workspace: initial.workspace, text: saved.document.text, evidence: saved.evidence, current }),
    });
    const entry = { surface, current, clear() { alive = false; surface.clear(); if (surfaces.get(key) === entry) surfaces.delete(key); } }; surfaces.set(key, entry); return entry;
  };
  for (const method of commonEvidenceMethods) disposers.push(registerMachinePluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", method, {
    requiresWrite: true,
    async handler(params, identity, context) {
      const entry = get(identity); context.registerCleanup(entry.clear);
      const scope = deps.scopeFor(identity); if (!scope) throw new EvidenceError("revoked", "Model evidence access changed");
      return handleEvidenceMethod(method, evidenceSchemas[method].parse(params), identity, { surface: entry.surface, current: entry.current, scope, repository, prepare: deps.prepare });
    },
  }));
  disposers.push(registerMachinePluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", "evidence.model", {
    requiresWrite: true, inputBytesLimit: 4 * 1024 * 1024,
    async handler(params, identity, context) {
      const payload = modelParams.parse(params), entry = get(identity); context.registerCleanup(entry.clear);
      const binding = deps.resources(identity, payload.model), bytes = context.bytes;
      if (!binding || !bytes) throw new EvidenceError("invalid", "Model view resources or pixels are unavailable");
      // Bind the host-read resource hashes before decoding. A reload/resource read invalidates this lease.
      const current = () => entry.current() && deps.resources(identity, payload.model)?.token === binding.token;
      if (!current()) throw new EvidenceError("revoked", "The model changed");
      const evidence = await entry.surface.capturePayload({ bytes: new Uint8Array(bytes), source: { kind: "model-view", association: "viewer-supplied-unverified", resources: binding.resources, settings: payload.settings } }, current);
      return pluginBridgeBinaryResult(evidence.copyBytes(), { receipt: evidence.receipt, stopped: true });
    },
  }));
  const timer = setInterval(() => { for (const entry of surfaces.values()) if (!entry.current()) entry.clear(); }, 250);
  return () => { clearInterval(timer); for (const entry of surfaces.values()) entry.clear(); for (const dispose of disposers) dispose(); void repository.close(); };
}
