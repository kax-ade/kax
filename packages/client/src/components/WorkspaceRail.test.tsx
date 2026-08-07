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

  // §4.3/D6: with no account, exactly one relay entry point - the footer "Sign in".
  it("shows only a Sign in affordance in the footer while no relay account exists", () => {
    const store = createSessionStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);

    expect(screen.getByRole("button", { name: "sign in" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "add workspace" })).toBeNull();
    expect(screen.queryByRole("button", { name: "accounts" })).toBeNull();
    expect(screen.getByRole("button", { name: "local workspace" })).toBeDefined();
  });

  it("swaps Sign in for the account menu and the add button once an account exists", () => {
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

    expect(screen.queryByRole("button", { name: "sign in" })).toBeNull();
    expect(screen.getByRole("button", { name: "add workspace" })).toBeDefined();
    expect(screen.getByRole("button", { name: "accounts" })).toBeDefined();
  });

  it("Sign in opens the login modal over the shell", () => {
    const store = createSessionStore();
    const { controller } = controllerWithSpy();

    render(<AppProvider value={{ store, controller }}><WorkspaceRail onOpenSettings={vi.fn()} /></AppProvider>);
    expect(screen.queryByRole("dialog", { name: "sign in" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "sign in" }));

    const dialog = screen.getByRole("dialog", { name: "sign in" });
    expect(dialog).toBeDefined();
    // The shared LoginPanel, not a duplicate form.
    expect(screen.getByLabelText("relay url")).toBeDefined();
  });
});
