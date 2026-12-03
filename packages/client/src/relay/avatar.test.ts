import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAvatarCache, fetchAvatarBlobUrl, fetchCurrentAvatarUrl } from "./avatar.js";

/*
  The read half of `relay/avatar.ts`, and specifically the three things about it that are not
  visible from a component test: what URL goes on the wire, what the browser is told to do with the
  response, and what happens to the blob URL a superseded version was holding.

  jsdom has neither object-URL function, so both are defined here rather than mocked away -- the
  module calls `revokeObjectURL` from a deferred `.then`, and an undefined function there would
  surface as an unhandled rejection in whichever case ran next.
*/
/*
  Defined **unconditionally**, and as configurable own properties, rather than with `??=`.

  `??=` assumes the runtime does not already have these, which is a claim about jsdom that the
  process outside jsdom can falsify: Node has had `URL.createObjectURL` since v16, so whether the
  name is already taken -- and by what -- varies with the Node the suite happens to run under. When
  the native survives, `vi.spyOn` below is spying on a function that expects a `node:buffer` Blob and
  is handed a jsdom one, so it throws; `fetchAvatarBlobUrl` catches, returns `undefined`, and the
  failures read as "no picture was drawn" rather than as "this stub did not take".

  That is precisely what happened: green on Node 26 locally, four failures on Node 22 in CI, same
  commit. `defineProperty` makes the spy target a plain, configurable, writable own property in
  every runtime, so the test depends on nothing the environment supplies.
*/
Object.defineProperty(URL, "createObjectURL", {
  value: () => "blob:stub",
  writable: true,
  configurable: true,
});
Object.defineProperty(URL, "revokeObjectURL", {
  value: () => {},
  writable: true,
  configurable: true,
});

/** One 200 per call, with a distinct blob URL each time so a revoke can be attributed. */
function servingBytes() {
  return vi.fn(async () => new Response(new Blob(["png"]), { status: 200 })) as unknown as typeof fetch;
}

describe("relay avatar reads", () => {
  let created: string[];
  let revoked: string[];

  beforeEach(() => {
    created = [];
    revoked = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:${created.length + 1}`;
      created.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => void revoked.push(url));
  });

  afterEach(() => {
    clearAvatarCache();
    vi.restoreAllMocks();
  });

  /*
    The version belongs in the URL, and that is a correctness property rather than a nicety.

    The route answers `immutable` for a year only when `?v=` matches the bytes it is about to send.
    A reader that knew the version and asked without it would be told to revalidate every time --
    which is the *safe* direction, but it also means the whole point of the token (one request per
    picture, forever) quietly stops working.
  */
  it("asks for the version it was given, and lets the browser cache that URL", async () => {
    const fetchImpl = servingBytes();
    await fetchAvatarBlobUrl("https://relay.test/", "tok", "u-1", "v1", fetchImpl);

    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://relay.test/users/u-1/avatar?v=v1");
    // No `cache` override: a content-addressed URL is exactly the one the browser should keep.
    expect(init.cache).toBeUndefined();
    expect(init.headers).toEqual({ authorization: "Bearer tok" });
  });

  /*
    The versionless read is the opposite case and needs `no-store` to be correct at all.

    This is the settings row reading its own picture. It has no version to ask by -- there is no
    roster to learn one from -- so its URL never changes, and a browser that cached the response
    would go on showing the user a picture they have just replaced. The in-memory cache below cannot
    help: the stale copy is in the HTTP cache, one layer further down.
  */
  it("opts the versionless read out of the browser cache", async () => {
    const fetchImpl = servingBytes();
    await fetchCurrentAvatarUrl("https://relay.test", "tok", "u-1", fetchImpl);

    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://relay.test/users/u-1/avatar");
    expect(init.cache).toBe("no-store");
  });

  it("serves a repeat read of the same version from the cache", async () => {
    const fetchImpl = servingBytes();
    const first = await fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v1", fetchImpl);
    const second = await fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v1", fetchImpl);

    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  /*
    A new version revokes the old one's blob URL.

    Without this the map was append-only for everybody except yourself: `forgetAvatars` is only ever
    called for your own upload, so a colleague who changed their picture four times over a long
    session left four decoded images alive in the tab, under keys nothing would ever ask for again.
  */
  it("revokes the superseded version rather than leaking it", async () => {
    const fetchImpl = servingBytes();
    const old = await fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v1", fetchImpl);
    const fresh = await fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v2", fetchImpl);

    expect(fresh).not.toBe(old);
    // Deferred to the settled promise, so the assertion waits a microtask for it.
    await Promise.resolve();
    expect(revoked).toEqual([old]);
    // And the old key is gone, so a component still holding v1 refetches rather than being handed a
    // URL that has just been revoked.
    await fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v1", fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  /*
    The eviction is by person, not by prefix-of-an-id.

    `u-1` is a prefix of `u-12`, so a drop keyed on the id alone would clear a *different* colleague
    every time somebody with a shorter id changed their picture. The separator is what makes the
    prefix exact, and this is the case that says so.
  */
  it("leaves another user whose id merely starts the same alone", async () => {
    const fetchImpl = servingBytes();
    const neighbour = await fetchAvatarBlobUrl("https://relay.test", "tok", "u-12", "v1", fetchImpl);
    await fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v2", fetchImpl);

    await Promise.resolve();
    expect(revoked).not.toContain(neighbour);
    expect(await fetchAvatarBlobUrl("https://relay.test", "tok", "u-12", "v1", fetchImpl)).toBe(neighbour);
  });

  it("does not cache a failure, so the next roster retries", async () => {
    const failing = vi.fn(async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
    expect(await fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v1", failing)).toBeUndefined();
    expect(await fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v1", failing)).toBeUndefined();
    expect(failing).toHaveBeenCalledTimes(2);
    expect(created).toEqual([]);
  });

  it("resolves concurrent requests for the same failed avatar to initials", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("offline"));
    const read = () =>
      fetchAvatarBlobUrl("https://relay.test", "tok", "u-1", "v1", fetchImpl as unknown as typeof fetch);

    await expect(Promise.all([read(), read()])).resolves.toEqual([undefined, undefined]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
