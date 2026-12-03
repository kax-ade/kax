import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { deriveServerId, type JoinedServer } from "../store/context.js";
import { MIN_BODY_TEXT_CONTRAST, contrastRatio, parseRgb } from "../theme/contrast.js";
import { clearAvatarCache } from "../relay/avatar.js";
import { AVATAR_PALETTE, Avatar, avatarColorIndex } from "./Avatar.js";

function noop(): Controller {
  return {} as unknown as Controller;
}

/*
  jsdom implements neither half of the object-URL API, and both are load-bearing here: the fetch path
  ends in `createObjectURL`, and dropping the cache between cases ends in `revokeObjectURL`. Defined
  rather than mocked away, so `vi.spyOn` below has something to stand on and so a leaked revoke does
  not surface as an unhandled rejection in whichever case happens to run next.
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

/**
 * A store with one relay membership signed in, which is what `useAvatarUrl` needs before it will
 * fetch anything at all: it reads the active server for a base URL and the active context's
 * identity for a bearer.
 */
function signedInStore() {
  const server: JoinedServer = {
    serverId: deriveServerId({ relayUrl: "https://relay.test", userId: "u-me" }),
    relayUrl: "https://relay.test",
    userId: "u-me",
    publicKey: "pk",
    secretKey: "sk",
    displayName: "Me",
  };
  const store = createSessionStore();
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  store.getState().patchContext(server.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = "tok";
  });
  return store;
}

function renderAvatar(store: ReturnType<typeof createSessionStore>, node: React.ReactElement) {
  return render(<AppProvider value={{ store, controller: noop() }}>{node}</AppProvider>);
}

afterEach(() => {
  clearAvatarCache();
});

describe("the avatar palette", () => {
  /*
    The reason the palette is hard-coded rather than derived from theme tokens, asserted.

    A user-installable theme can set `--accent` to anything (`theme/schema.ts` accepts any non-empty
    string), so a fill taken from a token is a fill whose legibility a stranger decides. These ten
    pairs are the app's own, and this is the check that keeps them readable - the same floor
    `paletteContrastFailures` holds the rest of the UI to.
  */
  it("draws every letter at body-text contrast on its own fill", () => {
    const unreadable = AVATAR_PALETTE.filter((pair) => {
      const bg = parseRgb(pair.bg);
      const fg = parseRgb(pair.fg);
      // An unparseable entry is a failure, not a skip: it would be measured by nothing at all.
      if (bg === undefined || fg === undefined) return true;
      return contrastRatio(fg, bg) < MIN_BODY_TEXT_CONTRAST;
    });
    expect(unreadable).toEqual([]);
  });

  /*
    The colour is a property of the *id*, and this is what that buys.

    Somebody renaming themselves must not become a different-coloured stranger to everyone watching,
    and two clients must agree on a colour the relay never sends. Both fall out of hashing the id, so
    both are pinned here - the second by hashing rather than by rendering, since "every client agrees"
    is a claim about the function, not about React.
  */
  it("gives one person one colour, whatever they are called", () => {
    expect(avatarColorIndex("u-1")).toBe(avatarColorIndex("u-1"));
    const { rerender } = renderAvatar(signedInStore(), <Avatar userId="u-1" name="Alice" />);
    const before = screen.getByText("A").style.backgroundColor;
    rerender(
      <AppProvider value={{ store: signedInStore(), controller: noop() }}>
        <Avatar userId="u-1" name="Roberta" />
      </AppProvider>,
    );
    expect(screen.getByText("R").style.backgroundColor).toBe(before);
  });

  /*
    FNV rather than a sum of char codes. Relay ids are cuids, so they are near-identical by
    construction - every one begins `cm` and differs late - and a sum spreads those so badly that a
    whole roster can land on one fill. Ten sequential ids using at least four of ten colours is a
    loose floor that a summing hash fails outright.
  */
  it("spreads near-identical ids across the palette", () => {
    const used = new Set(Array.from({ length: 10 }, (_, i) => avatarColorIndex(`cmfx000000${i}`)));
    expect(used.size).toBeGreaterThanOrEqual(4);
  });
});

describe("Avatar", () => {
  it("draws the initial when the person has no picture, and never asks for one", () => {
    const fetchImpl = vi.fn();
    renderAvatar(signedInStore(), <Avatar userId="u-1" name="Alice Nguyen" fetchImpl={fetchImpl as unknown as typeof fetch} />);

    expect(screen.getByText("A")).toBeDefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("draws the picture once a version token resolves", async () => {
    const objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pic");
    const fetchImpl = vi.fn(async () => new Response(new Blob(["png"]), { status: 200 }));

    renderAvatar(
      signedInStore(),
      <Avatar userId="u-1" name="Alice" avatar="v1" fetchImpl={fetchImpl as unknown as typeof fetch} />,
    );

    const img = await screen.findByRole("presentation", { hidden: true });
    expect(img.getAttribute("src")).toBe("blob:pic");
    // The `alt` is empty and the wrapper is `aria-hidden`, because every caller already names the
    // person in text beside it. A picture announced as "Alice, image" is the duplicate-label reading.
    expect(img.getAttribute("alt")).toBe("");
    objectUrl.mockRestore();
  });

  it("shows the next person's initial while their picture loads", async () => {
    const store = signedInStore();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Blob(["png"])))
      .mockImplementation(() => new Promise(() => {}));
    const { rerender } = renderAvatar(
      store,
      <Avatar userId="u-1" name="Alice" avatar="v1" fetchImpl={fetchImpl as unknown as typeof fetch} />,
    );
    await screen.findByRole("presentation", { hidden: true });

    rerender(
      <AppProvider value={{ store, controller: noop() }}>
        <Avatar userId="u-2" name="Bob" avatar="v1" fetchImpl={fetchImpl as unknown as typeof fetch} />
      </AppProvider>,
    );
    expect(screen.queryByRole("presentation", { hidden: true })).toBeNull();
    expect(screen.getByText("B")).toBeDefined();
  });

  /*
    A relay that will not serve the bytes must leave a letter, not a broken image.

    This is the case the whole `undefined`-means-initials contract exists for: the roster said there
    is a picture, so a component that trusted the token would render an `<img>` pointing at nothing.
  */
  it("falls back to the initial when the fetch fails", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 500 }));

    renderAvatar(
      signedInStore(),
      <Avatar userId="u-1" name="Alice" avatar="v1" fetchImpl={fetchImpl as unknown as typeof fetch} />,
    );

    await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    expect(screen.getByText("A")).toBeDefined();
    expect(screen.queryByRole("presentation", { hidden: true })).toBeNull();
  });

  /** The settings seam: a caller holding bytes already wins over the roster's token. */
  it("prefers a picture the caller passes in", () => {
    const fetchImpl = vi.fn();
    renderAvatar(
      signedInStore(),
      <Avatar userId="u-1" name="Alice" imageUrl="blob:mine" fetchImpl={fetchImpl as unknown as typeof fetch} />,
    );

    expect(screen.getByRole("presentation", { hidden: true }).getAttribute("src")).toBe("blob:mine");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
