import { type EvidenceAccess } from "./controller.js";
import { EvidenceSurface } from "./surface.js";
import { evidenceDimensions, renderEvidenceDerivative } from "./browserImage.js";
import { SealedEvidence, type ImageHeader } from "./image.js";
import { EvidenceHistory } from "./history.js";
import { EvidenceError, evidenceScopeKey, EVIDENCE_LIMITS, type EvidenceDocument, type EvidenceReceipt } from "./schema.js";
import type { EvidenceNativeCalls } from "./nativeCalls.js";
import type { EvidenceRepository, LoadedEvidence } from "./storage.js";

export interface NativeSurfaceBinding {
  runId: string; revision: string; entry: string; startedAt: number;
  calls: EvidenceNativeCalls;
}
export interface NativeSurfaceDeps {
  pluginId: string; contributionId: string; sessionId?: string; surfaceId: string;
  access(): EvidenceAccess | undefined;
  binding(): NativeSurfaceBinding | undefined;
  capture(runId: string): Promise<unknown>;
  /** Must resolve only after daemon stop and native detach are both confirmed. */
  stop(runId: string): Promise<void>;
  confirmStop(): Promise<boolean>;
  reviewRecovery(loaded: LoadedEvidence): Promise<boolean>;
  repository: Pick<EvidenceRepository, "save" | "load" | "delete" | "list">;
  history: EvidenceHistory;
  decode?: (bytes: Uint8Array, mime: ImageHeader["mime"]) => Promise<{ width: number; height: number }>;
  thumbnail?: (source: SealedEvidence) => Promise<SealedEvidence>;
  now?: () => number; elapsed?: () => number;
}

/** Host-only native provenance and lifecycle. Sandboxed callers receive opaque receipt IDs. */
export class NativeEvidenceSurface extends EvidenceSurface {
  #recording = false;
  #runId?: string;
  #samplePending = false;
  #recordingEpoch = 0;
  #freezePending = false;
  #uncertain?: { runId: string; evidence: SealedEvidence };
  #historyProblem?: string;
  constructor(protected override readonly deps: NativeSurfaceDeps) { super(deps); }
  private binding(): NativeSurfaceBinding {
    const binding = this.deps.binding();
    if (!binding) throw new EvidenceError("unavailable", "The native game is unavailable");
    return binding;
  }
  private checkBinding(binding: NativeSurfaceBinding): void {
    const now = this.binding();
    if (now.calls !== binding.calls || now.runId !== binding.runId || now.revision !== binding.revision || now.entry !== binding.entry) throw new EvidenceError("revoked", "The native run changed");
  }
  private async take(lease: EvidenceAccess, binding: NativeSurfaceBinding): Promise<SealedEvidence> {
    this.check(lease); this.checkBinding(binding);
    const answer = await this.deps.capture(binding.runId) as { mime?: unknown; base64?: unknown; width?: unknown; height?: unknown };
    this.check(lease); this.checkBinding(binding);
    if (!answer || answer.mime !== "image/png" || typeof answer.base64 !== "string" || answer.base64.length > 5_592_408
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(answer.base64)) throw new EvidenceError("invalid", "Invalid native evidence snapshot");
    const bytes = Uint8Array.from(atob(answer.base64), c => c.charCodeAt(0));
    if (bytes.length > EVIDENCE_LIMITS.imageBytes) throw new EvidenceError("invalid", "Native evidence byte limit exceeded");
    const capturedAt = (this.deps.now ?? Date.now)();
    const elapsedMs = Math.max(0, (this.deps.elapsed ?? (() => performance.now()))() - binding.startedAt);
    const metadata: Omit<EvidenceReceipt, "image"> = {
      version: 1, id: crypto.randomUUID(), scope: lease.scope, pluginId: this.deps.pluginId,
      contributionId: this.deps.contributionId, frameGeneration: lease.generation,
      ...(this.deps.sessionId ? { sessionId: this.deps.sessionId } : {}), capturedAt, elapsedMs,
      source: { kind: "native-game", runId: binding.runId, revision: binding.revision, entry: binding.entry }, representation: "original",
    };
    const sealed = await SealedEvidence.seal(metadata, bytes, this.deps.decode ?? evidenceDimensions);
    this.check(lease); this.checkBinding(binding);
    if (sealed.receipt.image.width !== answer.width || sealed.receipt.image.height !== answer.height) throw new EvidenceError("invalid", "Native evidence dimensions differ");
    return sealed;
  }
  async capture(): Promise<SealedEvidence> {
    const lease = this.lease(), binding = this.binding();
    if (this.#freezePending || this.#uncertain) throw new EvidenceError("busy", "Resolve the pending stop before capturing");
    const evidence = await binding.calls.user(() => this.take(lease, binding));
    this.check(lease); this.remember(evidence); return evidence;
  }
  /** Capture failure leaves the run alive. Stop failure retains the exact still and uncertainty. */
  async comment(): Promise<{ cancelled?: true; evidence?: SealedEvidence; stopped?: boolean; problem?: string }> {
    const lease = this.lease(), binding = this.binding();
    if (this.#freezePending || this.#uncertain) throw new EvidenceError("busy", "Resolve the pending stop first");
    this.#freezePending = true;
    try {
      if (!await this.deps.confirmStop()) return { cancelled: true };
      this.check(lease); this.checkBinding(binding);
      const evidence = await binding.calls.user(() => this.take(lease, binding));
      this.check(lease); this.remember(evidence);
      this.record(false); binding.calls.invalidate();
      this.#uncertain = { runId: binding.runId, evidence };
      return await this.retryStop();
    } finally { this.#freezePending = false; }
  }
  async retryStop(): Promise<{ evidence: SealedEvidence; stopped: boolean; problem?: string }> {
    const lease = this.lease(), pending = this.#uncertain;
    if (!pending) throw new EvidenceError("invalid", "There is no uncertain stop");
    try {
      await this.deps.stop(pending.runId); this.check(lease);
      if (this.#uncertain !== pending) throw new EvidenceError("revoked", "The pending still changed");
      this.remember(pending.evidence);
      this.#uncertain = undefined;
      return { evidence: pending.evidence, stopped: true };
    } catch (error) {
      this.check(lease);
      if (this.#uncertain !== pending) throw new EvidenceError("revoked", "The pending still changed");
      this.remember(pending.evidence);
      return { evidence: pending.evidence, stopped: false, problem: error instanceof Error ? error.message : "Stop could not be confirmed" };
    }
  }
  record(enabled: boolean): void {
    const lease = this.lease();
    this.#recording = false; this.#recordingEpoch++;
    if (enabled) {
      const binding = this.binding();
      if (this.#uncertain) throw new EvidenceError("busy", "Stop is unconfirmed");
      this.deps.history.activate(this.deps.surfaceId, lease.generation, evidenceScopeKey(lease.scope), binding.runId);
      this.#runId = binding.runId; this.#recording = true; this.#historyProblem = undefined;
    }
  }
  /** Caller ticks at 500 ms without catch-up; busy capture never queues a sample. */
  async sample(): Promise<void> {
    const lease = this.lease();
    if (!this.#recording || this.#samplePending) return;
    let binding: NativeSurfaceBinding;
    try { binding = this.binding(); } catch { this.record(false); return; }
    if (binding.runId !== this.#runId) { this.record(false); return; }
    const elapsed = (this.deps.elapsed ?? (() => performance.now()))() - binding.startedAt;
    if (!this.deps.history.sampleDue(this.deps.surfaceId, lease.generation, elapsed)) return;
    this.#samplePending = true;
    const epoch = this.#recordingEpoch;
    try {
      const evidence = await binding.calls.sample(() => this.take(lease, binding));
      if (!evidence) return;
      const thumbnail = await (this.deps.thumbnail ?? (source => renderEvidenceDerivative(source, "history-thumbnail")))(evidence);
      this.check(lease); this.checkBinding(binding);
      if (this.#recording && epoch === this.#recordingEpoch && binding.runId === this.#runId) this.deps.history.add(this.deps.surfaceId, thumbnail);
    } catch (error) { this.#historyProblem = error instanceof Error ? error.message : "A recent frame was skipped"; }
    finally { this.#samplePending = false; }
  }
  history(): { recording: boolean; problem?: string; receipts: EvidenceReceipt[] } {
    this.lease();
    const binding = this.deps.binding();
    if (binding && this.#runId && binding.runId !== this.#runId) { this.record(false); this.deps.history.clearSurface(this.deps.surfaceId); this.#runId = binding.runId; }
    return { recording: this.#recording, ...(this.#historyProblem ? { problem: this.#historyProblem } : {}), receipts: this.deps.history.frames(this.deps.surfaceId).map(frame => frame.receipt) };
  }
  protected override historical(id: string) { return this.deps.history.pin(this.deps.surfaceId, id); }
  override async begin(kind: EvidenceDocument["kind"], ids: string[], text: string, mark?: EvidenceDocument["mark"]): Promise<boolean> {
    if (this.#uncertain && kind !== "frame") throw new EvidenceError("busy", "Confirm the stop or save the unmarked still first");
    return super.begin(kind, ids, text, mark);
  }
  override clear(): void {
    super.clear();
    this.#recording = false; this.#recordingEpoch++; this.#runId = undefined;
    this.deps.history.clearSurface(this.deps.surfaceId);
    this.#uncertain = undefined;
  }
}
