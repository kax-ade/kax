import { EvidenceSurface, type EvidenceSurfaceDeps } from "./surface.js";
import { SealedEvidence } from "./image.js";
import { evidenceDimensions } from "./browserImage.js";
import type { EvidenceReceipt } from "./schema.js";
export interface StaticEvidencePayload { source: EvidenceReceipt["source"]; bytes: Uint8Array }
export interface StaticEvidenceDeps extends EvidenceSurfaceDeps {
  pluginId: string; contributionId: string; sessionId?: string;
  read(): Promise<StaticEvidencePayload>;
  decode?: typeof evidenceDimensions;
}
/** Host pixels from an authorized image read, or explicitly unverified viewer-supplied model view. */
export class StaticEvidenceSurface extends EvidenceSurface {
  constructor(protected override readonly deps: StaticEvidenceDeps) { super(deps); }
  async capture(): Promise<SealedEvidence> {
    const lease = this.lease(), payload = await this.deps.read(); this.check(lease);
    return this.capturePayload(payload);
  }
  async capturePayload(payload: StaticEvidencePayload, current: () => boolean = () => true): Promise<SealedEvidence> {
    const lease = this.lease();
    if (!current()) throw new Error("The source view changed");
    if (payload.source.kind === "native-game") throw new Error("A static viewer cannot claim native-game provenance");
    const evidence = await SealedEvidence.seal({ version: 1, id: crypto.randomUUID(), scope: lease.scope, pluginId: this.deps.pluginId,
      contributionId: this.deps.contributionId, frameGeneration: lease.generation,
      ...(this.deps.sessionId ? { sessionId: this.deps.sessionId } : {}), capturedAt: (this.deps.now ?? Date.now)(), elapsedMs: 0,
      source: payload.source, representation: "original" }, payload.bytes, this.deps.decode ?? evidenceDimensions);
    this.check(lease); if (!current()) throw new Error("The source view changed while decoding"); this.remember(evidence); return evidence;
  }
}
