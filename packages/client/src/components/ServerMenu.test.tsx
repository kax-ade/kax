import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { JoinedServer } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { tooltipLabel } from "../test-support/tooltipLabel.js";
import { ServerMenu } from "./ServerMenu.js";

function controllerWithSpies() {
  const disconnectContext = vi.fn(async () => {});
  const switchContext = vi.fn(async () => {});
  return {
    controller: { disconnectContext, switchContext } as unknown as Controller,
    disconnectContext,
    switchContext,
  };
}

/** Joins the servers and makes the first one active, as `switchContext` would have. */
function seed(store: ReturnType<typeof createSessionStore>, servers: JoinedServer[]) {
  for (const server of servers) {
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
  }
  const first = servers[0];
  if (first) store.getState().setActiveScope({ contextId: first.serverId });
}

const ALPHA: JoinedServer = {
  serverId: "http://a.example#u-a",
  relayUrl: "http://a.example",
  userId: "u-a",
  publicKey: "pk-a",
  secretKey: "sk-a",
  displayName: "Alpha",
};

const BETA: JoinedServer = {
  serverId: "http://b.example#u-b",
  relayUrl: "http://b.example",
  userId: "u-b",
  publicKey: "pk-b",
  secretKey: "sk-b",
  displayName: "Beta",
};

describe("ServerMenu", () => {
  beforeEach(() => localStorage.clear());

  it("lists the servers and leaves the active one", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    // Beta first, so the server left below is the *active* one: leaving acts on where you are now,
    // not on a row you happened to point at.
    seed(store, [BETA, ALPHA]);
    const removeServer = vi.spyOn(store.getState(), "removeServer");
    const { controller, disconnectContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);

    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");
    expect(screen.getByText("a.example")).toBeDefined();
    expect(screen.getByText("b.example")).toBeDefined();

    await user.click(await screen.findByRole("menuitem", { name: "sign out of b.example" }));

    // Keyed by the membership both times: `disconnectContext` takes a context id, and a context is
    // a membership - passing the relay url would tear down whichever context got there first.
    await waitFor(() => expect(disconnectContext).toHaveBeenCalledWith(BETA.serverId));
    expect(removeServer).toHaveBeenCalledWith(BETA.serverId);
  });

  /**
   * The corner names where you are before it is opened, which is the point of putting it there: the
   * initial of the active server's identity, and both halves in the tooltip.
   */
  /**
   * `@` used to mean two things at once - "nothing joined" and "you are on Local" - and the second
   * of them made a hop to this machine look like being signed out. It means only the first now; the
   * corner keeps naming your account wherever the window is.
   */
  it("keeps the account's initial on the local context, and shows @ only with nothing joined", () => {
    const store = createSessionStore();
    seed(store, [ALPHA]);
    const { controller } = controllerWithSpies();

    const view = render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    const trigger = () => screen.getByRole("button", { name: "servers" });
    expect(trigger().textContent).toBe("A");
    // Host first: the corner names a server, and who you are on it qualifies that.
    expect(tooltipLabel(trigger())).toBe("a.example · Alpha");

    store.getState().setActiveScope({ contextId: "local" });
    view.rerender(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);

    expect(trigger().textContent).toBe("A");
    expect(tooltipLabel(trigger())).toBe("a.example · Alpha");

    store.getState().removeServer(ALPHA.serverId);
    view.rerender(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);

    expect(trigger().textContent).toBe("@");
    expect(tooltipLabel(trigger())).toBe("Servers");
  });

  /** The row stays checked, so the menu still says which account you are signed in to. */
  it("keeps the account's row checked on the local context", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store, [ALPHA, BETA]);
    store.getState().setActiveScope({ contextId: "local" });
    const { controller } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");

    expect(screen.getByRole("menuitemradio", { name: "switch to a.example (as Alpha)" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "switch to b.example (as Beta)" }).getAttribute("aria-checked")).toBe("false");
  });

  /**
   * And clicking that checked row is the way back. Radix fires `onValueChange` for an already-checked
   * item, which is what makes this reachable at all - and why `switchTo` has to compare against the
   * active *context* rather than against the checked row, which would make the trip a no-op.
   */
  it("switches back to the checked server when it is clicked from the local context", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store, [ALPHA]);
    store.getState().setActiveScope({ contextId: "local" });
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");
    await user.click(screen.getByRole("menuitemradio", { name: "switch to a.example (as Alpha)" }));

    await waitFor(() => expect(switchContext).toHaveBeenCalledWith({ contextId: ALPHA.serverId }));
  });

  /**
   * A server can hold two of your identities - joining one twice, as two people - which is what the
   * old relay-keyed store could not represent. Both rows have to be listed, told apart, and
   * independently selectable, and each has to carry its *own* pin.
   */
  it("lists two identities on one server and switches to the one picked", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const first: JoinedServer = { ...ALPHA, serverId: "http://a.example#u-1", userId: "u-1", displayName: "Alpha" };
    const second: JoinedServer = { ...ALPHA, serverId: "http://a.example#u-2", userId: "u-2", displayName: "Alpha (review)" };
    seed(store, [first, second]);
    store.getState().pinWorkspace({ serverId: first.serverId, workspaceId: "w-1" });
    store.getState().pinWorkspace({ serverId: second.serverId, workspaceId: "w-2" });
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");

    // The host repeats, so the identity is what distinguishes the rows - and the accessible name of
    // each carries both, because either half alone can be ambiguous.
    const activeRow = screen.getByRole("menuitemradio", { name: "switch to a.example (as Alpha)" });
    const otherRow = screen.getByRole("menuitemradio", { name: "switch to a.example (as Alpha (review))" });
    // Announced as selected, not merely coloured.
    expect(activeRow.getAttribute("aria-checked")).toBe("true");
    expect(otherRow.getAttribute("aria-checked")).toBe("false");

    await user.click(otherRow);

    // Once, and with the second membership's own pinned workspace rather than the first's.
    await waitFor(() => expect(switchContext).toHaveBeenCalledTimes(1));
    expect(switchContext).toHaveBeenCalledWith({ contextId: second.serverId, workspaceId: "w-2" });
  });

  /**
   * Two identities on one server *under one name* - a personal and a work identity on a company
   * relay, both in the holder's own name. Host and name then match on both rows, so the two halves
   * that usually identify a row identify nothing, and the menu would offer two identical choices
   * for two different memberships. The `userId` joins them, and only them: the unambiguous rows
   * above must keep reading `as Alpha`, not `as Alpha · u-1`.
   */
  it("distinguishes two identities on one server that share a display name", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const personal: JoinedServer = { ...ALPHA, serverId: "http://a.example#u-1", userId: "u-1", displayName: "Alpha" };
    const work: JoinedServer = { ...ALPHA, serverId: "http://a.example#u-2", userId: "u-2", displayName: "Alpha" };
    seed(store, [personal, work, BETA]);
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");

    expect(screen.getByRole("menuitemradio", { name: "switch to a.example (as Alpha · u-1)" }).getAttribute("aria-checked"))
      .toBe("true");
    const other = screen.getByRole("menuitemradio", { name: "switch to a.example (as Alpha · u-2)" });
    // The server that shares neither is left alone: no id under a row that never needed one.
    expect(screen.getByRole("menuitemradio", { name: "switch to b.example (as Beta)" })).toBeDefined();

    await user.click(other);

    await waitFor(() => expect(switchContext).toHaveBeenCalledWith({ contextId: work.serverId }));
  });

  // Radix fires `onValueChange` for the checked row too, and a switch costs a full teardown and
  // redial - so re-selecting where you already are has to be free, not a reconnect.
  it("does not switch when the active server is re-selected", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store, [ALPHA, BETA]);
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");
    await user.click(screen.getByRole("menuitemradio", { name: "switch to a.example (as Alpha)" }));

    expect(switchContext).not.toHaveBeenCalled();
  });

  // A server with nothing pinned yet: a bare scope, not a `workspaceId: undefined` standing in for
  // a pinned workspace that does not exist. The rail falls back to `org.workspaces`.
  it("switches to a server with no pin without naming a workspace", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store, [ALPHA, BETA]);
    const { controller, switchContext } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");
    await user.click(screen.getByRole("menuitemradio", { name: "switch to b.example (as Beta)" }));

    await waitFor(() => expect(switchContext).toHaveBeenCalledWith({ contextId: BETA.serverId }));
  });

  /**
   * The state every new user is in, and the bug this round started from: with nothing joined the
   * corner used to be hidden entirely, so there was no way onto a server and no hint that servers
   * existed. Nothing to switch to and nothing to leave - but the way in is offered, not disabled.
   */
  it("offers a way in with no servers, and nothing to switch or leave", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const { controller } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");

    expect(screen.getByText("No servers yet")).toBeDefined();
    expect(screen.queryAllByRole("menuitemradio")).toHaveLength(0);
    expect(screen.queryByRole("menuitem", { name: /sign out of/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "join a server" })).toBeDefined();
  });

  // Always, not only when empty: joining a *second* server is the same act as joining the first, and
  // the corner is the one place that offers it.
  it("offers the join item with servers already joined, and opens the join dialog", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store, [ALPHA]);
    const { controller } = controllerWithSpies();

    render(<AppProvider value={{ store, controller }}><ServerMenu /></AppProvider>);
    await user.click(screen.getByRole("button", { name: "servers" }));
  await screen.findByRole("menu");
    await user.click(await screen.findByRole("menuitem", { name: "join a server" }));

    // Named by its title, which is what Radix wires to `aria-labelledby` - the `aria-label` on the
    // content is only the fallback for a dialog with no title.
    expect(await screen.findByRole("dialog", { name: "Join a server" })).toBeDefined();
  });
});
