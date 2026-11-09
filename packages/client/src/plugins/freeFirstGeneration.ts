/**
 * Provider policy for Toolbox generation. Free providers are always considered first;
 * a paid provider is selected only after an owner gesture. The frame can suggest
 * availability, but this module keeps the vocabulary and bounds host-owned.
 */
export type FreeFirstKind = "image" | "model" | "action" | "sound" | "video" | "music";
export type FreeFirstProvider = "chatgpt" | "blender" | "action-library" | "freesound" | "gear-zero";

export type FreeFirstCandidate = {
  provider: FreeFirstProvider;
  model?: string;
  available: boolean;
  free: boolean;
  reason?: string;
};

export type FreeFirstChoice = {
  kind: FreeFirstKind;
  provider: FreeFirstProvider;
  model?: string;
  free: boolean;
};

export type FreeFirstRefusal = {
  code: "FREE_PROVIDER_UNAVAILABLE" | "OWNER_CONSENT_REQUIRED";
  message: string;
  kind: FreeFirstKind;
};

const ORDER: Record<FreeFirstKind, readonly FreeFirstProvider[]> = {
  image: ["chatgpt", "gear-zero"],
  model: ["blender", "action-library", "gear-zero"],
  action: ["action-library", "blender", "gear-zero"],
  sound: ["freesound", "gear-zero"],
  video: ["gear-zero"],
  music: ["gear-zero"],
};
const MAX_CANDIDATES = 8;
const MAX_MODEL = 128;
const MAX_REASON = 256;
const PROVIDERS: readonly FreeFirstProvider[] = ["chatgpt", "blender", "action-library", "freesound", "gear-zero"];

export function operationKind(operation: string): FreeFirstKind | null {
  if (operation === "image-generate" || operation === "image-edit" || operation === "gemini.generate" || operation === "gemini.edit") return "image";
  if (operation === "tripo.text" || operation === "tripo.image" || operation === "tripo.multiview" || operation === "tripo.character" || operation === "tripo.texture" || operation === "tripo.lowpoly" || operation === "tripo.stylize" || operation === "tripo.convert" || operation === "tripo.prerig" || operation === "tripo.rig" || operation === "tripo.animate") return "model";
  if (operation === "sprite-grid" || operation === "sprite-video") return "action";
  if (operation === "seedance.text" || operation === "seedance.image") return "video";
  if (operation === "elevenlabs.music") return "music";
  if (operation === "elevenlabs.sfx" || operation === "elevenlabs.tts" || operation === "elevenlabs.isolate" || operation === "elevenlabs.voice-change") return "sound";
  return null;
}

function validCandidate(value: unknown): value is FreeFirstCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<FreeFirstCandidate>;
  return typeof candidate.provider === "string"
    && PROVIDERS.includes(candidate.provider as FreeFirstProvider)
    && (candidate.model === undefined || (typeof candidate.model === "string" && candidate.model.length <= MAX_MODEL && !candidate.model.includes("\0")))
    && typeof candidate.available === "boolean"
    && typeof candidate.free === "boolean"
    && (candidate.reason === undefined || (typeof candidate.reason === "string" && candidate.reason.length <= MAX_REASON && !candidate.reason.includes("\0")));
}

/**
 * Pick a provider without silently spending. `ownerConsent` applies only to a paid
 * fallback; free candidates never need a second confirmation.
 */
export function chooseFreeFirst(
  kind: FreeFirstKind,
  candidates: readonly FreeFirstCandidate[],
  ownerConsent = false,
): FreeFirstChoice | FreeFirstRefusal {
  if (!Array.isArray(candidates) || candidates.length > MAX_CANDIDATES || candidates.some(candidate => !validCandidate(candidate))) {
    return { code: "FREE_PROVIDER_UNAVAILABLE", message: "The provider list is invalid or too large.", kind };
  }
  const order = ORDER[kind];
  const byProvider = new Map<FreeFirstProvider, FreeFirstCandidate>();
  for (const candidate of candidates) {
    if (!order.includes(candidate.provider) || byProvider.has(candidate.provider)) continue;
    byProvider.set(candidate.provider, candidate);
  }
  for (const provider of order) {
    const candidate = byProvider.get(provider);
    if (candidate?.available && candidate.free) return { kind, provider, ...(candidate.model ? { model: candidate.model } : {}), free: true };
  }
  const paid = order.map(provider => byProvider.get(provider)).find(candidate => candidate?.available && !candidate.free);
  if (paid && ownerConsent) return { kind, provider: paid.provider, ...(paid.model ? { model: paid.model } : {}), free: false };
  if (paid) return { code: "OWNER_CONSENT_REQUIRED", message: "No free provider is available. Confirm this paid fallback before generation.", kind };
  return { code: "FREE_PROVIDER_UNAVAILABLE", message: "No provider is available for this generation.", kind };
}
