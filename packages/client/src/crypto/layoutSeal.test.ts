import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { sealLayout, openLayout } from "./layoutSeal.js";
import { LAYOUT_SNAPSHOT_VERSION, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const snap: LayoutSnapshot = {
  v: LAYOUT_SNAPSHOT_VERSION,
  savedAt: "2026-08-13T00:00:00.000Z",
  viewport: { w: 800, h: 600 },
  geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
  maximizedGroup: null,
  groups: [{ tabs: [{ kind: "file", machineId: "m-1", path: "/secret/path.ts", pinned: false }], active: 0 }],
  activeGroup: 0,
  latent: [],
};

describe("layout sealing", () => {
  const usk = generateSigningKeyPair().secretKey;

  it("round-trips", () => {
    expect(openLayout(sealLayout(snap, usk), usk)).toEqual(snap);
  });

  it("is opaque: ciphertext contains no path or session fragments", () => {
    const blob = sealLayout(snap, usk);
    expect(blob).not.toContain("secret");
    expect(blob).not.toContain("path.ts");
    expect(blob).not.toContain("m-1");
  });

  it("fails closed for another user's key and for garbage", () => {
    const blob = sealLayout(snap, usk);
    expect(openLayout(blob, generateSigningKeyPair().secretKey)).toBeNull();
    expect(openLayout("not json", usk)).toBeNull();
    expect(openLayout("{}", usk)).toBeNull();
  });

  it("reports a decrypted-but-newer snapshot as foreign", () => {
    const future = { ...snap, v: LAYOUT_SNAPSHOT_VERSION + 1 };
    // seal bypasses validation on purpose: a future build wrote this legitimately
    expect(openLayout(sealLayout(future as LayoutSnapshot, usk), usk)).toBe("foreign");
  });
});
