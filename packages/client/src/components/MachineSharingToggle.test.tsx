import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { MachineAccess } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { MachineAccessMark, MachineSharingToggle } from "./MachineSharingToggle.js";
import { resetWorkbenchProblems, workbenchProblems } from "../workbench/problems.js";
import { tooltipLabel } from "../test-support/tooltipLabel.js";

/**
 * The sharing toggle on your own machine's row, and the rule that decides when it appears at all.
 *
 * Three failures worth guarding, and none of them is a broken render:
 *
 *  1. **The wrong mark on the row.** A toggle on somebody else's machine offers a switch the relay
 *     will refuse; a `Keyboard` on your own hides the only control that machine's row has. The
 *     discriminator is whether `GET /machines/access` carried a `shared` member, which the relay
 *     sends to the owner alone -- so this suite feeds rows, not a decision.
 *  2. **The two states looking alike.** `Lock` and `LockOpen` differ by shape, but what a reader with
 *     no visible text beside the glyph actually gets is the label, so the labels must differ and must
 *     say what a *click* does.
 *  3. **An optimistic paint.** The write is followed by a re-read, so a refused flip snaps back
 *     rather than lingering as though it had applied.
 */

const RELAY_URL = "http://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;

const RELAY_USER = {
  serverId: SERVER_ID,
  relayUrl: RELAY_URL,
  userId: "u-1",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Tester",
  relayOnly: true,
};

/**
 * A relay that answers the bearer handshake and records every write.
 *
 * The same shape `PermissionsSection.test.tsx` uses, and for the same reason: signing is pure-JS
 * tweetnacl, so a fake that answers `/auth/challenge` and `/auth/verify` lets the real
 * `writeMachineSharing` run end to end -- which is what makes the assertion about the request body
 * worth anything. A mocked module would assert only that this component calls a function.
 *
 * Stubbed onto the **global** `fetch` rather than passed in, because a row-level control takes no
 * `fetchImpl`: threading a seam through three list surfaces to reach one toggle would put a test
 * hook in production props for the sake of one suite.
 */
function relay(over: { writeStatus?: number } = {}) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const json = (body: unknown, status = 200) =>
      ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
    if (url.endsWith("/auth/challenge")) return json({ challengeId: "c", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" });
    if (url.endsWith("/auth/verify")) return json({ token: "tok" });
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: JSON.parse(init?.body as string) });
    if (over.writeStatus) return json({ error: "unauthorized" }, over.writeStatus);
    return json({ ok: true });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/*
  The two labels, spelled out rather than read from the catalogue.

  Duplicating them is the point: these cases exist to pin that the control **says its state and then
  its action**, and a test that resolved `machine.sharing.*` through `useT` would keep passing if
  both strings were reduced to the action alone -- which is exactly the defect the wording was
  changed to fix. Written here, a regression in the catalogue fails a case in this file.
*/
const SHARE_LABEL = "Share this machine with your workspace";
const STOP_LABEL = "Stop sharing this machine with your workspace";
const SHARE_TITLE = "Private — only you can see this machine. Click to share it with your workspace.";
const STOP_TITLE = "Shared with your workspace. Click to make it private.";

/** A store on a relay context with these access rows already landed. */
function mountStore(rows: MachineAccess[]) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  store.getState().setMachineAccess(rows, SERVER_ID);
  return store;
}

function mount(rows: MachineAccess[], controller: Partial<Controller> = {}) {
  const store = mountStore(rows);
  render(
    <AppProvider value={{ store, controller: controller as Controller }}>
      <MachineAccessMark machineId="m-1" />
    </AppProvider>,
  );
  return store;
}

describe("MachineAccessMark", () => {
  /*
    The discriminator, both ways round in one case. `write` is deliberately the permission in both
    rows: on your own machine that is what the relay always answers, so the permission alone cannot
    tell the two apart and the `shared` member is doing the whole job. A test that used `read` for
    the not-mine row would pass against an implementation keying on the permission instead.
  */
  it("draws the toggle only when the row carries a sharing state", () => {
    mount([{ machineId: "m-1", permission: "write", shared: true }]);
    expect(screen.getByRole("button", { name: STOP_LABEL })).toBeTruthy();
    // ...and no permission glyph beside it. The two are alternatives, not a pair.
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("keeps the permission glyph on a machine that is not this user's", () => {
    mount([{ machineId: "m-1", permission: "write" }]);
    expect(screen.getByRole("img", { name: "You can run and type here" })).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  // "Not asked yet" and "not yours" arrive the same way and both mean "no switch here". Neither may
  // be painted as a locked machine, which would be the mark inventing a state.
  it("renders nothing at all when the fetch has not covered this machine", () => {
    mount([{ machineId: "m-other", permission: "write", shared: false }]);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
  });

  /*
    The labels, which are the whole affordance for an icon-only control. Each names the action, not
    just the state -- a glyph does not announce itself as a switch -- and `aria-pressed` carries the
    state so a screen reader gets both halves.
  */
  it.each([
    [true, STOP_LABEL, STOP_TITLE],
    [false, SHARE_LABEL, SHARE_TITLE],
  ])("names the action for shared=%s and carries the state in aria-pressed", (shared, label, title) => {
    mount([{ machineId: "m-1", permission: "write", shared }]);
    const button = screen.getByRole("button", { name: label });
    expect(tooltipLabel(button)).toBe(title);
    expect(button.getAttribute("aria-pressed")).toBe(String(shared));
  });

  it("gives the two states different labels, so they cannot be confused by a listener", () => {
    expect(SHARE_LABEL).not.toBe(STOP_LABEL);
  });

  /*
    **The tooltip carries both halves; the accessible name carries neither the state nor a device.**

    Two properties in one case because they are two halves of one decision. `aria-pressed` is
    invisible to a sighted reader, so the *tooltip* is the only statement of state there is -- an
    action-only tooltip reads on an already-shared machine as though it were not shared yet. And the
    *accessible name* must not repeat that state (a screen reader would hear it twice, once from
    `aria-pressed`) nor name an input device, because "click" is not what a keyboard user does.

    Asserted as substrings rather than whole strings so rewording stays free: what is pinned is that
    no half went missing and that "click" did not leak into the accessible name.
  */
  it.each([
    [true, "Shared"],
    [false, "Private"],
  ])("says the status and the action in the tooltip for shared=%s", (shared, status) => {
    mount([{ machineId: "m-1", permission: "write", shared: shared as boolean }]);
    const title = tooltipLabel(screen.getByRole("button")) ?? "";
    expect(title, "the tooltip must say which state the machine is in").toContain(status as string);
    expect(title, "the tooltip must say what a click would do").toContain("Click to");
  });

  it.each([true, false])("keeps the accessible name device-neutral for shared=%s", (shared) => {
    mount([{ machineId: "m-1", permission: "write", shared }]);
    const name = screen.getByRole("button").getAttribute("aria-label") ?? "";
    expect(name).not.toBe("");
    // A keyboard user is not clicking, and `aria-pressed` already told them the state.
    expect(name.toLowerCase(), "the accessible name must not name an input device").not.toContain("click");
    expect(name, "the state belongs to aria-pressed, not the name").not.toContain("Private");
    expect(name, "the state belongs to aria-pressed, not the name").not.toContain("Shared with");
  });

  /*
    ...and different **glyphs**, which is the half a label cannot cover.

    The mark is 12px in a 287px sidebar, so "shared" and "not shared" have to be distinguishable by
    shape to a reader who is looking rather than listening -- and `Lock`/`LockOpen` are close enough
    that a wrong import, or a refactor that collapsed the ternary, would leave one icon serving both
    states with the labels still switching correctly underneath it. Comparing the rendered SVG is what
    catches that; asserting a specific path would only pin lucide's current artwork.
  */
  it("draws a different glyph for each state, not one icon with two labels", () => {
    const svg = (rows: MachineAccess[]) => {
      const { unmount } = render(
        <AppProvider value={{ store: mountStore(rows), controller: {} as Controller }}>
          <MachineAccessMark machineId="m-1" />
        </AppProvider>,
      );
      const markup = document.querySelector("button svg")!.innerHTML;
      unmount();
      return markup;
    };
    expect(svg([{ machineId: "m-1", permission: "write", shared: true }]))
      .not.toBe(svg([{ machineId: "m-1", permission: "write", shared: false }]));
  });

  /*
    The write sends the **target** state, not a toggle instruction, and then re-reads.

    Both halves matter. A `PUT` carrying "the opposite of what I saw" loses an update against a second
    window; and without the refresh a refused flip would leave the mark showing a state the relay
    never accepted. The refresh is asserted rather than the repaint because `refreshMachineAccess` is
    the seam that republishes the map -- the same one `MachineAccessNotice` retries through.
  */
  it("writes the target state and then re-reads, rather than painting optimistically", async () => {
    const { fetchImpl, calls } = relay();
    vi.stubGlobal("fetch", fetchImpl);
    const refreshMachineAccess = vi.fn(async () => undefined);

    mount([{ machineId: "m-1", permission: "write", shared: true }], { refreshMachineAccess });
    await userEvent.click(screen.getByRole("button", { name: STOP_LABEL }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url).toBe("http://relay.test/machines/m-1/sharing");
    // The row read `true`, so the click asks for `false` **by name** rather than sending a toggle:
    // "the opposite of what I last saw" is a lost update against a second window.
    expect(calls[0]!.body).toEqual({ shared: false });
    await waitFor(() => expect(refreshMachineAccess).toHaveBeenCalled());

    vi.unstubAllGlobals();
  });

  // A failed write still re-reads, which is what makes the mark report the state that is *stored*
  // rather than the one that was attempted. Without this, a refusal leaves a lie on the row with
  // nothing on a sidebar row able to correct it.
  it("re-reads even when the write is refused", async () => {
    const { fetchImpl } = relay({ writeStatus: 401 });
    vi.stubGlobal("fetch", fetchImpl);
    const refreshMachineAccess = vi.fn(async () => undefined);

    mount([{ machineId: "m-1", permission: "write", shared: false }], { refreshMachineAccess });
    await userEvent.click(screen.getByRole("button", { name: SHARE_LABEL }));

    await waitFor(() => expect(refreshMachineAccess).toHaveBeenCalled());
    vi.unstubAllGlobals();
  });

  // The re-read corrects the mark, but a mark that snaps back unexplained reads as a click that
  // did not register. The refusal gets words in the workbench problems strip.
  it("says why when the write is refused", async () => {
    resetWorkbenchProblems();
    const { fetchImpl } = relay({ writeStatus: 401 });
    vi.stubGlobal("fetch", fetchImpl);
    const refreshMachineAccess = vi.fn(async () => undefined);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);

    mount([{ machineId: "m-1", permission: "write", shared: false }], { refreshMachineAccess });
    await userEvent.click(screen.getByRole("button", { name: SHARE_LABEL }));

    await waitFor(() => expect(refreshMachineAccess).toHaveBeenCalled());
    expect(workbenchProblems().map((problem) => problem.what)).toEqual(["Could not change sharing for this machine"]);
    quiet.mockRestore();
    resetWorkbenchProblems();
    vi.unstubAllGlobals();
  });
});

describe("the sharing map", () => {
  /*
    A whole-map replace, and this is the case that matters: an owner who switches sharing off, or a
    machine that stops being theirs, must not keep the entry from the previous answer. A merge would
    leave a `Users` glyph on a machine the relay has since closed.
  */
  it("forgets a machine the newest answer does not mention", () => {
    const store = mount([{ machineId: "m-1", permission: "write", shared: true }]);
    expect(store.getState().machineSharing.get("m-1")).toBe(true);

    store.getState().setMachineAccess([{ machineId: "m-1", permission: "read" }], SERVER_ID);
    expect(store.getState().machineSharing.has("m-1")).toBe(false);
    // The permission is still there -- the two maps come from one answer and both were replaced.
    expect(store.getState().machineAccess.get("m-1")).toBe("read");
  });

  // `false` is a real answer and must survive, which is the trap an `omitempty` on a plain bool would
  // have set on the Go side: the *off* state is the one an owner most needs to see.
  it("keeps a `false` rather than treating it as absent", () => {
    const store = mount([{ machineId: "m-1", permission: "write", shared: false }]);
    expect(store.getState().machineSharing.get("m-1")).toBe(false);
    expect(store.getState().machineSharing.has("m-1")).toBe(true);
  });
});

describe("MachineSharingToggle", () => {
  /*
    The toggle is exported on its own, so it must survive its own "not asked yet" state turning into
    an answer while mounted. It used to call a hook *after* its early `return null`, so the render
    that received the answer ran one hook more than the one before it and React threw. Found by
    `react-hooks/rules-of-hooks` when ESLint was adopted (#737); `MachineAccessMark` hid it only
    because it mounts the toggle after the answer has arrived.
  */
  it("keeps rendering when the sharing state arrives after mount", () => {
    const store = mountStore([]);
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSharingToggle machineId="m-1" />
      </AppProvider>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    act(() => {
      store.getState().setMachineAccess([{ machineId: "m-1", permission: "write", shared: true }], SERVER_ID);
    });
    expect(screen.getByRole("button", { name: STOP_LABEL })).toBeTruthy();
  });
});

// Inside another control (the machine switcher's trigger and items) the mark is the state alone:
// a sharing button nested in a button was two actions under one click.
describe("MachineAccessMark, not interactive", () => {
  it("draws the sharing state without a button", async () => {
    const { render, screen } = await import("@testing-library/react");
    const { MachineAccessMark } = await import("./MachineSharingToggle.js");
    const { AppProvider } = await import("../react/context.js");
    const { createSessionStore } = await import("../store/store.js");
    const store = createSessionStore();
    store.setState({ machineSharing: new Map([["m-1", true]]) } as never);
    render(
      <AppProvider value={{ store, controller: {} as never }}>
        <MachineAccessMark machineId="m-1" interactive={false} />
      </AppProvider>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("img")).toBeDefined();
  });
});
