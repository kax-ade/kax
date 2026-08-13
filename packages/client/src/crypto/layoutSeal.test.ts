import { describe, expect, it } from "vitest";
import { generateSigningKeyPair, b64decode, b64 } from "@cadre/crypto";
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

  it("fails closed when ciphertext is corrupted (bit-flip)", () => {
    const blob = sealLayout(snap, usk);
    const parsed = JSON.parse(blob) as { nonce: string; ciphertext: string };
    const cipherBytes = b64decode(parsed.ciphertext);
    cipherBytes[0] = (cipherBytes[0] as number) ^ 0x01;
    const corrupted = JSON.stringify({ nonce: parsed.nonce, ciphertext: b64(cipherBytes) });
    expect(openLayout(corrupted, usk)).toBeNull();
  });

  it("fails closed when Sealed fields are malformed", () => {
    expect(openLayout(JSON.stringify({ nonce: 5, ciphertext: [] }), usk)).toBeNull();
    expect(openLayout(JSON.stringify({ nonce: "valid", ciphertext: null }), usk)).toBeNull();
  });

  it("fails closed for a malformed usk (non-base64)", () => {
    const blob = sealLayout(snap, usk);
    expect(openLayout(blob, "%%%not-base64%%%")).toBeNull();
  });
});
