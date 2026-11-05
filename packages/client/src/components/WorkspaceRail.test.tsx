import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { emptyContext, type JoinedServer } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { WorkspaceRail } from "./WorkspaceRail.js";

/** The rail with remote workspaces switched on, which is what everything but the last case is about. */
function remoteStore() {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: true });
  return store;
}

function controllerWithSpy() {
  const switchContext = vi.fn(async () => {});
  return {
    controller: { switchContext } as unknown as Controller,
    switchContext,
  };
}

/**
 * Joins a server. `org` is what the relay said you have there; omit it for a server that is known
 * but not connected, which is the state the rail's pin fallback exists for.
 */
function seedServer(
  store: ReturnType<typeof createSessionStore>,
  server: JoinedServer,
  org?: OrgTree,
) {
  // Keyed by the membership with the relay as a field, which is what `ensureContextForServer`
  // builds: keying by the relay would give two identities on one server a single shared context.
  const context = emptyContext("relay", server.serverId);
  context.relayUrl = server.relayUrl;
  context.identity = {
    userId: server.userId,
    publicKey: server.publicKey,
    secretKey: server.secretKey,
    displayName: server.displayName,
    relayOnly: server.relayOnly,
  };
  if (org) context.org = org;
  store.getState().addServer(server);
  store.getState().upsertContext(context);
}

function orgWith(...workspaces: { workspaceId: string; name: string }[]): OrgTree {
  return {
    workspaces: workspaces.map(({ workspaceId, name }) => ({
      workspaceId,
      name,
      role: "owner" as const,
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [],
    })),
  };
}

const ALPHA: JoinedServer = {
  serverId: "wss://a.example#u-a",
  relayUrl: "wss://a.example",
  userId: "u-a",
  publicKey: "pk-a",
  secretKey: "sk-a",
  displayName: "Ada",
};

const BETA: JoinedServer = {
  serverId: "wss://b.example#u-b",
  relayUrl: "wss://b.example",
  userId: "u-b",
  publicKey: "pk-b",
  secretKey: "sk-b",
  displayName: "Bo",
};

describe("WorkspaceRail", () => {
  beforeEach(() => localStorage.clear());

  /**
   * The rail answers "what is on the server I am looking at". Not "everything I ever pinned"
   * (which is what the pin-stacked rail answered, so a workspace the server offered you was
   * invisible until you pinned it), and not every server at once - the other server's workspaces
   * are not places you can go from here.
   */
  it("lists the active server's workspaces, and only that server's", () => {
    const store = remoteStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    seedServer(store, BETA, orgWith({ workspaceId: "w-b", name: "Beta Ops" }));
    store.getState().setActiveScope({ contextId: ALPHA.serverId, workspaceId: "w-a" });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "local workspace" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Alpha Team" }).getAttribute("aria-current")).toBe("true");
    // Joined, connected, and holding a workspace - and still absent, because it is not here.
    expect(screen.queryByRole("button", { name: "Beta Ops" })).toBeNull();
  });

  /**
   * Every workspace the server shows you, pinned or not: the roster is the source, so a workspace
   * someone else added you to appears without any action of yours. Clicking one stays on this
   * server - a workspace icon is a workspace, never a context switch in disguise.
   */
  it("lists an unpinned workspace and switches within the active server", () => {
    const store = remoteStore();
    seedServer(store, ALPHA, orgWith(
      { workspaceId: "w-a", name: "Alpha Team" },
      { workspaceId: "w-x", name: "Extra Crew" },
    ));
    store.getState().pinWorkspace({ serverId: ALPHA.serverId, workspaceId: "w-a" });
    store.getState().setActiveScope({ contextId: ALPHA.serverId, workspaceId: "w-a" });
    const { controller, switchContext } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    const unpinned = screen.getByRole("button", { name: "Extra Crew" });
    expect(unpinned.getAttribute("aria-current")).toBe("false");

    fireEvent.click(unpinned);

    expect(switchContext).toHaveBeenCalledWith({ contextId: ALPHA.serverId, workspaceId: "w-x" });
  });

  /**
   * No roster to read while the connection is down, and an empty rail would be indistinguishable
   * from a server with no workspaces - so the pins stand in. This is the *only* thing pins are for
   * now. The id is the name of last resort, for a pin no roster has ever covered; see the case
   * below for the one that has.
   */
  it("falls back to the active server's pins while it is disconnected", () => {
    const store = remoteStore();
    seedServer(store, ALPHA);
    seedServer(store, BETA);
    store.getState().pinWorkspace({ serverId: ALPHA.serverId, workspaceId: "w-a" });
    store.getState().pinWorkspace({ serverId: BETA.serverId, workspaceId: "w-b" });
    store.getState().setActiveScope({ contextId: ALPHA.serverId });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "w-a" })).toBeDefined();
    // The other server's pin is not borrowed, which is what a rail keyed by relay url rather than
    // by membership would have done to two identities on one host (#194).
    expect(screen.queryByRole("button", { name: "w-b" })).toBeNull();
  });

  /**
   * A disconnected rail still says which workspace is which.
   *
   * Naming a pin by its id made this rail unreadable rather than merely terse: `initials()` takes
   * the first two letters, every relay id is a cuid, and every cuid begins `cm` - so three
   * workspaces on one relay drew three identical "CM" circles, all titled with an id. The pin
   * carries the name the roster last reported precisely so that this case does not arise.
   */
  it("names a disconnected server's workspaces from the pins rather than by id", () => {
    const store = remoteStore();
    seedServer(store, ALPHA);
    store.getState().pinWorkspace({ serverId: ALPHA.serverId, workspaceId: "cmt8d1g15", name: "test2" });
    store.getState().pinWorkspace({ serverId: ALPHA.serverId, workspaceId: "cmszip71p", name: "Alpha Team" });
    store.getState().setActiveScope({ contextId: ALPHA.serverId });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    // One initial per word, so a one-word name is one letter - `initials` is unchanged here and the
    // accessible name carries the rest.
    expect(screen.getByRole("button", { name: "test2" }).textContent).toBe("T");
    expect(screen.getByRole("button", { name: "Alpha Team" }).textContent).toBe("AT");
    // The ids they would otherwise have been called, and the collision that made two of them one
    // glyph pair.
    expect(screen.queryByRole("button", { name: "cmt8d1g15" })).toBeNull();
    expect(screen.queryByRole("button", { name: "cmszip71p" })).toBeNull();
  });

  /**
   * **This overturns "Local shows no workspaces", deliberately.**
   *
   * That rule was here on the reasoning that Local is the one daemon on this machine and has no
   * workspaces of its own - which is true, and beside the point. The stack is not a list of the
   * active context's children; it is the map of where you can go. Emptying it made stepping onto
   * this machine cost you sight of the server you are a member of, and turned the trip back into a
   * hunt through the corner's menu. Local keeps the *active marker*, which is what says where you
   * are; the entries above it say where else there is.
   */
  it("keeps showing the account's workspaces while Local is the active place", () => {
    const store = remoteStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    store.getState().setActiveScope({ contextId: ALPHA.serverId, workspaceId: "w-a" });
    store.getState().setActiveScope({ contextId: "local" });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "local workspace" }).getAttribute("aria-current")).toBe("true");
    // Present, and *not* marked current: two active markers in one stack would disagree about where
    // the window is.
    expect(screen.getByRole("button", { name: "Alpha Team" }).getAttribute("aria-current")).toBe("false");
  });

  /**
   * The half that could not simply be rendered. The rail used to build the target scope from
   * `active.contextId`, which on Local is `"local"` - so a click would have dispatched a local
   * context carrying a relay workspace id, a scope nothing can connect to.
   */
  it("switches into the shown server, not into the local context, when a workspace is clicked from Local", () => {
    const store = remoteStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    store.getState().setActiveScope({ contextId: ALPHA.serverId, workspaceId: "w-a" });
    store.getState().setActiveScope({ contextId: "local" });
    const { controller, switchContext } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Alpha Team" }));

    expect(switchContext).toHaveBeenCalledWith({ contextId: ALPHA.serverId, workspaceId: "w-a" });
  });

  /**
   * Which server, when you have never been on one this session - a fresh launch that booted into
   * Local. Any membership beats none: the alternative is an empty stack for a user who is signed in,
   * which is the state this whole change exists to remove.
   */
  it("falls back to a joined server when the window has not been on one yet", () => {
    const store = remoteStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "Alpha Team" })).toBeDefined();
  });

  // The one case where there genuinely is no account to show, and the stack is Local and `+`.
  it("shows no workspaces when nothing has been joined", () => {
    const store = remoteStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    const rail = screen.getByRole("navigation", { name: "workspaces" });
    const labels = [...rail.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(labels).toEqual(["local workspace", "add workspace", "Notifications (0 need attention)", "servers", "auto-hide workspace rail", "open settings"]);
  });

  /**
   * Signing out is what empties the stack, and it must empty it *completely*: `lastServerId` still
   * named the server that just left, so without clearing it the rail would have gone on offering a
   * membership the user had removed.
   */
  it("drops the workspaces of a server that was signed out", () => {
    const store = remoteStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    store.getState().setActiveScope({ contextId: ALPHA.serverId, workspaceId: "w-a" });
    store.getState().setActiveScope({ contextId: "local" });
    store.getState().removeServer(ALPHA.serverId);
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.queryByRole("button", { name: "Alpha Team" })).toBeNull();
  });

  /**
   * Two servers, and the one you were last on wins over "the first one joined" - otherwise the rail
   * would swap to another account's workspaces the moment you stepped onto Local.
   */
  it("shows the server you were last on rather than the first one joined", () => {
    const store = remoteStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    seedServer(store, BETA, orgWith({ workspaceId: "w-b", name: "Beta Ops" }));
    store.getState().setActiveScope({ contextId: BETA.serverId, workspaceId: "w-b" });
    store.getState().setActiveScope({ contextId: "local" });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "Beta Ops" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Alpha Team" })).toBeNull();
  });

  /**
   * The shape the rail promises (§4.1/D4): Local first, `+` after the workspaces, and nothing
   * between them that is not somewhere to go. Read off the DOM in order rather than asserted one
   * control at a time, because "each is present" is exactly what the old rail satisfied while
   * putting a pane toggle at the top of the stack.
   */
  it("orders the stack Local first, the server's workspaces between, add last", () => {
    const store = remoteStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    store.getState().setActiveScope({ contextId: ALPHA.serverId, workspaceId: "w-a" });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    const rail = screen.getByRole("navigation", { name: "workspaces" });
    const labels = [...rail.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(labels).toEqual(["local workspace", "Alpha Team", "add workspace", "Notifications (0 need attention)", "servers", "auto-hide workspace rail", "open settings"]);
  });

  // Every icon is a workspace: the Chats pane toggle that used to sit above Local is gone, and
  // VS Code's own view menu is what shows and hides that pane now.
  it("offers no sidebar section toggles", () => {
    const store = remoteStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    const rail = screen.getByRole("navigation", { name: "workspaces" });
    expect([...rail.querySelectorAll("button")].filter((b) => b.getAttribute("aria-label")?.startsWith("toggle "))).toHaveLength(0);
    expect(rail.querySelector("[aria-pressed]")).toBeNull();
  });

  /**
   * The state every new user is in, and the bug this round started from: the corner used to render
   * only once you had joined something, so a local-only user had no way onto a server and no hint
   * that servers existed. Both ways in are present and neither is gated on having arrived already.
   */
  it("keeps both ways in with no servers joined", () => {
    const store = remoteStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "add workspace" })).toBeDefined();
    expect(screen.getByRole("button", { name: "servers" })).toBeDefined();
    expect(screen.getByRole("button", { name: "local workspace" })).toBeDefined();
  });

  it("the add button opens a dialog that leads to a server when there is none", () => {
    const store = remoteStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "add workspace" }));

    // "Add a workspace", not the `aria-label` the dialog also carries: Radix points
    // `aria-labelledby` at `DialogTitle`, and a labelledby wins over a label.
    expect(screen.getByRole("dialog", { name: "Add a workspace" })).toBeDefined();
    // A dead end that says so and offers the way out, rather than two empty panes: `+` is where
    // someone presses expecting a workspace, and workspaces live on a server.
    expect(screen.getByRole("button", { name: /join a server/i })).toBeDefined();
  });

  /**
   * Remote workspaces off, the desktop default for the local-only release: the rail is this machine
   * and Settings. A joined, connected server with a workspace is still not shown - the switch hides
   * the way there, whatever is already on file.
   */
  it("shows Local, notifications and Settings while remote workspaces are off", () => {
    const store = createSessionStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    const rail = screen.getByRole("navigation", { name: "workspaces" });
    const labels = [...rail.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(labels).toEqual(["local workspace", "Notifications (0 need attention)", "auto-hide workspace rail", "open settings"]);
  });

  /*
    The rail's pin (frameless design, 2026-10-27, §6.1). The chat-list toggle that used to sit here
    moved beside the machine selector (`ChatListToggle`), and the rail no longer carries it.
  */
  it("moves focus out of the rail before its pin replaces it", () => {
    const store = createSessionStore();
    const { controller } = controllerWithSpy();
    render(
      <AppProvider value={{ store, controller }}>
        <div data-rail-host="pinned"><WorkspaceRail onOpenSettings={vi.fn()} /></div>
        <div className="part editor"><textarea aria-label="composer" /></div>
      </AppProvider>,
    );
    const pin = screen.getByRole("button", { name: "auto-hide workspace rail" });
    pin.focus();
    fireEvent.click(pin);
    expect(store.getState().workspaceRailAutoHide).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "composer" }));
  });

  it("with no chat open, hands focus to the editor column rather than the body", () => {
    const store = createSessionStore();
    const { controller } = controllerWithSpy();
    render(
      <AppProvider value={{ store, controller }}>
        <div data-rail-host="pinned"><WorkspaceRail onOpenSettings={vi.fn()} /></div>
        <div data-editor-column aria-label="editor column" />
      </AppProvider>,
    );
    const pin = screen.getByRole("button", { name: "auto-hide workspace rail" });
    pin.focus();
    fireEvent.click(pin);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("editor column");
  });

  it("auto-hides and pins itself, and no longer hides the chat list", () => {
    const store = createSessionStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.queryByRole("button", { name: "hide chat list" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "auto-hide workspace rail" }));
    expect(store.getState().workspaceRailAutoHide).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "keep workspace rail open" }));
    expect(store.getState().workspaceRailAutoHide).toBe(false);
  });
});
