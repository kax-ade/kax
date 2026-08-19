import { describe, expect, it } from "vitest";
import { parseServerInvite, parseWorkspaceInvite, workspaceInviteLink } from "./invite.js";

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
    });
  });

  // The authority-less spelling, which is what `new URL` makes of a non-special scheme with no `//`.
  // Someone pasting a link cannot be expected to know which of the two they were handed.
  it("reads a join link written without the double slash", () => {
    expect(parseWorkspaceInvite("cadre:join?code=wsinv_ABC&relay=relay.example.com:8443")).toEqual({
      code: "wsinv_ABC",
      relayUrl: "https://relay.example.com:8443",
    });
  });

  // A code with no server in it is good on the server you are already on, which is the common case:
  // an invite is minted by someone you are already talking to about this relay.
  it("reads a link that carries only a code", () => {
    expect(parseWorkspaceInvite("cadre://join?code=wsinv_ABC")).toEqual({ code: "wsinv_ABC" });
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
    });
  });
});
