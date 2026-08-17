import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { emptyContext, type JoinedServer } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { WorkspaceRail } from "./WorkspaceRail.js";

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
    const store = createSessionStore();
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
    const store = createSessionStore();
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
   * from a server with no workspaces - so the pins stand in, named by id because the names live in
   * the roster we do not have. This is the *only* thing pins are for now.
   */
  it("falls back to the active server's pins while it is disconnected", () => {
    const store = createSessionStore();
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

  // Local is the one daemon on this machine and has no workspaces of its own, so the stack there is
  // Local and `+`. Notably not the pins of whichever server you last visited.
  it("shows no workspaces on the local context", () => {
    const store = createSessionStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    store.getState().pinWorkspace({ serverId: ALPHA.serverId, workspaceId: "w-a" });
    store.getState().setActiveScope({ contextId: "local" });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.queryByRole("button", { name: "Alpha Team" })).toBeNull();
    expect(screen.queryByRole("button", { name: "w-a" })).toBeNull();
    expect(screen.getByRole("button", { name: "local workspace" }).getAttribute("aria-current")).toBe("true");
  });

  /**
   * The shape the rail promises (§4.1/D4): Local first, `+` after the workspaces, and nothing
   * between them that is not somewhere to go. Read off the DOM in order rather than asserted one
   * control at a time, because "each is present" is exactly what the old rail satisfied while
   * putting a pane toggle at the top of the stack.
   */
  it("orders the stack Local first, the server's workspaces between, add last", () => {
    const store = createSessionStore();
    seedServer(store, ALPHA, orgWith({ workspaceId: "w-a", name: "Alpha Team" }));
    store.getState().setActiveScope({ contextId: ALPHA.serverId, workspaceId: "w-a" });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    const rail = screen.getByRole("navigation", { name: "workspaces" });
    const labels = [...rail.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(labels).toEqual(["local workspace", "Alpha Team", "add workspace", "servers", "open settings"]);
  });

  // Every icon is a workspace: the Chats pane toggle that used to sit above Local is gone, and
  // VS Code's own view menu is what shows and hides that pane now.
  it("offers no sidebar section toggles", () => {
    const store = createSessionStore();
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
    const store = createSessionStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "add workspace" })).toBeDefined();
    expect(screen.getByRole("button", { name: "servers" })).toBeDefined();
    expect(screen.getByRole("button", { name: "local workspace" })).toBeDefined();
  });

  it("the add button opens a dialog that leads to a server when there is none", () => {
    const store = createSessionStore();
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
});
