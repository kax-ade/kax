import { describe, expect, it } from "vitest";
import { collapseDuplicateIdentities, sameAccount } from "./context.js";
import type { JoinedServer, PinnedWorkspace } from "./context.js";

/**
 * One account reached at two addresses is one account — §1.2 of the multi-machine identity design.
 *
 * The observed shape, which every case here is a variation of: two rows with the same `userId` and
 * the same `recoveryPublicKey`, one for `http://localhost:3000` and one for
 * `http://localhost:8880` (a vite dev port and the gateway in front of the same services), the
 * second holding no root. `deriveServerId` keys on `relayUrl + userId`, so a URL difference alone
 * manufactured a duplicate identity — and the duplicate was the half-identity.
 */
const UPK = "L5umaE06hNRWxlIoSon0AKo95XIf4oQP/jCrLJk8jnI=";
const OTHER_UPK = "5dc35fmmk4uBIQAfDTw2u4FkTvQrd20HV5oGbEslO4c=";

function row(over: Partial<JoinedServer> = {}): JoinedServer {
  const relayUrl = over.relayUrl ?? "http://localhost:3000";
  const userId = over.userId ?? "u-1";
  return {
    // `deriveServerId`'s output spelled out, so a case reads as the stored data it stands for.
    serverId: `${relayUrl}#${userId}`,
    relayUrl,
    userId,
    publicKey: "dev-pub",
    secretKey: "dev-sec",
    displayName: "Ada",
    recoveryPublicKey: UPK,
    ...over,
  };
}

describe("sameAccount", () => {
  it("matches one account reached at two addresses", () => {
    expect(sameAccount(row(), row({ relayUrl: "http://localhost:8880" }))).toBe(true);
  });

  /*
   * `userId` alone is deliberately not enough. It is a relay-minted cuid, so a second relay is free
   * to claim any id it likes -- matching on it would let one relay's answer be folded into
   * another's row, taking that membership's pins and transcript pool with it.
   */
  it("refuses a matching user id with a different recovery key", () => {
    expect(sameAccount(row(), row({ relayUrl: "http://b.test", recoveryPublicKey: OTHER_UPK }))).toBe(false);
  });

  // And the recovery key alone is not enough either: it is unique per user, so agreeing about a key
  // while disagreeing about who holds it is two accounts, not one.
  it("refuses a matching recovery key under a different user", () => {
    expect(sameAccount(row(), row({ userId: "u-2" }))).toBe(false);
  });

  /*
   * A row with no recovery key never matches. It has not been through provisioning, so there is
   * nothing to compare -- and treating absent-as-equal would merge every un-provisioned row on
   * every relay into one, which is the worst possible reading of "no evidence".
   */
  it.each([
    ["both absent", undefined, undefined],
    ["one absent", UPK, undefined],
    ["both empty", "", ""],
  ])("refuses when the recovery key is missing (%s)", (_name, a, b) => {
    expect(
      sameAccount(
        { userId: "u-1", recoveryPublicKey: a },
        { userId: "u-1", recoveryPublicKey: b },
      ),
    ).toBe(false);
  });
});

describe("collapseDuplicateIdentities", () => {
  it("leaves a list with no duplicates exactly as it was", () => {
    const servers = [row(), row({ userId: "u-2", recoveryPublicKey: OTHER_UPK })];
    const result = collapseDuplicateIdentities(servers, [], "http://localhost:3000#u-1");

    expect(result.collapsed).toBe(false);
    // The same array, not a copy: `collapsed: false` is what stops `loadSettings` writing the blob
    // back, so a pass that quietly rebuilt everything would mark every boot as an upgrade.
    expect(result.servers).toBe(servers);
  });

  /*
   * **The survivor is the row that holds the root**, whichever order they are stored in. A duplicate
   * pair is asymmetric in exactly one way that matters -- one of them can open the account's
   * archives -- and keeping the wrong one turns a cosmetic duplicate into a real loss of reach.
   */
  it("keeps the root when it is on the second row", () => {
    const rootless = row({ relayUrl: "http://localhost:3000" });
    const holder = row({ relayUrl: "http://localhost:8880", usk: "root", recoverySecretKey: "root" });

    const result = collapseDuplicateIdentities([rootless, holder], []);

    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]?.usk).toBe("root");
    // The *earlier* row's id, so pins already filed under it do not have to move.
    expect(result.servers[0]?.serverId).toBe(rootless.serverId);
  });

  it("keeps the root when it is on the first row", () => {
    const holder = row({ usk: "root", recoverySecretKey: "root" });
    const rootless = row({ relayUrl: "http://localhost:8880" });

    const result = collapseDuplicateIdentities([holder, rootless], []);

    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]?.usk).toBe("root");
    expect(result.servers[0]?.serverId).toBe(holder.serverId);
  });

  /*
   * Pins move with the row that is dropped. Without this the collapse would silently orphan every
   * workspace the second address had pinned -- the same failure `addServer` avoids by keeping the
   * stored `serverId` when it merges rather than honouring the incoming one.
   */
  it("moves the dropped row's pins onto the survivor", () => {
    const kept = row({ usk: "root" });
    const dropped = row({ relayUrl: "http://localhost:8880" });
    const pins: PinnedWorkspace[] = [
      { serverId: dropped.serverId, workspaceId: "w-1", name: "Design" },
    ];

    const result = collapseDuplicateIdentities([kept, dropped], pins);

    expect(result.pinnedWorkspaces).toEqual([
      { serverId: kept.serverId, workspaceId: "w-1", name: "Design" },
    ]);
  });

  // Two rows for one (server, workspace) is a rail that draws the same workspace twice, so the
  // collision is discarded rather than carried.
  it("does not duplicate a pin the survivor already has", () => {
    const kept = row({ usk: "root" });
    const dropped = row({ relayUrl: "http://localhost:8880" });
    const pins: PinnedWorkspace[] = [
      { serverId: kept.serverId, workspaceId: "w-1", name: "Design" },
      { serverId: dropped.serverId, workspaceId: "w-1", name: "Design (other url)" },
    ];

    const result = collapseDuplicateIdentities([kept, dropped], pins);

    expect(result.pinnedWorkspaces).toHaveLength(1);
    expect(result.pinnedWorkspaces[0]?.name).toBe("Design");
  });

  // A restored context id naming the dropped row has to move too, or the first boot after the
  // collapse lands nowhere and falls back to Local.
  it("repoints a last context id that named the dropped row", () => {
    const kept = row({ usk: "root" });
    const dropped = row({ relayUrl: "http://localhost:8880" });

    const result = collapseDuplicateIdentities([kept, dropped], [], dropped.serverId);

    expect(result.lastContextId).toBe(kept.serverId);
  });

  it("leaves a last context id that named something else alone", () => {
    const kept = row({ usk: "root" });
    const dropped = row({ relayUrl: "http://localhost:8880" });

    const result = collapseDuplicateIdentities([kept, dropped], [], "local");

    expect(result.lastContextId).toBe("local");
  });

  /*
   * `usk: ""` must not read as "no root". Raised in review, and it was a real defect: the test was
   * `usk ?? recoverySecretKey`, and `??` stops at the empty string -- so a row carrying an empty
   * `usk` beside a real `recoverySecretKey` looked rootless and could be dropped in favour of a
   * genuinely empty one, discarding the only copy of the account root.
   *
   * `serverFromAccount` maps `""` to `undefined`, so the machine store cannot produce this shape;
   * the `localStorage` blob is a *cast* rather than a parse, so a legacy or hand-edited document can.
   */
  it("treats an empty usk beside a real recovery secret as holding the root", () => {
    const halfEmpty = row({ relayUrl: "http://a.test", usk: "", recoverySecretKey: "root" });
    const rootless = row({ relayUrl: "http://b.test" });

    const result = collapseDuplicateIdentities([rootless, halfEmpty], []);

    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]?.recoverySecretKey).toBe("root");
  });

  /*
   * The survivor's `(publicKey, secretKey, deviceId)` triple is never split.
   *
   * A sign-in mints a fresh device keypair, so the two rows are two device registrations for one
   * machine. Mixing a `serverId` from one row with a device key from another would produce a
   * membership that authenticates as a device the relay files under a different id -- a failure with
   * no good error message. Raised in review as possible key loss; the abandoned registration is the
   * point of collapsing, but the *coherence* of what survives is not negotiable.
   */
  it("keeps the promoted row's device identity intact", () => {
    const rootless = row({
      relayUrl: "http://a.test", publicKey: "pub-a", secretKey: "sec-a", deviceId: "d-a",
    });
    const holder = row({
      relayUrl: "http://b.test", publicKey: "pub-b", secretKey: "sec-b", deviceId: "d-b",
      usk: "root", recoverySecretKey: "root",
    });

    const result = collapseDuplicateIdentities([rootless, holder], []);

    const kept = result.servers[0];
    expect(kept).toMatchObject({ publicKey: "pub-b", secretKey: "sec-b", deviceId: "d-b" });
    // The dropped row's id, so its pins did not have to move -- and nothing of its device with it.
    expect(kept?.serverId).toBe(rootless.serverId);
  });

  // Three addresses for one account is the same case, and the fold has to be transitive: each new
  // row is compared against what has been *kept*, not against its immediate predecessor.
  it("folds three addresses for one account into one row", () => {
    const result = collapseDuplicateIdentities(
      [
        row({ relayUrl: "http://a.test" }),
        row({ relayUrl: "http://b.test", usk: "root" }),
        row({ relayUrl: "http://c.test" }),
      ],
      [],
    );

    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]?.usk).toBe("root");
  });
});
