import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { emptyContext, type PersistedRelayAccount } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { WorkspaceRail } from "./WorkspaceRail.js";

function controllerWithSpy() {
  const switchContext = vi.fn(async () => {});
  return {
    controller: { switchContext } as unknown as Controller,
    switchContext,
  };
}

function seedRelay(store: ReturnType<typeof createSessionStore>, account: PersistedRelayAccount, org: OrgTree) {
  const context = emptyContext("relay", account.relayUrl);
  context.identity = {
    userId: account.userId,
    publicKey: account.publicKey,
    secretKey: account.secretKey,
    displayName: account.displayName,
    relayOnly: account.relayOnly,
  };
  context.org = org;
  store.getState().addRelayAccount(account);
  store.getState().upsertContext(context);
}

describe("WorkspaceRail", () => {
  beforeEach(() => localStorage.clear());

  it("renders relay-grouped pins and switches to the clicked workspace", () => {
    const store = createSessionStore();
    const accountA = {
      relayUrl: "wss://a.example",
      userId: "u-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      displayName: "A",
    };
    const accountB = {
      relayUrl: "wss://b.example",
      userId: "u-b",
      publicKey: "pk-b",
      secretKey: "sk-b",
      displayName: "B",
    };
    seedRelay(store, accountA, {
      workspaces: [{ workspaceId: "w-a", name: "Alpha Team", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    });
    seedRelay(store, accountB, {
      workspaces: [{ workspaceId: "w-b", name: "Beta Ops", role: "member", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    });
    store.getState().pinWorkspace({ relayUrl: accountA.relayUrl, workspaceId: "w-a" });
    store.getState().pinWorkspace({ relayUrl: accountB.relayUrl, workspaceId: "w-b" });
    store.getState().setActiveScope({ contextId: accountA.relayUrl, workspaceId: "w-a" });
    const { controller, switchContext } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "local workspace" })).toBeDefined();
    expect(screen.getByText("a.example")).toBeDefined();
    expect(screen.getByText("b.example")).toBeDefined();
    expect(screen.getByRole("button", { name: "Alpha Team" }).getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("button", { name: "Beta Ops" })).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Beta Ops" }));

    expect(switchContext).toHaveBeenCalledWith({ contextId: accountB.relayUrl, workspaceId: "w-b" });
  });

  /**
   * The shape the rail promises (§4.1/D4): Local first, `+` last, and nothing between them that
   * is not somewhere to go. Read off the DOM in order rather than asserted one control at a time,
   * because "each is present" is exactly what the old rail satisfied while putting a pane toggle
   * at the top of the stack.
   */
  it("orders the stack Local first, pinned workspaces between, add last", () => {
    const store = createSessionStore();
    const account = {
      relayUrl: "wss://a.example",
      userId: "u-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      displayName: "A",
    };
    seedRelay(store, account, {
      workspaces: [{ workspaceId: "w-a", name: "Alpha Team", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    });
    store.getState().pinWorkspace({ relayUrl: account.relayUrl, workspaceId: "w-a" });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    const rail = screen.getByRole("navigation", { name: "workspaces" });
    const labels = [...rail.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(labels).toEqual(["local workspace", "Alpha Team", "add workspace", "accounts", "open settings"]);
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

  // §4.3/D6: relay chrome is absent (not disabled) with no account. The `+` is the exception and
  // the point of this change - it is the single relay entry point, so it may never be gated on
  // the very account it exists to go and get.
  it("keeps the add button with no relay account, and shows no account menu", () => {
    const store = createSessionStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "add workspace" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "sign in" })).toBeNull();
    expect(screen.queryByRole("button", { name: "accounts" })).toBeNull();
    expect(screen.getByRole("button", { name: "local workspace" })).toBeDefined();
  });

  it("adds the account menu once an account exists", () => {
    const store = createSessionStore();
    seedRelay(store, {
      relayUrl: "wss://a.example",
      userId: "u-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      displayName: "A",
    }, { workspaces: [] });
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "add workspace" })).toBeDefined();
    expect(screen.getByRole("button", { name: "accounts" })).toBeDefined();
  });

  it("the add button opens a dialog that offers a relay when there is no account", () => {
    const store = createSessionStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "add workspace" }));

    // "Workspaces", not the `aria-label` the dialog also carries: Radix points
    // `aria-labelledby` at `DialogTitle`, and a labelledby wins over a label.
    expect(screen.getByRole("dialog", { name: "Workspaces" })).toBeDefined();
    // The dialog leads somewhere rather than presenting an empty pair of panes. It no longer
    // opens *straight* onto a sign-in form -- the relay list holds "Add a relay...", which is
    // one press away and keeps the two panes explicable when you do have accounts.
    expect(screen.getByRole("button", { name: /add a relay/i })).toBeDefined();
  });
});
