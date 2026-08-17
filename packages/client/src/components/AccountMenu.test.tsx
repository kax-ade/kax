import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { AccountMenu } from "./AccountMenu.js";

function controllerWithSpies() {
  const disconnectContext = vi.fn(async () => {});
  const switchContext = vi.fn(async () => {});
  return {
    controller: { disconnectContext, switchContext } as unknown as Controller,
    disconnectContext,
    switchContext,
  };
}

/** Signs the accounts in and makes the first one active, as `switchContext` would have. */
function seed(store: ReturnType<typeof createSessionStore>, accounts: PersistedRelayAccount[]) {
  for (const account of accounts) {
    store.getState().addRelayAccount(account);
    store.getState().ensureContextForAccount(account);
  }
  const first = accounts[0];
  if (first) store.getState().setActiveScope({ contextId: first.accountId });
}

const ALPHA: PersistedRelayAccount = {
  accountId: "http://a.example#u-a",
  relayUrl: "http://a.example",
  userId: "u-a",
  publicKey: "pk-a",
  secretKey: "sk-a",
  displayName: "Alpha",
};

const BETA: PersistedRelayAccount = {
  accountId: "http://b.example#u-b",
  relayUrl: "http://b.example",
  userId: "u-b",
  publicKey: "pk-b",
  secretKey: "sk-b",
  displayName: "Beta",
};

describe("AccountMenu", () => {
  beforeEach(() => localStorage.clear());

  it("lists relay accounts and signs out the active one", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    // Beta first, so the account signed out below is the *active* one: sign-out acts on who you
    // are now, not on a row you happened to point at.
    seed(store, [BETA, ALPHA]);
    const removeRelayAccount = vi.spyOn(store.getState(), "removeRelayAccount");
    const { controller, disconnectContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><AccountMenu /></AppProvider>);

    await user.click(screen.getByRole("button", { name: "accounts" }));
    expect(screen.getByText("a.example")).toBeDefined();
    expect(screen.getByText("b.example")).toBeDefined();

    await user.click(screen.getByRole("menuitem", { name: "sign out b.example" }));

    // Keyed by the account both times: `disconnectContext` takes a context id, and a context is an
    // account since #194 - passing the relay url would tear down whichever context got there first.
    await waitFor(() => expect(disconnectContext).toHaveBeenCalledWith(BETA.accountId));
    expect(removeRelayAccount).toHaveBeenCalledWith(BETA.accountId);
  });

  /**
   * The corner names who you are before it is opened, which is the point of putting it there: the
   * initial of the active account, and both halves of its identity in the tooltip.
   */
  it("shows the active account's initial, and @ for the local context", () => {
    const store = createSessionStore();
    seed(store, [ALPHA]);
    const { controller } = controllerWithSpies();

    const view = render(<AppProvider value={{ store, controller }}><AccountMenu /></AppProvider>);
    const trigger = () => screen.getByRole("button", { name: "accounts" });
    expect(trigger().textContent).toBe("A");
    expect(trigger().getAttribute("title")).toBe("Alpha · a.example");

    // Signed in somewhere, but not *as* anyone here.
    store.getState().setActiveScope({ contextId: "local" });
    view.rerender(<AppProvider value={{ store, controller }}><AccountMenu /></AppProvider>);

    expect(trigger().textContent).toBe("@");
    expect(trigger().getAttribute("title")).toBe("Accounts");
  });

  /**
   * The case #194 is really about, and the one the relay-keyed store could not represent: joining a
   * server means creating an account there, so a server can hold two of yours. Both rows have to be
   * listed, told apart, and independently selectable - and each has to carry its *own* pin.
   */
  it("lists two accounts on one relay and switches to the one picked", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const first: PersistedRelayAccount = { ...ALPHA, accountId: "http://a.example#u-1", userId: "u-1", displayName: "Alpha" };
    const second: PersistedRelayAccount = { ...ALPHA, accountId: "http://a.example#u-2", userId: "u-2", displayName: "Alpha (review)" };
    seed(store, [first, second]);
    store.getState().pinWorkspace({ accountId: first.accountId, workspaceId: "w-1" });
    store.getState().pinWorkspace({ accountId: second.accountId, workspaceId: "w-2" });
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><AccountMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "accounts" }));

    // The host repeats, so the name is what distinguishes the rows - and the accessible name of
    // each carries both, because either half alone can be ambiguous.
    const activeRow = screen.getByRole("menuitemradio", { name: "switch to Alpha (a.example)" });
    const otherRow = screen.getByRole("menuitemradio", { name: "switch to Alpha (review) (a.example)" });
    // Announced as selected, not merely coloured.
    expect(activeRow.getAttribute("aria-checked")).toBe("true");
    expect(otherRow.getAttribute("aria-checked")).toBe("false");

    await user.click(otherRow);

    // Once, and with the second account's own pinned workspace rather than the first's.
    await waitFor(() => expect(switchContext).toHaveBeenCalledTimes(1));
    expect(switchContext).toHaveBeenCalledWith({ contextId: second.accountId, workspaceId: "w-2" });
  });

  /**
   * Two accounts on one server *under one name* - a personal and a work account on a company relay,
   * both in the holder's own name. Name and host then match on both rows, so the two halves that
   * usually identify a row identify nothing, and the menu would offer two identical choices for two
   * different identities. The `userId` joins them, and only them: the unambiguous rows above must
   * keep reading `a.example`, not `a.example · u-1`.
   */
  it("distinguishes two same-relay accounts that share a display name", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const personal: PersistedRelayAccount = { ...ALPHA, accountId: "http://a.example#u-1", userId: "u-1", displayName: "Alpha" };
    const work: PersistedRelayAccount = { ...ALPHA, accountId: "http://a.example#u-2", userId: "u-2", displayName: "Alpha" };
    seed(store, [personal, work, BETA]);
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><AccountMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "accounts" }));

    expect(screen.getByRole("menuitemradio", { name: "switch to Alpha (a.example · u-1)" }).getAttribute("aria-checked"))
      .toBe("true");
    const other = screen.getByRole("menuitemradio", { name: "switch to Alpha (a.example · u-2)" });
    // The account that shares neither is left alone: no id under a row that never needed one.
    expect(screen.getByRole("menuitemradio", { name: "switch to Beta (b.example)" })).toBeDefined();

    await user.click(other);

    await waitFor(() => expect(switchContext).toHaveBeenCalledWith({ contextId: work.accountId }));
  });

  // Radix fires `onValueChange` for the checked row too, and a switch costs a full teardown and
  // redial - so re-selecting where you already are has to be free, not a reconnect.
  it("does not switch when the active account is re-selected", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store, [ALPHA, BETA]);
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><AccountMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "accounts" }));
    await user.click(screen.getByRole("menuitemradio", { name: "switch to Alpha (a.example)" }));

    expect(switchContext).not.toHaveBeenCalled();
  });

  // An account with nothing pinned yet: a bare scope, not a `workspaceId: undefined` standing in
  // for a pinned workspace that does not exist. The sidebar falls back to `org.workspaces[0]`.
  it("switches to an unpinned account without naming a workspace", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store, [ALPHA, BETA]);
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><AccountMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "accounts" }));
    await user.click(screen.getByRole("menuitemradio", { name: "switch to Beta (b.example)" }));

    await waitFor(() => expect(switchContext).toHaveBeenCalledWith({ contextId: BETA.accountId }));
  });

  // Nothing to switch to and nothing to sign out of: the destructive item is absent rather than
  // disabled, and there is no row claiming an identity the shell does not have.
  it("offers no rows and no sign-out with no accounts", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const { controller } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><AccountMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "accounts" }));

    expect(screen.getByText("No relay accounts")).toBeDefined();
    expect(screen.queryAllByRole("menuitemradio")).toHaveLength(0);
    expect(screen.queryByRole("menuitem", { name: /sign out/ })).toBeNull();
  });
});
