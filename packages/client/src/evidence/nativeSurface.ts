import { type EvidenceAccess } from "./controller.js";
import { EvidenceSurface } from "./surface.js";
import { evidenceDimensions, renderEvidenceDerivative, renderFilmSheet } from "./browserImage.js";
import { SealedEvidence, type ImageHeader } from "./image.js";
import { EvidenceHistory } from "./history.js";
import { EvidenceError, EvidenceGameClockSchema, evidenceScopeKey, EVIDENCE_LIMITS, type EvidenceDocument, type EvidenceReceipt } from "./schema.js";
import { filmPicks, filmTime, nextFilmDelay } from "./film.js";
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
  sheet?: typeof renderFilmSheet;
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
  #pendingReleased = false;
  #historyProblem?: string;
  #nextSample = 0;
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
  private async take(lease: EvidenceAccess, binding: NativeSurfaceBinding, sample = false): Promise<SealedEvidence | undefined> {
    this.check(lease); this.checkBinding(binding);
    const answer = await this.deps.capture(binding.runId) as { mime?: unknown; base64?: unknown; width?: unknown; height?: unknown; clock?: { status?: unknown; value?: unknown }; clockAgeMs?: unknown };
    this.check(lease); this.checkBinding(binding);
    if (!answer || answer.mime !== "image/png" || typeof answer.base64 !== "string" || answer.base64.length > 5_592_408
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(answer.base64)) throw new EvidenceError("invalid", "Invalid native evidence snapshot");
    const bytes = Uint8Array.from(atob(answer.base64), c => c.charCodeAt(0));
    if (bytes.length > EVIDENCE_LIMITS.imageBytes) throw new EvidenceError("invalid", "Native evidence byte limit exceeded");
    const capturedAt = (this.deps.now ?? Date.now)();
    const elapsedMs = Math.max(0, (this.deps.elapsed ?? (() => performance.now()))() - binding.startedAt);
    const clock = answer.clock?.status === "available" || answer.clock?.status === "paused" ? EvidenceGameClockSchema.safeParse(answer.clock.value) : undefined;
    const timelyClock = typeof answer.clockAgeMs === "number" && answer.clockAgeMs >= 0 && answer.clockAgeMs <= EVIDENCE_LIMITS.samplePictureMs;
    if (sample && (answer.clock?.status === "paused" || clock?.success && !timelyClock)) return undefined;
    const metadata: Omit<EvidenceReceipt, "image"> = {
      version: 1, id: crypto.randomUUID(), scope: lease.scope, pluginId: this.deps.pluginId,
      contributionId: this.deps.contributionId, frameGeneration: lease.generation,
      ...(this.deps.sessionId ? { sessionId: this.deps.sessionId } : {}), capturedAt, elapsedMs,
      ...(clock?.success && timelyClock ? { gameClock: clock.data } : {}),
      source: { kind: "native-game", runId: binding.runId, revision: binding.revision, entry: binding.entry }, representation: "original",
    };
    const sealed = await SealedEvidence.seal(metadata, bytes, this.deps.decode ?? evidenceDimensions);
    this.check(lease); this.checkBinding(binding);
    if (sealed.receipt.image.width !== answer.width || sealed.receipt.image.height !== answer.height) throw new EvidenceError("invalid", "Native evidence dimensions differ");
    return sealed;
  }
  async capture(): Promise<SealedEvidence> {
    const lease = this.lease(), binding = this.binding();
    if (this.#pendingReleased) throw new EvidenceError("revoked", "Native evidence frame was closed");
    if (this.#freezePending || this.#uncertain) throw new EvidenceError("busy", "Resolve the pending stop before capturing");
    const evidence = (await binding.calls.user(() => this.take(lease, binding)))!;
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
      const evidence = (await binding.calls.user(() => this.take(lease, binding)))!;
      this.check(lease); this.remember(evidence);
      this.deps.history.mark(this.deps.surfaceId, evidence.receipt);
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
      this.#pendingReleased = false;
      return { evidence: pending.evidence, stopped: true };
    } catch (error) {
      this.check(lease);
      if (this.#uncertain !== pending) throw new EvidenceError("revoked", "The pending still changed");
      this.remember(pending.evidence);
      this.#pendingReleased = false;
      return { evidence: pending.evidence, stopped: false, problem: error instanceof Error ? error.message : "Stop could not be confirmed" };
    }
  }
  record(enabled: boolean): void {
    const lease = this.lease();
    this.#recording = false; this.#recordingEpoch++;
    if (enabled) {
      if (this.#pendingReleased) return;
      const binding = this.binding();
      if (this.#uncertain) throw new EvidenceError("busy", "Stop is unconfirmed");
      this.deps.history.activate(this.deps.surfaceId, lease.generation, evidenceScopeKey(lease.scope), binding.runId);
      this.#runId = binding.runId; this.#recording = true; this.#historyProblem = undefined; this.#nextSample = 0;
    }
  }
  /** Cheap host tick; per-surface deadlines adapt after work. Busy capture never queues. */
  async sample(): Promise<void> {
    const lease = this.lease();
    if (!this.#recording || this.#samplePending) return;
    let binding: NativeSurfaceBinding;
    try { binding = this.binding(); } catch { this.record(false); return; }
    if (binding.runId !== this.#runId) { this.record(false); return; }
    const elapsed = (this.deps.elapsed ?? (() => performance.now()))() - binding.startedAt;
    if (elapsed < this.#nextSample) return;
    if (!this.deps.history.sampleDue(this.deps.surfaceId, lease.generation, elapsed)) return;
    this.#samplePending = true;
    const epoch = this.#recordingEpoch;
    const now = this.deps.elapsed ?? (() => performance.now()), start = now();
    let delay: number = EVIDENCE_LIMITS.sampleIdleMs;
    try {
      const evidence = await binding.calls.sample(() => this.take(lease, binding, true));
      if (!evidence) return;
      const busyStart = now();
      const thumbnail = await (this.deps.thumbnail ?? (source => renderEvidenceDerivative(source, "history-thumbnail")))(evidence);
      delay = nextFilmDelay(now() - start, now() - busyStart);
      this.check(lease); this.checkBinding(binding);
      if (this.#recording && epoch === this.#recordingEpoch && binding.runId === this.#runId) { this.deps.history.add(this.deps.surfaceId, thumbnail); this.#historyProblem = undefined; }
    } catch (error) { this.#historyProblem = error instanceof Error ? error.message : "A recent frame was skipped"; delay = EVIDENCE_LIMITS.sampleFailedMs; }
    finally { if (epoch === this.#recordingEpoch) this.#nextSample = now() - binding.startedAt + delay; this.#samplePending = false; }
  }
  async film(id: string): Promise<SealedEvidence> {
    const lease = this.lease(), epoch = this.#recordingEpoch, reel = this.deps.history.reel(this.deps.surfaceId);
    const frames = this.deps.history.frames(this.deps.surfaceId), picked = frames.find(frame => frame.receipt.id === id);
    if (!picked) throw new EvidenceError("invalid", "This frame is no longer in the sampled reel");
    const chosen = filmPicks(frames.map(frame => filmTime(frame.receipt)), frames.indexOf(picked)).map(index => frames[index]);
    const pins: { evidence: SealedEvidence; release(): void }[] = [];
    try {
      for (const frame of chosen) pins.push(this.deps.history.pin(this.deps.surfaceId, frame.receipt.id));
      const sheet = await (this.deps.sheet ?? renderFilmSheet)(pins.map(pin => pin.evidence), picked);
      this.check(lease);
      if (epoch !== this.#recordingEpoch || reel !== this.deps.history.reel(this.deps.surfaceId) || this.#runId !== (picked.receipt.source.kind === "native-game" ? picked.receipt.source.runId : undefined)
        || this.deps.binding() && this.deps.binding()!.runId !== this.#runId) throw new EvidenceError("revoked", "The sampled reel changed");
      this.remember(sheet); return sheet;
    } finally { pins.forEach(pin => pin.release()); }
  }
  history(): { recording: boolean; problem?: string; receipts: EvidenceReceipt[] } {
    this.lease();
    const binding = this.deps.binding();
    if (binding && this.#runId && binding.runId !== this.#runId) { this.record(false); this.deps.history.clearSurface(this.deps.surfaceId); this.#runId = binding.runId; }
    return { recording: this.#recording, ...(this.#historyProblem ? { problem: this.#historyProblem } : {}), receipts: this.deps.history.frames(this.deps.surfaceId).map(frame => frame.receipt) };
  }
  protected override historical(id: string) { return this.deps.history.pin(this.deps.surfaceId, id); }
  override release(id: string): void {
    const pending = this.#uncertain;
    super.release(id);
    if (pending?.evidence.receipt.id === id) {
      this.#pendingReleased = true;
    }
  }
  override async begin(kind: EvidenceDocument["kind"], ids: string[], text: string, mark?: EvidenceDocument["mark"]): Promise<boolean> {
    if (this.#uncertain && kind !== "frame" && ids.includes(this.#uncertain.evidence.receipt.id)) throw new EvidenceError("busy", "Confirm the stop or save the unmarked still first");
    return super.begin(kind, ids, text, mark);
  }
  override clear(): void {
    super.clear();
    this.#recording = false; this.#recordingEpoch++; this.#runId = undefined;
    this.#pendingReleased = false;
    this.deps.history.clearSurface(this.deps.surfaceId);
    this.#uncertain = undefined;
  }
}
