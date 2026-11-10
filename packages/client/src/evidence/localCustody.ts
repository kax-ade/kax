import { EvidenceError, EvidenceScopeSchema, type EvidenceScope } from "./schema.js";

const PROFILE_KEY = "cadre.evidence.local-profile.v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const LOCAL_CUSTODY_LABEL = "Local profile custody · not relay verified";

/** A local installation boundary, never a machine public-key pin or a token-derived identity. */
export class LocalEvidenceCustody {
  #profile: string | undefined;
  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem">, private readonly random = () => crypto.randomUUID()) {}

  scope(viewerId: string, machineId: string, workspace: string): EvidenceScope {
    let profile: string | null;
    try {
      profile = this.storage.getItem(PROFILE_KEY);
      if (this.#profile !== undefined && profile !== this.#profile) {
        throw new EvidenceError("revoked", "The local evidence profile changed; reopen this tab to use the new profile");
      }
      if (profile === null) {
        profile = this.random();
        if (!UUID.test(profile)) throw new Error("Invalid profile identity");
        this.storage.setItem(PROFILE_KEY, profile);
        if (this.storage.getItem(PROFILE_KEY) !== profile) throw new Error("Profile identity was not retained");
      }
      if (!UUID.test(profile)) throw new Error("Invalid stored profile identity");
    } catch (error) {
      if (error instanceof EvidenceError) throw error;
      throw new EvidenceError("unavailable", "Local evidence storage is unavailable");
    }
    this.#profile = profile;
    // Loss of profile storage creates a distinct scope on the next host lifetime. Retained IDB
    // records cannot silently bind to a new profile, even when machine/viewer names are unchanged.
    return EvidenceScopeSchema.parse({ viewerId: `local:${profile}:${viewerId}`, machineIdentity: `local:${machineId}`, workspace });
  }
}

let localCustody: LocalEvidenceCustody | undefined;
export function localEvidenceScope(viewerId: string, machineId: string, workspace: string): EvidenceScope {
  try { localCustody ??= new LocalEvidenceCustody(window.localStorage); }
  catch { throw new EvidenceError("unavailable", "Local evidence storage is unavailable"); }
  return localCustody.scope(viewerId, machineId, workspace);
}
