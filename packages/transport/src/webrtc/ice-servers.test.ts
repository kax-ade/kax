import { describe, expect, it } from "vitest";
import { toNdcIceServers } from "./ice-servers.js";

describe("toNdcIceServers", () => {
  it("passes STUN urls through as strings", () => {
    expect(toNdcIceServers([{ urls: ["stun:relay.example:3478"] }])).toEqual(["stun:relay.example:3478"]);
  });

  it("converts TURN urls to credentialed objects (colon-safe usernames)", () => {
    const servers = [{ urls: ["turn:relay.example:3478"], username: "1700000000:u-1", credential: "c2VjcmV0" }];
    expect(toNdcIceServers(servers)).toEqual([
      { hostname: "relay.example", port: 3478, username: "1700000000:u-1", password: "c2VjcmV0", relayType: "TurnUdp" },
    ]);
  });

  it("maps turns: to TurnTls and ?transport=tcp to TurnTcp", () => {
    const servers = [{ urls: ["turns:relay.example:5349", "turn:relay.example:3478?transport=tcp"], username: "u", credential: "p" }];
    expect(toNdcIceServers(servers)).toEqual([
      { hostname: "relay.example", port: 5349, username: "u", password: "p", relayType: "TurnTls" },
      { hostname: "relay.example", port: 3478, username: "u", password: "p", relayType: "TurnTcp" },
    ]);
  });

  it("skips TURN urls without credentials and unparseable urls", () => {
    expect(toNdcIceServers([{ urls: ["turn:relay.example:3478"] }, { urls: ["not-a-url"] }])).toEqual([]);
  });
});
