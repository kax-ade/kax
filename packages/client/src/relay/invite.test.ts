import { describe, expect, it } from "vitest";
import {
  classifyWorkspaceSecret,
  parseServerInvite,
  parseWorkspaceInvite,
  workspaceInviteLink,
  workspaceKeyLink,
  workspaceWebInviteLink,
} from "./invite.js";

/**
 * The link says *where* and nothing else (see invite.ts), so every accepted shape has to come out
 * as the same origin - otherwise two people invited to one server would store two different
 * `relayUrl`s for it and hold two memberships that never line up.
 */
describe("parseServerInvite", () => {
  it("reads the app's own link shape", () => {
    expect(parseServerInvite("cadre://join?relay=https://relay.example.com")).toEqual({
      relayUrl: "https://relay.example.com",
    });
  });

  it("reads a percent-encoded relay in the app's link shape", () => {
    expect(parseServerInvite("cadre://join?relay=https%3A%2F%2Frelay.example.com%2F")).toEqual({
      relayUrl: "https://relay.example.com",
    });
  });

  it("takes the origin of a web join link and drops the path", () => {
    expect(parseServerInvite("https://relay.example.com/join/AB12-CD34")).toEqual({
      relayUrl: "https://relay.example.com",
    });
  });

  it("accepts a bare host, which is what people type", () => {
    expect(parseServerInvite("  relay.example.com  ")).toEqual({ relayUrl: "https://relay.example.com" });
  });

  it("keeps a non-default port, which a self-hosted relay needs", () => {
    expect(parseServerInvite("http://localhost:8080")).toEqual({ relayUrl: "http://localhost:8080" });
  });

  /*
   * A bare host *with a port* - the shape a self-hoster is given, and the one a scheme test of
   * `/^[a-z][a-z0-9+.-]*:/` reads as the scheme `relay.example.com:` and then refuses as not-http.
   * Everything before the colon is legal in a scheme, so only what follows it can tell them apart.
   */
  it("accepts a bare host with a port", () => {
    expect(parseServerInvite("relay.example.com:8443")).toEqual({ relayUrl: "https://relay.example.com:8443" });
  });

  it("accepts a bare host with a port and a path, and drops the path", () => {
    expect(parseServerInvite("relay.example.com:8443/join/AB12")).toEqual({
      relayUrl: "https://relay.example.com:8443",
    });
  });

  // Not silently downgraded to `http://` for being loopback: a cleartext relay has to be typed as
  // one, which is `probeRelay`'s rule and not this function's to soften.
  it("still assumes https for a bare loopback address", () => {
    expect(parseServerInvite("localhost:3000")).toEqual({ relayUrl: "https://localhost:3000" });
  });

  // Our scheme, but not our join link. Nothing mints these yet, so the shape is defined here - and
  // an `cadre://open?relay=...` pasted in this box is a deep link, not an invitation.
  it("refuses a cadre link that is not a join link", () => {
    expect(parseServerInvite("cadre://open?relay=https://relay.example.com")).toEqual({
      problem: "That is not an invite link to a server.",
    });
  });

  // The authority-less spelling of the same link, which is what `new URL` makes of a non-special
  // scheme with no `//`.
  it("reads a join link written without the double slash", () => {
    expect(parseServerInvite("cadre:join?relay=https://relay.example.com")).toEqual({
      relayUrl: "https://relay.example.com",
    });
  });

  it("refuses an empty box", () => {
    expect(parseServerInvite("   ")).toEqual({ problem: "Paste an invite link or a server address." });
  });

  // The one shape that looks like an invite and is not: our scheme, no destination. Guessing an
  // origin from it would send a password somewhere nobody named.
  it("refuses our own link with no relay in it", () => {
    expect(parseServerInvite("cadre://join?code=AB12")).toEqual({
      problem: "That invite link does not name a server.",
    });
  });

  it("refuses a scheme that is not http(s)", () => {
    expect(parseServerInvite("ftp://relay.example.com")).toEqual({
      problem: "A server address has to start with https://.",
    });
  });

  it("refuses credentials in the authority", () => {
    expect(parseServerInvite("https://someone:hunter2@relay.example.com")).toEqual({
      problem: "Remove the username and password from the address.",
    });
  });
});

/**
 * The box this feeds is the one a person pastes into, and what they paste is whatever they were sent:
 * the bare code out of a chat message, or the whole link the invite page generated. Before this, the
 * link the app itself hands out was the one thing the box could not read.
 */
describe("parseWorkspaceInvite", () => {
  it("reads the code and the server out of the link the invite page hands out", () => {
    expect(parseWorkspaceInvite("cadre://join?code=wsinv_7Q2K4M9XA3TB&relay=https%3A%2F%2Frelay.example.com")).toEqual({
      code: "wsinv_7Q2K4M9XA3TB",
      relayUrl: "https://relay.example.com",
      // The parameter it came under, kept: see `workspaceKeyLink`'s cases for why that matters.
      kind: "invite",
    });
  });

  // The authority-less spelling, which is what `new URL` makes of a non-special scheme with no `//`.
  // Someone pasting a link cannot be expected to know which of the two they were handed.
  it("reads a join link written without the double slash", () => {
    expect(parseWorkspaceInvite("cadre:join?code=wsinv_ABC&relay=relay.example.com:8443")).toEqual({
      code: "wsinv_ABC",
      relayUrl: "https://relay.example.com:8443",
      kind: "invite",
    });
  });

  // A code with no server in it is good on the server you are already on, which is the common case:
  // an invite is minted by someone you are already talking to about this relay.
  it("reads a link that carries only a code", () => {
    expect(parseWorkspaceInvite("cadre://join?code=wsinv_ABC")).toEqual({ code: "wsinv_ABC", kind: "invite" });
  });

  // The one shape that looks like a workspace invite and is not: our join link with a destination and
  // nothing to redeem. That is a *server* invite, reached from "Join a server", so redeeming "" here
  // would spend a round trip to be told the empty string is not a code.
  it("refuses a join link with no code in it", () => {
    expect(parseWorkspaceInvite("cadre://join?relay=https://relay.example.com")).toEqual({
      problem: "That link does not carry an invite code.",
    });
  });

  // Our scheme, not our link. `cadre://open?code=...` is a deep link somebody pasted in the wrong box.
  it("refuses a cadre link that is not a join link", () => {
    expect(parseWorkspaceInvite("cadre://open?code=wsinv_ABC")).toEqual({
      problem: "That is not an invite link.",
    });
  });

  it("refuses a cadre link that cannot be read at all", () => {
    expect(parseWorkspaceInvite("cadre://[")).toEqual({ problem: "That invite link is not readable." });
  });

  // Readable, and names nothing. `new URL` accepts a bare `cadre://` - a non-special scheme has no
  // authority to require - so this lands on the not-a-join-link answer rather than the unreadable one.
  it("refuses our scheme with no target at all", () => {
    expect(parseWorkspaceInvite("cadre://")).toEqual({ problem: "That is not an invite link." });
  });

  // A link whose relay is unusable is refused rather than half-read: silently dropping the address and
  // redeeming the code on whatever server happens to be active is how you join the wrong workspace.
  it("refuses a join link whose server address is not usable", () => {
    expect(parseWorkspaceInvite("cadre://join?code=wsinv_ABC&relay=ftp%3A%2F%2Frelay.example.com")).toEqual({
      problem: "A server address has to start with https://.",
    });
  });

  /*
   * Verbatim, and this is the important one. Invite codes are opaque relay-minted strings; a client
   * that validated their shape would start refusing codes the relay considers perfectly good. So
   * anything that is not a `cadre:` link goes through untouched - a colon in a code included, which is
   * why `isJoinLinkAttempt` is separate from reading the link.
   */
  it("passes a bare code through unchanged", () => {
    expect(parseWorkspaceInvite("  wsinv_7Q2K4M9XA3TB  ")).toEqual({ code: "wsinv_7Q2K4M9XA3TB" });
    expect(parseWorkspaceInvite("weird:but-minted-by-the-relay")).toEqual({
      code: "weird:but-minted-by-the-relay",
    });
  });

  it("refuses an empty box", () => {
    expect(parseWorkspaceInvite("   ")).toEqual({ problem: "Paste an invite code or link." });
  });
});

/**
 * The generator and the reader are two halves of one shape, so the test that matters is the round
 * trip: a link this builds has to come back out of `parseWorkspaceInvite` as what went in, or the
 * invite page hands out links its own Join box rejects.
 */
describe("workspaceInviteLink", () => {
  it("encodes the relay url and the code", () => {
    expect(workspaceInviteLink("https://relay.example.com:8443", "wsinv_7Q2K4M9XA3TB")).toBe(
      "cadre://join?code=wsinv_7Q2K4M9XA3TB&relay=https%3A%2F%2Frelay.example.com%3A8443",
    );
  });

  it("round-trips through the reader", () => {
    expect(parseWorkspaceInvite(workspaceInviteLink("https://relay.example.com", "ws inv/+&=?"))).toEqual({
      code: "ws inv/+&=?",
      relayUrl: "https://relay.example.com",
      kind: "invite",
    });
  });

  it("round-trips clickable HTTPS /join links through parseWorkspaceInvite", () => {
    const link = workspaceWebInviteLink("https://relay.example.com:8443/", "ABCD2345EFGH6789");
    expect(link).toBe("https://relay.example.com:8443/join?code=ABCD2345EFGH6789");
    expect(parseWorkspaceInvite(link)).toEqual({
      code: "ABCD2345EFGH6789",
      relayUrl: "https://relay.example.com:8443",
      kind: "invite",
    });
    expect(parseWorkspaceInvite("https://relay.example.com/other?code=ABCD2345EFGH6789")).toEqual({
      problem: "That is not an invite link.",
    });
    expect(parseWorkspaceInvite("https://relay.example.com/join")).toEqual({
      problem: "That link does not carry an invite code.",
    });
    expect(parseWorkspaceInvite("http://relay.example.com/join?code=ABCD2345EFGH6789")).toEqual({
      problem: "An invite link must use https://.",
    });
    expect(parseWorkspaceInvite("http://localhost:3000/join?code=ABCD2345EFGH6789")).toEqual({
      code: "ABCD2345EFGH6789",
      relayUrl: "http://localhost:3000",
      kind: "invite",
    });
  });
});

/*
 * A guess about which redemption to try first, and nothing more. Every case here is about that
 * boundary: the shapes it recognises, and - the ones that matter - the shapes it does not, which have
 * to come back `"unknown"` so the caller tries both calls rather than refusing the paste.
 */
describe("classifyWorkspaceSecret", () => {
  // 10 characters of `ABCDEFGHIJKLMNOPQRSTUVWXYZ234567`, per `inviteAlphabet` in
  // `services/api/internal/org/credentials.go`.
  it("recognises an invite code", () => {
    expect(classifyWorkspaceSecret("7Q2K4MTXA3")).toBe("invite");
    expect(classifyWorkspaceSecret("  7Q2K4MTXA3  ")).toBe("invite");
    expect(classifyWorkspaceSecret("7Q2K4MTXA3BCD234")).toBe("invite");
  });

  // 32 random bytes base64url, per `newBearerToken` in `services/api/internal/server/accounts_writes.go`.
  it("recognises a workspace auth key", () => {
    const key = "a".repeat(43);
    expect(classifyWorkspaceSecret(key)).toBe("authKey");
    expect(classifyWorkspaceSecret(`
${key}
`)).toBe("authKey");
    // The `-` and `_` of base64url, and a digit, all of which a real key contains.
    expect(classifyWorkspaceSecret(`${"-_9aZ".repeat(8)}abc`)).toBe("authKey");
  });

  /*
   * The point of the whole function being a guess. Neither length, so neither call is *likelier* - but
   * a relay is free to mint something this file has never seen, and the caller's job is then to try
   * both rather than to tell the user their secret is malformed.
   */
  it("declines to guess at anything else, rather than refusing it", () => {
    for (const odd of [
      "",
      "   ",
      "wsinv_7Q2K4M9XA3TB",   // the older prefixed shape used elsewhere in these tests
      "7Q2K4MTXA",            // nine: one short of an invite code
      "7q2k4mtxa3",           // ten, lower case: base32 codes are upper
      "7Q2K4MTX01",           // ten, but `0` and `1` are not in the alphabet
      // Ten, and the alphabet deliberately omits `0`, `1`, `8` and `9` so a code read aloud has no
      // confusable pairs. A string carrying one is not a code this relay ever minted.
      "7Q2K4M9XA3",
      "a".repeat(42),
      "a".repeat(44),
      `${"a".repeat(42)}+`,   // base64, not base64url: `+` is not in the alphabet
    ]) {
      expect(classifyWorkspaceSecret(odd), odd).toBe("unknown");
    }
  });
});

/**
 * The key link is the same two halves as the invite link, so the same round trip is the test that
 * matters - and one case the invite link cannot have: a link carrying both parameters.
 */
describe("workspaceKeyLink", () => {
  it("encodes the relay url and the key under `key`, not `code`", () => {
    const key = "b".repeat(43);
    expect(workspaceKeyLink("https://relay.example.com", key)).toBe(
      `cadre://join?key=${key}&relay=https%3A%2F%2Frelay.example.com`,
    );
  });

  /*
   * `kind` is the half that makes `key=` worth having. Without it the caller is handed 43 characters
   * and has to guess from their shape what the link already told it - and its fallback for a wrong
   * guess sends a workspace **bearer key** to the invite-redeem endpoint. So the claim has to survive
   * the read.
   */
  it("round-trips through the reader, carrying the claim that it is a key", () => {
    const key = "b".repeat(43);
    expect(parseWorkspaceInvite(workspaceKeyLink("https://relay.example.com", key))).toEqual({
      code: key,
      relayUrl: "https://relay.example.com",
      kind: "authKey",
    });
  });

  it("says `invite` for the link the invite page hands out", () => {
    expect(parseWorkspaceInvite(workspaceInviteLink("https://relay.example.com", "7Q2K4MTX9A"))).toEqual({
      code: "7Q2K4MTX9A",
      relayUrl: "https://relay.example.com",
      kind: "invite",
    });
  });

  /*
   * A bare paste claims nothing, and must not be given a claim it did not make: that is what turns
   * the caller's shape guess - which is allowed to be wrong - into a refusal, which is not.
   */
  it("claims nothing for a raw paste, so the caller knows it is guessing", () => {
    expect(parseWorkspaceInvite("b".repeat(43))).toEqual({ code: "b".repeat(43) });
  });

  /*
   * Not a link this app mints, so the only requirement is that the answer cannot change what an
   * existing `code=` link does. `code` wins for that reason alone.
   */
  it("prefers `code` when a link somehow carries both", () => {
    expect(parseWorkspaceInvite(`cadre://join?code=7Q2K4M9XA3&key=${"b".repeat(43)}`)).toEqual({
      code: "7Q2K4M9XA3",
      kind: "invite",
    });
  });
});
