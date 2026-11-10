import { SealedEvidence } from "./image.js";
import { EvidenceError, evidenceScopeKey, EVIDENCE_LIMITS } from "./schema.js";

interface Entry { evidence: SealedEvidence; surface: string; bytes: number; pins: number; inRing: boolean; order: number }
interface Surface { generation: string; scope: string; runId: string; ids: string[]; lastSample: number; lastFrame: number; reel: number }
const differentReel = (previous: SealedEvidence["receipt"], receipt: SealedEvidence["receipt"]): boolean =>
  Math.abs(receipt.image.width * previous.image.height / (receipt.image.height * previous.image.width) - 1) > .02
  || !!previous.gameClock !== !!receipt.gameClock
  || !!(previous.gameClock && receipt.gameClock && (receipt.gameClock.timeMs < previous.gameClock.timeMs
    || receipt.gameClock.seed !== previous.gameClock.seed || receipt.gameClock.startId !== previous.gameClock.startId));

/** Host-global encoded history budget. Receipts remain thumbnails; pinning never reconstructs pixels. */
export class EvidenceHistory {
  #entries = new Map<string, Entry>();
  #surfaces = new Map<string, Surface>();
  #used = 0;
  #order = 0;
  #pins = 0;
  #reel = 0;
  constructor(private readonly budget = EVIDENCE_LIMITS.historyBytes) {
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > EVIDENCE_LIMITS.historyBytes) throw new EvidenceError("invalid", "Invalid history budget");
  }
  get byteLength(): number { return this.#used; }

  activate(surface: string, generation: string, scope: string, runId: string): void {
    if (!surface || surface.length > 256 || !generation || generation.length > 256 || !scope || scope.length > 8192 || !runId || runId.length > 256) throw new EvidenceError("invalid", "Invalid evidence history context");
    if (!this.#surfaces.has(surface) && this.#surfaces.size >= EVIDENCE_LIMITS.historySurfaces) throw new EvidenceError("quota", "Too many recording surfaces");
    this.clearSurface(surface);
    this.#surfaces.set(surface, { generation, scope, runId, ids: [], lastSample: -Infinity, lastFrame: -Infinity, reel: ++this.#reel });
  }

  sampleDue(surface: string, generation: string, elapsedMs: number): boolean {
    const state = this.#surfaces.get(surface);
    if (!state || state.generation !== generation || !Number.isFinite(elapsedMs) || elapsedMs < 0
      || elapsedMs - state.lastSample < EVIDENCE_LIMITS.sampleIntervalMs) return false;
    state.lastSample = elapsedMs;
    return true;
  }

  add(surface: string, evidence: SealedEvidence): void {
    const receipt = evidence.receipt;
    const state = this.#surfaces.get(surface);
    if (!state || receipt.frameGeneration !== state.generation || evidenceScopeKey(receipt.scope) !== state.scope) throw new EvidenceError("revoked", "Late or foreign history frame");
    if (receipt.representation !== "history-thumbnail" || receipt.source.kind !== "native-game") throw new EvidenceError("invalid", "History only retains native thumbnails");
    if (receipt.source.runId !== state.runId) throw new EvidenceError("revoked", "History run changed");
    if (receipt.elapsedMs <= state.lastFrame || this.#entries.has(receipt.id)) throw new EvidenceError("invalid", "History frame time or identity was reused");
    const size = receipt.image.byteLength;
    const pinnedBytes = [...this.#entries.values()].reduce((total, entry) => total + (entry.pins ? entry.bytes : 0), 0);
    if (pinnedBytes + size > this.budget) throw new EvidenceError("quota", "Pinned evidence fills the frame history budget");
    const previous = state.ids.length ? this.#entries.get(state.ids[state.ids.length - 1])?.evidence.receipt : undefined;
    while (this.#used + size > this.budget) {
      const oldest = [...this.#entries.entries()].filter(([, entry]) => !entry.pins).sort((a, b) => a[1].order - b[1].order)[0];
      if (!oldest) throw new EvidenceError("quota", "Frame history storage is full");
      this.removeFromRing(oldest[0]);
    }
    if (previous && differentReel(previous, receipt)) {
      for (const id of [...state.ids]) this.removeFromRing(id);
      state.reel = ++this.#reel;
    }
    this.#entries.set(receipt.id, { evidence, surface, bytes: size, pins: 0, inRing: true, order: this.#order++ });
    this.#used += size; state.ids.push(receipt.id); state.lastFrame = receipt.elapsedMs;
    while (state.ids.length > EVIDENCE_LIMITS.historyFrames) this.removeFromRing(state.ids[0]);
  }

  frames(surface: string): SealedEvidence[] {
    return (this.#surfaces.get(surface)?.ids ?? []).map((id) => this.#entries.get(id)!.evidence);
  }
  reel(surface: string): number | undefined { return this.#surfaces.get(surface)?.reel; }
  /** A clocked comment must not expose frames from a simulation reset since the last sample. */
  mark(surface: string, receipt: SealedEvidence["receipt"]): void {
    const state = this.#surfaces.get(surface);
    if (!state) return;
    const previous = state.ids.length ? this.#entries.get(state.ids[state.ids.length - 1])?.evidence.receipt : undefined;
    if (previous && differentReel(previous, receipt)) {
      for (const id of [...state.ids]) this.removeFromRing(id);
      state.reel = ++this.#reel;
    }
  }

  pin(surface: string, id: string): { evidence: SealedEvidence; release: () => void } {
    const entry = this.#entries.get(id);
    if (!entry || entry.surface !== surface || !entry.inRing) throw new EvidenceError("invalid", "History frame is unavailable");
    if (this.#pins >= EVIDENCE_LIMITS.historyPins) throw new EvidenceError("quota", "Too many pinned evidence frames");
    entry.pins++; this.#pins++;
    let released = false;
    return { evidence: entry.evidence, release: () => {
      if (released) return; released = true;
      if (this.#entries.get(id) !== entry) return;
      entry.pins--; this.#pins--; if (!entry.pins && !entry.inRing) { this.#entries.delete(id); this.#used -= entry.bytes; }
    } };
  }

  private removeFromRing(id: string): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    const surface = this.#surfaces.get(entry.surface);
    if (surface) surface.ids = surface.ids.filter((candidate) => candidate !== id);
    entry.inRing = false;
    if (!entry.pins) { this.#entries.delete(id); this.#used -= entry.bytes; }
  }

  clearSurface(surface: string): void {
    for (const id of this.#surfaces.get(surface)?.ids ?? []) this.removeFromRing(id);
    this.#surfaces.delete(surface);
  }

  /** Authorization/logout teardown drops pins too. Callers must clear their own annotation state. */
  clear(): void { this.#entries.clear(); this.#surfaces.clear(); this.#used = 0; this.#pins = 0; }
}
