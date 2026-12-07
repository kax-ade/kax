import { describe, expect, it } from "vitest";
import { b64, generateSigningKeyPair } from "@cadre/crypto";
import type { ShareManifestBody, SignedShareManifest } from "@cadre/protocol";
import {
  canonicalShareManifestBytes,
  deriveShareManifestEntries,
  isShareManifestInSync,
  signShareManifest,
  verifyShareManifest,
} from "./share-manifest.js";

describe("owner-signed share manifest (#941, #981)", () => {
  it("matches the Go and Rust cross-language golden vector byte for byte", () => {
    // Fixed deterministic 32-byte seed (0x07) matching Go's share_manifest_test.go and Rust's
    // cadre-forwarder/src/share_manifest.rs.
    const OWNER_UPK = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=";
    const SHAREE_UPK = "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=";
    const SIG =
      "UcRSqpvMCSVEOWeQWfVPPin63ctfxrQkgtTzjoKXIv545xzQ1U/S3/64Ocj23g5GWg69ODABp9Rqh+CxB7msBg==";

    const manifest: ShareManifestBody = {
      machineId: "m-1",
      ownerUserId: "u-owner",
      ownerUpk: OWNER_UPK,
      version: 1,
      issuedAt: "2026-12-08T00:00:00.000Z",
      entries: [{ userId: "u-sharee", role: "observer", upk: SHAREE_UPK }],
    };
    const signed: SignedShareManifest = { manifest, sig: SIG };
    expect(verifyShareManifest(signed, {
      machineId: "m-1",
      ownerUserId: "u-owner",
      pinnedOwnerUpk: OWNER_UPK,
      minVersion: 1,
    })).toBe("ok");

    // Verify canonical byte encoding matches exactly.
    const wantText =
      `cadre-share-manifest:v1:{"machineId":"m-1","ownerUserId":"u-owner","ownerUpk":"${OWNER_UPK}",` +
      `"version":1,"issuedAt":"2026-12-08T00:00:00.000Z",` +
      `"entries":[{"userId":"u-sharee","role":"observer","upk":"${SHAREE_UPK}"}]}`;
    expect(new TextDecoder().decode(canonicalShareManifestBytes(manifest))).toBe(wantText);
  });

  it("signs, verifies, and rejects tampering, wrong root, and version rollback", () => {
    const owner = generateSigningKeyPair();
    const bob = generateSigningKeyPair();
    const signed = signShareManifest(owner.secretKey, {
      machineId: "m-1",
      ownerUserId: "u-owner",
      ownerUpk: owner.publicKey,
      version: 2,
      issuedAt: "2026-12-08T00:00:00.000Z",
      entries: [{ userId: "u-bob", role: "collaborator", upk: bob.publicKey }],
    });

    expect(verifyShareManifest(signed, {
      machineId: "m-1",
      ownerUserId: "u-owner",
      pinnedOwnerUpk: owner.publicKey,
      minVersion: 2,
    })).toBe("ok");

    expect(verifyShareManifest(signed, {
      machineId: "m-1",
      ownerUserId: "u-owner",
      pinnedOwnerUpk: owner.publicKey,
      minVersion: 3,
    })).toBe("version-rollback");

    expect(verifyShareManifest(signed, {
      machineId: "m-other",
      ownerUserId: "u-owner",
      pinnedOwnerUpk: owner.publicKey,
    })).toBe("wrong-machine");

    expect(verifyShareManifest(signed, {
      machineId: "m-1",
      ownerUserId: "u-owner",
      pinnedOwnerUpk: bob.publicKey,
    })).toBe("wrong-root");

    expect(verifyShareManifest({
      ...signed,
      manifest: { ...signed.manifest, version: 3 },
    }, {
      machineId: "m-1",
      ownerUserId: "u-owner",
      pinnedOwnerUpk: owner.publicKey,
    })).toBe("bad-signature");
    expect(b64(new Uint8Array([1]))).toBeTruthy();
  });

  it("derives sorted entries from permissions and reports users missing a root key", () => {
    const base = {
      machineId: "m-1",
      workspaceId: "ws-1",
      shared: true,
      trustMode: "private" as const,
      roles: { owner: "write" as const, admin: "write" as const, member: "read" as const, viewer: "none" as const },
      users: [
        { userId: "u-zoe", displayName: "Zoe", workspaceRole: "member" as const, grant: null, effective: "read" as const, upk: "upk-zoe" },
        { userId: "u-amy", displayName: "Amy", workspaceRole: "admin" as const, grant: null, effective: "write" as const, upk: "upk-amy" },
        { userId: "u-nou", displayName: "NoRoot", workspaceRole: "member" as const, grant: null, effective: "read" as const },
        { userId: "u-denied", displayName: "Denied", workspaceRole: "member" as const, grant: "none" as const, effective: "none" as const, upk: "upk-denied" },
      ],
    };

    const { entries, missingUpkUsers } = deriveShareManifestEntries(base);
    expect(entries).toEqual([
      { userId: "u-amy", role: "collaborator", upk: "upk-amy" },
      { userId: "u-zoe", role: "observer", upk: "upk-zoe" },
    ]);
    expect(missingUpkUsers).toEqual([{ userId: "u-nou", displayName: "NoRoot" }]);
    expect(isShareManifestInSync(base)).toBe(false);

    const synced = {
      ...base,
      shareManifest: {
        manifest: {
          machineId: "m-1",
          ownerUserId: "u-owner",
          ownerUpk: "upk-owner",
          version: 1,
          issuedAt: "2026-12-08T00:00:00.000Z",
          entries,
        },
        sig: "sig",
      },
    };
    expect(isShareManifestInSync(synced)).toBe(true);

    // Turning sharing off empties entries and marks the old manifest out of sync.
    expect(deriveShareManifestEntries({ ...synced, shared: false }).entries).toEqual([]);
    expect(isShareManifestInSync({ ...synced, shared: false })).toBe(false);
  });
});
