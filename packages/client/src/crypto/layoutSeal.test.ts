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

const scope = { workspaceId: "w-1", projectId: "p-1" };

describe("layout sealing", () => {
  const usk = generateSigningKeyPair().secretKey;

  it("round-trips", () => {
    expect(openLayout(sealLayout(snap, usk, scope), usk, scope)).toEqual(snap);
  });

  it("is opaque: ciphertext contains no path, session or scope fragments", () => {
    const blob = sealLayout(snap, usk, scope);
    expect(blob).not.toContain("secret");
    expect(blob).not.toContain("path.ts");
    expect(blob).not.toContain("m-1");
    expect(blob).not.toContain("w-1");
    expect(blob).not.toContain("p-1");
  });

  it("fails closed for another user's key and for garbage", () => {
    const blob = sealLayout(snap, usk, scope);
    expect(openLayout(blob, generateSigningKeyPair().secretKey, scope)).toBeNull();
    expect(openLayout("not json", usk, scope)).toBeNull();
    expect(openLayout("{}", usk, scope)).toBeNull();
  });

  it("a scope mismatch is foreign: a relay cannot serve project B's blob for project A", () => {
    // Fix 5: the sealed plaintext binds the blob to its scope. Decrypting fine
    // under the wrong scope means something valid-but-not-ours is there, so the
    // answer is "foreign" (gate closes), never null (treated as absent) and
    // never the snapshot (clean overwrite of the wrong project's layout).
    const blob = sealLayout(snap, usk, scope);
    expect(openLayout(blob, usk, { ...scope, projectId: "p-other" })).toBe("foreign");
    expect(openLayout(blob, usk, { ...scope, workspaceId: "w-other" })).toBe("foreign");
  });

  it("reports a decrypted-but-newer snapshot as foreign", () => {
    const future = { ...snap, v: LAYOUT_SNAPSHOT_VERSION + 1 };
    // seal bypasses validation on purpose: a future build wrote this legitimately
    expect(openLayout(sealLayout(future as LayoutSnapshot, usk, scope), usk, scope)).toBe("foreign");
  });

  it("fails closed when ciphertext is corrupted (bit-flip)", () => {
    const blob = sealLayout(snap, usk, scope);
    const parsed = JSON.parse(blob) as { nonce: string; ciphertext: string };
    const cipherBytes = b64decode(parsed.ciphertext);
    cipherBytes[0] = (cipherBytes[0] as number) ^ 0x01;
    const corrupted = JSON.stringify({ nonce: parsed.nonce, ciphertext: b64(cipherBytes) });
    expect(openLayout(corrupted, usk, scope)).toBeNull();
  });

  it("fails closed when Sealed fields are malformed", () => {
    expect(openLayout(JSON.stringify({ nonce: 5, ciphertext: [] }), usk, scope)).toBeNull();
    expect(openLayout(JSON.stringify({ nonce: "valid", ciphertext: null }), usk, scope)).toBeNull();
  });

  it("fails closed for a malformed usk (non-base64)", () => {
    const blob = sealLayout(snap, usk, scope);
    expect(openLayout(blob, "%%%not-base64%%%", scope)).toBeNull();
  });
});
