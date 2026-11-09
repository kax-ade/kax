import { describe, expect, it } from "vitest";
import { chooseFreeFirst, operationKind } from "./freeFirstGeneration.js";

describe("free-first generation", () => {
  it("chooses a free provider before a paid provider", () => {
    expect(chooseFreeFirst("image", [
      { provider: "gear-zero", available: true, free: false, model: "gemini" },
      { provider: "chatgpt", available: true, free: true, model: "image" },
    ])).toEqual({ kind: "image", provider: "chatgpt", model: "image", free: true });
  });
  it("requires explicit owner consent for a paid fallback", () => {
    const candidates = [{ provider: "gear-zero", available: true, free: false, model: "tripo" }] as const;
    expect(chooseFreeFirst("model", candidates)).toMatchObject({ code: "OWNER_CONSENT_REQUIRED" });
    expect(chooseFreeFirst("model", candidates, true)).toEqual({ kind: "model", provider: "gear-zero", model: "tripo", free: false });
  });
  it("refuses unavailable free candidates instead of guessing another kind", () => {
    expect(chooseFreeFirst("sound", [{ provider: "freesound", available: false, free: true }])).toMatchObject({ code: "FREE_PROVIDER_UNAVAILABLE" });
  });
  it("maps generation operations to bounded provider kinds", () => {
    expect(operationKind("elevenlabs.sfx")).toBe("sound");
    expect(operationKind("elevenlabs.music")).toBe("music");
    expect(operationKind("tripo.character")).toBe("model");
    expect(operationKind("tripo.animate")).toBe("model");
    expect(operationKind("seedance.text")).toBe("video");
    expect(operationKind("seedance.image")).toBe("video");
    expect(operationKind("unknown.operation")).toBeNull();
  });
  it("keeps video and music paid-only instead of borrowing a free provider", () => {
    expect(chooseFreeFirst("video", [
      { provider: "freesound", available: true, free: true },
      { provider: "gear-zero", available: true, free: false, model: "seedance" },
    ])).toMatchObject({ code: "OWNER_CONSENT_REQUIRED", kind: "video" });
    expect(chooseFreeFirst("music", [
      { provider: "freesound", available: true, free: true },
      { provider: "gear-zero", available: true, free: false, model: "elevenlabs" },
    ])).toMatchObject({ code: "OWNER_CONSENT_REQUIRED", kind: "music" });
  });
  it("rejects malformed provider entries without throwing", () => {
    expect(chooseFreeFirst("image", [null as never, { provider: "gear-zero", available: true, free: false }])).toMatchObject({ code: "FREE_PROVIDER_UNAVAILABLE" });
  });
  it("rejects oversized or duplicate provider suggestions", () => {
    expect(chooseFreeFirst("image", Array.from({ length: 9 }, () => ({ provider: "chatgpt", available: true, free: true })))).toMatchObject({ code: "FREE_PROVIDER_UNAVAILABLE" });
    expect(chooseFreeFirst("image", [{ provider: "chatgpt", available: true, free: true }, { provider: "chatgpt", available: true, free: true }])).toEqual({ kind: "image", provider: "chatgpt", free: true });
  });
});
