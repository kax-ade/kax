import { describe, expect, it } from "vitest";
import { parseServerInvite } from "./invite.js";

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
