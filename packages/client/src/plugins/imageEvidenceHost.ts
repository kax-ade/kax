import { SpotEvidenceView } from "@cadre/game-preview-plugin/evidence";
import { installImageEvidenceFactory } from "../workbench/imageEvidence.js";
import { StaticEvidenceSurface } from "../evidence/staticSurface.js";
import { EvidenceRepository } from "../evidence/storage.js";
import { EvidenceError, evidenceScopeKey, type EvidenceScope } from "../evidence/schema.js";
import { reviewEvidence } from "../evidence/review.js";
import { isPluginBridgeBinaryResult, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { commonEvidenceMethods, evidenceSchemas, handleEvidenceMethod } from "./evidenceMethods.js";
import { pluginTargetWritable, type PluginWriteState } from "./hostInstall.js";
import { isUnderRoot, normalize } from "../fs/sandbox.js";
import type { EvidenceDraft } from "../evidence/controller.js";
export interface StaticEvidenceHostDeps {
  store: { getState(): PluginWriteState };
  scopeFor(identity: PluginMachineBridgeIdentity): EvidenceScope | undefined;
  prepare(identity: PluginMachineBridgeIdentity, draft: EvidenceDraft, current: () => boolean): Promise<unknown>;
}
/** Image pane owns the displayed bytes; a frame cannot choose image metadata or a machine path. */
export function registerImageEvidenceHost(deps: StaticEvidenceHostDeps): () => void {
  const repository = new EvidenceRepository(), cleanups = new Set<() => void>();
  const uninstall = installImageEvidenceFactory((host, image, loaded) => {
    if (image.source.kind !== "file" || !loaded.bytes || !["image/png", "image/jpeg", "image/webp"].includes(loaded.mime)) return;
    const source = image.source, state = deps.store.getState();
    const workspaces = [...state.sessions.values()].filter(s => s.machineId === source.machineId).map(s => s.cwd);
    // A pane without a chat may still refer to an explicitly imported local project.
    for (const project of state.projects?.values() ?? []) if (project.machineId === source.machineId) workspaces.push(project.path);
    const workspace = workspaces.map(normalize).filter(root => normalize(source.path) !== root && isUnderRoot(root, source.path)).sort((a, b) => b.length - a.length)[0];
    if (!workspace) return;
    const identity: PluginMachineBridgeIdentity = { pluginId: "cadre.image-viewer", contributionId: "cadre.image-viewer.editor", instanceId: crypto.randomUUID(), machineId: source.machineId, workspacePath: workspace, contextId: state.active.contextId };
    let initial: EvidenceScope | undefined;
    try { initial = deps.scopeFor(identity); } catch { return; }
    if (!initial || !pluginTargetWritable(state, identity)) return;
    const scope = initial, generation = crypto.randomUUID(); let disposed = false;
    const current = () => {
      try { const latest = deps.scopeFor(identity); return !disposed && !!latest && evidenceScopeKey(latest) === evidenceScopeKey(scope) && pluginTargetWritable(deps.store.getState(), identity); } catch { return false; }
    };
    const surface = new StaticEvidenceSurface({ pluginId: identity.pluginId, contributionId: identity.contributionId!, repository,
      access: () => current() ? { scope, generation } : undefined,
      async read() {
        if (!current()) throw new EvidenceError("revoked", "Image evidence authorization changed");
        const bytes = new Uint8Array(loaded.bytes!);
        const revision = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), n => n.toString(16).padStart(2, "0")).join("");
        return { bytes, source: { kind: "image", path: normalize(source.path).slice(workspace.length + 1), revision } };
      },
      reviewRecovery: saved => reviewEvidence({ title: "Reopen saved image evidence", description: "These are historical retained pixels. Source files may have changed.", confirmLabel: "Reopen evidence", pluginId: identity.pluginId, workspace, text: saved.document.text, evidence: saved.evidence, current }),
    });
    let style: HTMLStyleElement | undefined;
    let view: SpotEvidenceView | undefined;
    const preparing = host.ownerDocument.createElement("span");
    preparing.textContent = "Preparing image evidence…";
    host.append(preparing);
    let timer: ReturnType<typeof setInterval> | undefined;
    let disposeView: (() => void) | undefined;
    void import("@cadre/game-preview-plugin/evidence.css?inline").then(({ default: evidenceStyle }) => {
      if (disposed || !current()) return;
      preparing.remove();
      style = host.ownerDocument.createElement("style"); style.textContent = evidenceStyle; host.append(style);
      const evidenceView = new SpotEvidenceView(host, { async call(method, params) {
        if (!current()) throw new EvidenceError("revoked", "Image evidence authorization changed");
        if (method === "evidence.capture" || method === "evidence.comment") {
          evidenceSchemas[method].parse(params); const sealed = await surface.capture();
          return { receipt: sealed.receipt, bytes: sealed.copyBytes().buffer, stopped: true };
        }
        if (!commonEvidenceMethods.includes(method as keyof typeof evidenceSchemas)) throw new EvidenceError("invalid", "Unsupported image evidence action");
        const name = method as keyof typeof evidenceSchemas;
        const result = await handleEvidenceMethod(name, evidenceSchemas[name].parse(params), identity, { surface, current, scope, repository, prepare: deps.prepare });
        return isPluginBridgeBinaryResult(result) ? { ...result.metadata, bytes: result.bytes.buffer } : result;
      } }, "image");
      view = evidenceView;
      evidenceView.setAvailable(true, true);
      timer = setInterval(() => { if (!current()) { surface.clear(); evidenceView.setAvailable(false, false, "Image evidence access is unavailable."); } }, 250);
      disposeView = () => { clearInterval(timer); evidenceView.dispose(); evidenceView.root.remove(); };
    }).catch(error => {
      if (disposed) return;
      console.error("[cadre] could not load image evidence styles", error);
      preparing.textContent = "Image evidence styles could not load.";
    });
    const dispose = () => { if (disposed) return; disposed = true; clearInterval(timer); disposeView?.(); preparing.remove(); style?.remove(); surface.clear(); cleanups.delete(dispose); };
    cleanups.add(dispose); return dispose;
  });
  return () => { uninstall(); for (const dispose of cleanups) dispose(); void repository.close(); };
}
