import { describe, expect, it } from "vitest";
import { findExistingIdentity } from "./SignInDialog.js";
import type { JoinedServer } from "../store/context.js";

/**
 * Which stored membership a sign-in inherits key material from.
 *
 * The observed defect: one relay reached at two URLs produced two memberships with the same
 * `userId` and the same `recoveryPublicKey`, the second holding `usk: null`. A duplicate identity
 * manufactured out of a URL difference alone, and the crippled half could not open archives, heal
 * another device, or act as a recovery source.
 */
function server(overrides: Partial<JoinedServer>): JoinedServer {
  return {
    serverId: `${overrides.relayUrl ?? "u"}#${overrides.userId ?? "u-1"}`,
    relayUrl: "http://localhost:8880",
    userId: "u-1",
    publicKey: "pub",
    secretKey: "sec",
    displayName: "Ada",
    ...overrides,
  } as JoinedServer;
}

describe("findExistingIdentity", () => {
  /*
   * **The reported account, exactly.** `:8880` held the root and `:3000` held `usk: null`, so an
   * exact match that wins unconditionally hands back the empty row, the fallback never runs, and
   * signing in through `:3000` reproduces the half-identity this function exists to end.
   *
   * The first version of this did precisely that and was caught in review -- the fix looked right
   * against every test written for it, because none of them put an empty row at the exact URL.
   */
  it("does not let an empty exact match mask a healthy one at another URL", () => {
    const empty = server({ relayUrl: "http://localhost:3000", recoveryPublicKey: "UPK" });
    const held = server({ relayUrl: "http://localhost:8880", usk: "USK", recoveryPublicKey: "UPK" });

    expect(findExistingIdentity([empty, held], "http://localhost:3000", "u-1")).toBe(held);
  });

  it("prefers an exact relay and user match", () => {
    const exact = server({ relayUrl: "http://a", usk: "EXACT", recoveryPublicKey: "UPK" });
    const other = server({ relayUrl: "http://b", usk: "OTHER", recoveryPublicKey: "UPK" });

    expect(findExistingIdentity([other, exact], "http://a", "u-1")).toBe(exact);
  });

  /*
   * The fix. `:3000` and `:8880` in front of one relay are one account, and the second sign-in must
   * inherit the root rather than start a half-identity beside the first.
   */
  it("inherits from the same account reached at a different URL", () => {
    const held = server({ relayUrl: "http://localhost:3000", usk: "USK", recoveryPublicKey: "UPK" });

    expect(findExistingIdentity([held], "http://localhost:8880", "u-1")).toBe(held);
  });

  // A different person on the same relay must never inherit: `userId` is the floor.
  it("never inherits across users", () => {
    const held = server({ relayUrl: "http://a", userId: "u-2", usk: "USK", recoveryPublicKey: "UPK" });

    expect(findExistingIdentity([held], "http://b", "u-1")).toBeUndefined();
  });

  /*
   * Two rows claiming one id with *different* recovery keys is the "two identities" confusion
   * itself. Guessing which to carry forward could seal the wrong root to this device, so it
   * declines and lets the recovery-code prompt resolve it.
   */
  it("declines when candidates disagree about the recovery key", () => {
    const one = server({ relayUrl: "http://a", usk: "A", recoveryPublicKey: "UPK-1" });
    const two = server({ relayUrl: "http://b", usk: "B", recoveryPublicKey: "UPK-2" });

    expect(findExistingIdentity([one, two], "http://c", "u-1")).toBeUndefined();
  });

  // Inheriting a membership that holds nothing would take the same dead-end branch, more slowly.
  it("ignores a membership that holds no root", () => {
    const empty = server({ relayUrl: "http://a", recoveryPublicKey: "UPK" });

    expect(findExistingIdentity([empty], "http://b", "u-1")).toBeUndefined();
  });

  // A membership recorded before `recoveryPublicKey` existed has nothing to compare, and matching
  // on the id alone is exactly the collision the key is there to rule out.
  it("ignores a membership with no recorded recovery key", () => {
    const legacy = server({ relayUrl: "http://a", usk: "USK" });

    expect(findExistingIdentity([legacy], "http://b", "u-1")).toBeUndefined();
  });
});
