import { describe, expect, it } from "vitest";
import { isInsecureRelayUrl, probeRelay } from "./version.js";

/** A `fetch` that answers one canned response and records where it was called. */
function stubFetch(
  handler: (url: string) => { status?: number; body?: unknown; finalUrl?: string } | Error,
): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const answer = handler(url);
    if (answer instanceof Error) throw answer;
    return {
      ok: (answer.status ?? 200) >= 200 && (answer.status ?? 200) < 300,
      status: answer.status ?? 200,
      url: answer.finalUrl ?? url,
      json: async () => answer.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

const cadreBody = { product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" };

describe("probeRelay", () => {
  it("accepts a relay that answers the marker", async () => {
    const { fetch, calls } = stubFetch(() => ({ body: cadreBody }));

    const result = await probeRelay("https://relay.example.com", { fetchImpl: fetch, clientVersion: "0.1.0" });

    expect(result).toEqual({
      kind: "ok",
      url: "https://relay.example.com",
      apiVersion: "0.1.0",
      minClientVersion: "0.1.0",
      insecure: false,
    });
    expect(calls).toEqual(["https://relay.example.com/version"]);
  });

  it("trims a trailing slash so the origin is not doubled", async () => {
    const { fetch, calls } = stubFetch(() => ({ body: cadreBody }));
    await probeRelay("https://relay.example.com///", { fetchImpl: fetch, clientVersion: "0.1.0" });
    expect(calls).toEqual(["https://relay.example.com/version"]);
  });

  it.each(["relay.example.com", "relay.example.com:9443", "localhost:9443", "[::1]:9443"])("assumes https for a bare address (%s)", async (address) => {
    const { fetch, calls } = stubFetch(() => ({ body: cadreBody }));
    const result = await probeRelay(address, { fetchImpl: fetch, clientVersion: "0.1.0" });
    expect(calls).toEqual([`https://${address}/version`]);
    expect(result).toMatchObject({ kind: "ok", url: `https://${address}` });
  });

  it("reports an unreachable host separately from a wrong one", async () => {
    const { fetch } = stubFetch(() => new TypeError("Failed to fetch"));
    const result = await probeRelay("https://nowhere.example", { fetchImpl: fetch, clientVersion: "0.1.0" });
    expect(result.kind).toBe("unreachable");
  });

  it("treats an origin without the marker as not a relay", async () => {
    const { fetch } = stubFetch(() => ({ body: { hello: "world" } }));
    const result = await probeRelay("https://example.com", { fetchImpl: fetch, clientVersion: "0.1.0" });
    expect(result.kind).toBe("not-cadre");
  });

  it("treats a 404 as not a relay rather than as an outage", async () => {
    // An origin old enough to lack /version lacks everything else this flow needs, so
    // "try again later" would be the wrong thing to tell someone.
    const { fetch } = stubFetch(() => ({ status: 404 }));
    const result = await probeRelay("https://old.example.com", { fetchImpl: fetch, clientVersion: "0.1.0" });
    expect(result.kind).toBe("not-cadre");
  });

  it("reports a server error as unreachable, which is the honest answer", async () => {
    const { fetch } = stubFetch(() => ({ status: 503 }));
    const result = await probeRelay("https://sick.example.com", { fetchImpl: fetch, clientVersion: "0.1.0" });
    expect(result.kind).toBe("unreachable");
  });

  it("refuses a relay that needs a newer client", async () => {
    const { fetch } = stubFetch(() => ({
      body: { ...cadreBody, minClientVersion: "0.9.0" },
    }));
    const result = await probeRelay("https://new.example.com", { fetchImpl: fetch, clientVersion: "0.2.0" });
    expect(result).toMatchObject({ kind: "incompatible", minClientVersion: "0.9.0" });
  });

  it("lets an unversioned developer build through", async () => {
    // Refusing here would be a self-inflicted outage: the check exists to explain a real
    // incompatibility to a real user, not to enforce anything.
    const { fetch } = stubFetch(() => ({ body: { ...cadreBody, minClientVersion: "9.9.9" } }));
    const result = await probeRelay("https://new.example.com", { fetchImpl: fetch, clientVersion: "dev" });
    expect(result.kind).toBe("ok");
  });

  // The probe is the step immediately before a password is typed, so the origin it blesses
  // is the origin that receives the password. Everything below is about that.
  describe("what it refuses to bless", () => {
    it("refuses a cross-origin redirect", async () => {
      // The attack: a hostile origin redirects only /version to a real relay, passes the
      // probe, and then receives the credentials itself.
      const { fetch } = stubFetch(() => ({
        body: cadreBody,
        finalUrl: "https://real-relay.example.com/version",
      }));
      const result = await probeRelay("https://hostile.example.com", { fetchImpl: fetch, clientVersion: "0.1.0" });
      expect(result.kind).toBe("not-cadre");
    });

    it("allows the http-to-https upgrade of the same host", async () => {
      const { fetch } = stubFetch(() => ({
        body: cadreBody,
        finalUrl: "https://relay.example.com/version",
      }));
      const result = await probeRelay("http://relay.example.com", { fetchImpl: fetch, clientVersion: "0.1.0" });
      expect(result).toMatchObject({ kind: "ok", url: "https://relay.example.com" });
    });

    // The version of this test that only passed `allowUpgrade: false` is what let a real
    // defect through: the production default is `true`, and under it a remote http origin that
    // answered /version directly was blessed and then handed the password in cleartext. This
    // one exercises the default.
    it("refuses a remote http relay under the production default", async () => {
      const { fetch } = stubFetch(() => ({ body: cadreBody }));
      const result = await probeRelay("http://relay.example.com", { fetchImpl: fetch, clientVersion: "0.1.0" });
      expect(result).toEqual({ kind: "insecure", url: "http://relay.example.com" });
    });

    it("refuses a relay that redirects http to more http", async () => {
      const { fetch } = stubFetch(() => ({ body: cadreBody, finalUrl: "http://elsewhere.example.com/version" }));
      const result = await probeRelay("http://relay.example.com", { fetchImpl: fetch, clientVersion: "0.1.0" });
      expect(result.kind).not.toBe("ok");
    });

    it("refuses cleartext to a remote host", async () => {
      const { fetch, calls } = stubFetch(() => ({ body: cadreBody }));
      const result = await probeRelay("http://relay.example.com", {
        fetchImpl: fetch,
        clientVersion: "0.1.0",
        allowUpgrade: false,
      });
      expect(result).toEqual({ kind: "insecure", url: "http://relay.example.com" });
      expect(calls).toEqual([]);
    });

    it("allows cleartext to loopback, which is every dev relay", async () => {
      const { fetch } = stubFetch(() => ({ body: cadreBody }));
      for (const host of ["http://localhost:7878", "http://127.0.0.1:7878", "http://[::1]:7878"]) {
        const result = await probeRelay(host, { fetchImpl: fetch, clientVersion: "0.1.0", allowUpgrade: false });
        expect(result.kind, host).toBe("ok");
      }
    });

    it("refuses a URL carrying credentials, a query or a fragment", async () => {
      const { fetch, calls } = stubFetch(() => ({ body: cadreBody }));
      for (const url of [
        "https://user:pw@relay.example.com",
        "https://relay.example.com?next=evil",
        "https://relay.example.com#tok",
      ]) {
        const result = await probeRelay(url, { fetchImpl: fetch, clientVersion: "0.1.0" });
        expect(result.kind, url).toBe("malformed");
      }
      expect(calls).toEqual([]);
    });

    it.each(["file:///etc/passwd", "mailto:user@example.test", "javascript:alert(1)"])("refuses a non-http scheme (%s)", async (address) => {
      const { fetch, calls } = stubFetch(() => ({ body: cadreBody }));
      const result = await probeRelay(address, { fetchImpl: fetch, clientVersion: "0.1.0" });
      expect(result.kind).toBe("malformed");
      expect(calls).toEqual([]);
    });

    it("refuses an empty address", async () => {
      const { fetch } = stubFetch(() => ({ body: cadreBody }));
      expect((await probeRelay("   ", { fetchImpl: fetch, clientVersion: "0.1.0" })).kind).toBe("malformed");
    });
  });

  /*
   * `allowInsecure` is a user's answer to the warning above, not a relaxation of the probe. So
   * every case here is about what it does *not* change: it lets cleartext through and leaves
   * the rest of the refusals standing, and it never lets the fact go unrecorded.
   */
  describe("continuing over cleartext on purpose", () => {
    it("blesses a remote http relay, and says on the way out that it is cleartext", async () => {
      const { fetch, calls } = stubFetch(() => ({ body: cadreBody }));
      const result = await probeRelay("http://relay.example.com", {
        fetchImpl: fetch,
        clientVersion: "0.1.0",
        allowInsecure: true,
      });
      expect(result).toEqual({
        kind: "ok",
        url: "http://relay.example.com",
        apiVersion: "0.1.0",
        minClientVersion: "0.1.0",
        insecure: true,
      });
      expect(calls).toEqual(["http://relay.example.com/version"]);
    });

    // The whole reason the click-through re-probes instead of resolving the URL it was already
    // holding: the refusal happens before the body is read, so at the moment the warning is on
    // screen nothing has established that the origin is a relay at all.
    it("still refuses an origin that is not a CADRE relay", async () => {
      const { fetch } = stubFetch(() => ({ body: { hello: "world" } }));
      const result = await probeRelay("http://impostor.example.com", {
        fetchImpl: fetch,
        clientVersion: "0.1.0",
        allowInsecure: true,
      });
      expect(result.kind).toBe("not-cadre");
    });

    it("still refuses a cross-origin redirect", async () => {
      const { fetch } = stubFetch(() => ({ body: cadreBody, finalUrl: "http://elsewhere.example.com/version" }));
      const result = await probeRelay("http://relay.example.com", {
        fetchImpl: fetch,
        clientVersion: "0.1.0",
        allowInsecure: true,
      });
      expect(result.kind).toBe("not-cadre");
    });

    it("still refuses a malformed address, without reaching the network", async () => {
      const { fetch, calls } = stubFetch(() => ({ body: cadreBody }));
      const result = await probeRelay("http://relay.example.com?next=evil", {
        fetchImpl: fetch,
        clientVersion: "0.1.0",
        allowInsecure: true,
      });
      expect(result.kind).toBe("malformed");
      expect(calls).toEqual([]);
    });

    it("still refuses a client too old for the relay", async () => {
      const { fetch } = stubFetch(() => ({ body: { ...cadreBody, minClientVersion: "9.0.0" } }));
      const result = await probeRelay("http://relay.example.com", {
        fetchImpl: fetch,
        clientVersion: "0.1.0",
        allowInsecure: true,
      });
      expect(result.kind).toBe("incompatible");
    });

    // An origin that turned out to be https after all is not "insecurely joined" merely
    // because the user was willing. The flag reports the wire, not the intent.
    it("does not stamp an https relay as insecure just because it was allowed", async () => {
      const { fetch } = stubFetch(() => ({ body: cadreBody, finalUrl: "https://relay.example.com/version" }));
      const result = await probeRelay("http://relay.example.com", {
        fetchImpl: fetch,
        clientVersion: "0.1.0",
        allowInsecure: true,
      });
      expect(result).toMatchObject({ kind: "ok", url: "https://relay.example.com", insecure: false });
    });
  });
});

describe("isInsecureRelayUrl", () => {
  it("is true only for cleartext to a host that is not loopback", () => {
    expect(isInsecureRelayUrl("http://relay.example.com")).toBe(true);
    expect(isInsecureRelayUrl("http://192.168.1.9:7878")).toBe(true);
    expect(isInsecureRelayUrl("https://relay.example.com")).toBe(false);
    for (const loopback of ["http://localhost:7878", "http://127.0.0.1:7878", "http://[::1]:7878"]) {
      expect(isInsecureRelayUrl(loopback), loopback).toBe(false);
    }
  });

  it("says nothing about an address it cannot parse", () => {
    expect(isInsecureRelayUrl("not a url")).toBe(false);
  });
});
