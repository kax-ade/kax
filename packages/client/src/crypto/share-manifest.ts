import { b64, signDetached, utf8ToBytes, verifyDetached } from "@cadre/crypto";
import type { ShareManifestBody, ShareManifestEntry, ShareRole, SignedShareManifest } from "@cadre/protocol";
import type { MachinePermissions } from "../relay/permissions.js";

/** Domain-separation prefix matching Go (`ShareManifestDomainPrefix`) and Rust (`SHARE_MANIFEST_DOMAIN_PREFIX`). */
export const SHARE_MANIFEST_DOMAIN_PREFIX = "cadre-share-manifest:v1:";

/**
 * Canonical UTF-8 bytes signed by the machine owner's account root (`usk`).
 *
 * Built member by member in `ShareManifestBody`'s declaration order, omitting `expiresAt` when
 * absent, matching Go's `CanonicalShareManifestBytes` and Rust's `canonical_share_manifest_bytes`
 * byte for byte.
 */
export function canonicalShareManifestBytes(body: ShareManifestBody): Uint8Array {
  const entries = body.entries.map((entry) => {
    const out: Record<string, string> = {
      userId: entry.userId,
      role: entry.role,
      upk: entry.upk,
    };
    if (entry.expiresAt !== undefined && entry.expiresAt !== "") {
      out.expiresAt = entry.expiresAt;
    }
    return out;
  });
  return utf8ToBytes(
    SHARE_MANIFEST_DOMAIN_PREFIX + JSON.stringify({
      machineId: body.machineId,
      ownerUserId: body.ownerUserId,
      ownerUpk: body.ownerUpk,
      version: body.version,
      issuedAt: body.issuedAt,
      entries,
    }),
  );
}

/** Sign a {@link ShareManifestBody} with the owner's account root secret (`usk`). */
export function signShareManifest(usk: string, manifest: ShareManifestBody): SignedShareManifest {
  const canonical = canonicalShareManifestBytes(manifest);
  return {
    manifest,
    sig: signDetached(b64(canonical), usk),
  };
}

export type ShareManifestVerdict =
  | "ok"
  | "wrong-machine"
  | "wrong-owner"
  | "wrong-root"
  | "version-rollback"
  | "invalid-entries"
  | "bad-signature";

/** Verify an owner-signed share manifest against expected machine/owner/root and minimum version. */
export function verifyShareManifest(
  signed: SignedShareManifest,
  expected: {
    machineId: string;
    ownerUserId?: string;
    pinnedOwnerUpk: string;
    minVersion?: number;
  },
): ShareManifestVerdict {
  const m = signed.manifest;
  if (m.machineId !== expected.machineId) return "wrong-machine";
  if (expected.ownerUserId !== undefined && m.ownerUserId !== expected.ownerUserId) return "wrong-owner";
  if (m.ownerUpk !== expected.pinnedOwnerUpk) return "wrong-root";
  const min = Math.max(1, expected.minVersion ?? 1);
  if (!Number.isInteger(m.version) || m.version < min) return "version-rollback";
  const seen = new Set<string>();
  for (const entry of m.entries) {
    if (!entry.userId || !entry.upk || entry.userId === m.ownerUserId || seen.has(entry.userId)) {
      return "invalid-entries";
    }
    seen.add(entry.userId);
  }
  const canonical = canonicalShareManifestBytes(m);
  if (!verifyDetached(b64(canonical), signed.sig, expected.pinnedOwnerUpk)) {
    return "bad-signature";
  }
  return "ok";
}

function shareRoleForEffective(effective: "none" | "read" | "write"): ShareRole | undefined {
  if (effective === "write") return "collaborator";
  if (effective === "read") return "observer";
  return undefined;
}

/**
 * Derive the canonical sorted share-manifest entries from the relay's current
 * {@link MachinePermissions} readout.
 *
 * - When `permissions.shared` is `false`, `entries` is empty (omission revokes every sharee).
 * - Any entitled user who has not yet provisioned an account root (`upk` missing) is reported in
 *   `missingUpkUsers` rather than silently granted an unverified key.
 */
export function deriveShareManifestEntries(permissions: MachinePermissions): {
  entries: ShareManifestEntry[];
  missingUpkUsers: { userId: string; displayName: string }[];
} {
  if (!permissions.shared) {
    return { entries: [], missingUpkUsers: [] };
  }
  const entries: ShareManifestEntry[] = [];
  const missingUpkUsers: { userId: string; displayName: string }[] = [];
  for (const user of permissions.users) {
    const role = shareRoleForEffective(user.effective);
    if (role === undefined) continue;
    if (!user.upk) {
      missingUpkUsers.push({ userId: user.userId, displayName: user.displayName });
      continue;
    }
    entries.push({ userId: user.userId, role, upk: user.upk });
  }
  entries.sort((a, b) => a.userId.localeCompare(b.userId));
  return { entries, missingUpkUsers };
}

/**
 * Whether `permissions.shareManifest` already matches the effective sharees that have provisioned
 * account roots. Returns `false` when no manifest exists yet (and sharing is on with sharees, or
 * never initialized) or when a member's role/presence/upk differs from the signed manifest.
 */
export function isShareManifestInSync(permissions: MachinePermissions): boolean {
  const { entries } = deriveShareManifestEntries(permissions);
  const current = permissions.shareManifest?.manifest.entries;
  if (current === undefined) {
    return entries.length === 0;
  }
  if (current.length !== entries.length) return false;
  const sortedCurrent = [...current].sort((a, b) => a.userId.localeCompare(b.userId));
  return sortedCurrent.every(
    (entry, idx) =>
      entry.userId === entries[idx].userId
      && entry.role === entries[idx].role
      && entry.upk === entries[idx].upk,
  );
}
