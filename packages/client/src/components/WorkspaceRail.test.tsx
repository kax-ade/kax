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
  // Keyed by the account with the relay as a field, which is what `ensureContextForAccount` builds:
  // keying by the relay would give two accounts on one server a single shared context.
  const context = emptyContext("relay", account.accountId);
  context.relayUrl = account.relayUrl;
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
      accountId: "wss://a.example#u-a",
      relayUrl: "wss://a.example",
      userId: "u-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      displayName: "Ada",
    };
    const accountB = {
      accountId: "wss://b.example#u-b",
      relayUrl: "wss://b.example",
      userId: "u-b",
      publicKey: "pk-b",
      secretKey: "sk-b",
      displayName: "Bo",
    };
    seedRelay(store, accountA, {
      workspaces: [{ workspaceId: "w-a", name: "Alpha Team", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    });
    seedRelay(store, accountB, {
      workspaces: [{ workspaceId: "w-b", name: "Beta Ops", role: "member", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    });
    store.getState().pinWorkspace({ accountId: accountA.accountId, workspaceId: "w-a" });
    store.getState().pinWorkspace({ accountId: accountB.accountId, workspaceId: "w-b" });
    store.getState().setActiveScope({ contextId: accountA.accountId, workspaceId: "w-a" });
    const { controller, switchContext } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "local workspace" })).toBeDefined();
    // The group label names the *account*, with the host in the tooltip: the host alone cannot
    // label a group once a server holds two of your accounts (#194).
    expect(screen.getByText("Ada").getAttribute("title")).toBe("Ada · a.example");
    expect(screen.getByText("Bo").getAttribute("title")).toBe("Bo · b.example");
    expect(screen.getByRole("button", { name: "Alpha Team" }).getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("button", { name: "Beta Ops" })).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Beta Ops" }));

    expect(switchContext).toHaveBeenCalledWith({ contextId: accountB.accountId, workspaceId: "w-b" });
  });

  /**
   * The case the relay-keyed store could not represent at all (#194): joining a server means
   * creating an account there, so a server can hold more than one of yours. Both have to appear,
   * each with its own pins, and clicking one must switch to *that* account.
   */
  it("keeps two accounts on one relay apart, with their own pins", () => {
    const store = createSessionStore();
    const first = {
      accountId: "wss://a.example#u-1",
      relayUrl: "wss://a.example",
      userId: "u-1",
      publicKey: "pk-1",
      secretKey: "sk-1",
      displayName: "Ada",
    };
    const second = {
      accountId: "wss://a.example#u-2",
      relayUrl: "wss://a.example",
      userId: "u-2",
      publicKey: "pk-2",
      secretKey: "sk-2",
      displayName: "Ada (review)",
    };
    seedRelay(store, first, {
      workspaces: [{ workspaceId: "w-1", name: "Alpha Team", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    });
    seedRelay(store, second, {
      workspaces: [{ workspaceId: "w-2", name: "Review Board", role: "member", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    });
    store.getState().pinWorkspace({ accountId: first.accountId, workspaceId: "w-1" });
    store.getState().pinWorkspace({ accountId: second.accountId, workspaceId: "w-2" });
    store.getState().setActiveScope({ contextId: first.accountId, workspaceId: "w-1" });
    const { controller, switchContext } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    // Two groups, same host, told apart by name - and neither has borrowed the other's pin.
    expect(screen.getByText("Ada")).toBeDefined();
    expect(screen.getByText("Ada (review)")).toBeDefined();
    expect(screen.getByRole("button", { name: "Alpha Team" }).getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("button", { name: "Review Board" }).getAttribute("aria-current")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Review Board" }));

    expect(switchContext).toHaveBeenCalledWith({ contextId: second.accountId, workspaceId: "w-2" });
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
      accountId: "wss://a.example#u-a",
      relayUrl: "wss://a.example",
      userId: "u-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      displayName: "A",
    };
    seedRelay(store, account, {
      workspaces: [{ workspaceId: "w-a", name: "Alpha Team", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    });
    store.getState().pinWorkspace({ accountId: account.accountId, workspaceId: "w-a" });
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
      accountId: "wss://a.example#u-a",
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
