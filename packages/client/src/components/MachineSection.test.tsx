import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { MachineSection } from "./MachineSection.js";
import type { HostGroup } from "./session-list.js";
import type { SessionSummary } from "@cadre/protocol";

/**
 * The machine header, and the one property this component now exists to hold: **it is one row.**
 *
 * It used to be two, and the second was conditional on a permission answer and a session count --
 * facts nobody scanning the sidebar is looking for, so the list's vertical rhythm moved for reasons
 * invisible to the reader (design 2026-08-28). The cases below are the four-way cross of those two
 * conditions, because that cross is exactly what used to decide the height.
 *
 * `<h3>` is the header, and the assertion is that nothing renders between it and the `<ul>`. That is
 * stronger than measuring a height -- jsdom has no layout, so a height assertion here would be
 * vacuous -- and it is the structural fact the e2e's pixel assertion depends on.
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

function session(sessionId: string): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: "",
    status: "running",
    startedAt: new Date("2026-08-28T00:00:00Z").toISOString(),
    lastSeq: -1,
    state: "alive",
  };
}

function host(over: Partial<HostGroup> = {}): HostGroup {
  return {
    machineId: "m-1",
    name: "Studio",
    online: true,
    sessions: [],
    paths: [],
    known: true,
    ...over,
  };
}

function mount(group: HostGroup, access?: Map<string, "none" | "read" | "write">) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  if (access !== undefined) store.getState().setMachineAccess(access, SERVER_ID);
  /*
    Explicitly unfolded, because the fold is *persisted*: `setMachineCollapsed` writes through
    `saveSettings`, and a fresh `createSessionStore()` hydrates from the same jsdom `localStorage` --
    so a case that folds this machine would silently fold it for every case after it in the file.
  */
  store.getState().setMachineCollapsed(group.machineId, false);
  return render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <MachineSection host={group}>
        <li>a session row</li>
      </MachineSection>
    </AppProvider>,
  );
}

/** A store with this machine folded and writable, for the cases that want the count on screen. */
function collapsedStore() {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  store.getState().setMachineAccess(new Map([["m-1", "write"]]), SERVER_ID);
  store.getState().setMachineCollapsed("m-1", true);
  return store;
}

/**
 * The header's direct children in DOM order, each reduced to what a reader would call it.
 *
 * Names come from `aria-label` where there is one and from the text otherwise, which is the point:
 * anything in this row that is neither labelled nor legible would show up here as an empty string
 * and fail the assertion, rather than sliding in unnoticed between two glyphs.
 */
function rowOrder(header: HTMLElement): string[] {
  return [...header.children].map((child) => {
    /* The two deliberately unspoken children: the flex gap, and the 0x0 anchor the context menu
       positions against. Both are `aria-hidden`, so neither is in the order a screen reader walks --
       they are named here only so that a *third* one appearing would be visible in the diff.

       Told apart by `aria-haspopup`, not by tag. Both are `<span>`s now: the anchor stopped being a
       `<button>` (design 2026-08-30) precisely because an `aria-hidden` button is focusable, and a
       helper keyed on the tag would have quietly relabelled it "spacer" and let a *missing* anchor
       read as a present one. */
    if (child.getAttribute("aria-hidden") === "true") {
      return child.getAttribute("aria-haspopup") === "menu" ? "menu anchor" : "spacer";
    }
    return child.getAttribute("aria-label") ?? child.textContent ?? "";
  });
}

/** The header, and whatever the component put after it inside the same block. */
function headerAndSiblings(): { header: HTMLElement; after: Element[] } {
  const header = screen.getByRole("heading", { level: 3 });
  const block = header.parentElement;
  if (block === null) throw new Error("the header has no block around it");
  const after = [...block.children].filter((child) => child !== header);
  return { header, after };
}

describe("MachineSection - the header is one row", () => {
  /*
    The four-way cross that used to decide the height. Before this change, the bottom three of these
    drew a second line and the first did not.
  */
  it.each([
    ["no permission answer and no sessions", undefined, 0],
    ["a permission answer but no sessions", "write", 0],
    ["sessions but no permission answer", undefined, 2],
    ["both", "write", 2],
  ] as const)("draws nothing below the heading with %s", (_label, permission, sessionCount) => {
    const { unmount } = mount(
      host({ sessions: Array.from({ length: sessionCount }, (_, index) => session(`s-${index}`)) }),
      permission === undefined ? undefined : new Map([["m-1", permission]]),
    );
    const { after } = headerAndSiblings();
    /*
      Exactly one thing after the heading, and it is the list. Not "no siblings": the sessions live in
      a `<ul>` and always did. What must not be here is the control strip that used to sit between the
      two -- a `<div>` holding the permission glyph and the two `Select`s.
    */
    expect(after.map((element) => element.tagName)).toEqual(["UL"]);
    unmount();
  });

  it("draws nothing at all below the heading while collapsed", () => {
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    store.getState().setMachineAccess(new Map([["m-1", "write"]]), SERVER_ID);
    store.getState().setMachineCollapsed("m-1", true);
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={host({ sessions: [session("s-1")] })}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
    expect(headerAndSiblings().after).toEqual([]);
    // ...and the count is what tells a folded machine from an empty one.
    expect(screen.getByTitle("1 sessions").textContent).toBe("1");
  });
});

describe("MachineSection - what the header says", () => {
  it("puts the permission glyph on the heading itself, not under it", () => {
    mount(host(), new Map([["m-1", "write"]]));
    const { header } = headerAndSiblings();
    expect(within(header).getByRole("img", { name: "You can run and type here" })).toBeTruthy();
  });

  /*
    The badges became glyphs, so the words they carried must still reach a reader who cannot see
    them. `getByRole("img", {name})` rather than text, because that is the whole contract for an icon
    with nothing written beside it.
  */
  it("marks this machine with a named glyph rather than a text badge", () => {
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={host()}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
    /*
      No daemon binding in this store, so `useThisMachineId` answers `undefined` and the glyph is
      absent -- which is the honest half of the contract and worth pinning too: a mark that guessed
      would label somebody else's machine as the reader's own. `ThisMachineBadge.test.tsx` covers the
      id resolution itself.
    */
    expect(screen.queryByRole("img", { name: "this machine" })).toBeNull();
  });

  /*
    Reading order, which is the whole of this change: identity on the left, then state and the one
    action on the right, with the spacer holding the two apart. Asserted as the header's direct
    children rather than as pixels -- jsdom has no layout, so the DOM order *is* the claim, and it is
    the order a screen reader walks regardless of how flexbox arranges it.
  */
  it("orders the row: dot, name, fold | count, permission, plus", () => {
    const store = collapsedStore();
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={host({ sessions: [session("s-1"), session("s-2")] })}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
    expect(rowOrder(headerAndSiblings().header)).toEqual([
      "machine online",
      "Studio",
      "expand Studio",
      "spacer",
      "2",
      "You can run and type here",
      "more actions for Studio",
      "new chat on Studio",
      "menu anchor",
    ]);
  });

  /*
    Expanded, the count goes: a machine whose rows you can see does not need to be told how many
    there are. Everything else keeps its slot, so the `+` does not slide under the cursor when a fold
    opens -- which is why the count is the innermost thing on the right and the `+` the outermost.
  */
  it("keeps the plus in the same slot when the count is gone", () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const order = rowOrder(headerAndSiblings().header);
    expect(order).toEqual([
      "machine online",
      "Studio",
      "collapse Studio",
      "spacer",
      "You can run and type here",
      "more actions for Studio",
      "new chat on Studio",
      "menu anchor",
    ]);
  });

  /*
    Two trailing controls: the `⋯` and, outermost, the `+`.

    The `⋯` came back (design 2026-08-30) after right-click-only left the menu unreachable on touch
    and unannounced to a screen reader. This asserts the **announcement**, which is the half a
    "renders a button" test would miss: a control that opens a menu has to say so, or a reader has
    no reason to press it and no cue that <kbd>Menu</kbd> would do anything either.
  */
  it("offers a plus, and a menu button that announces itself", () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const { header } = headerAndSiblings();
    expect(within(header).getByLabelText("new chat on Studio")).toBeTruthy();

    const trigger = within(header).getByRole("button", { name: "more actions for Studio" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    /*
      In the tab order while invisible. `opacity-0` rather than `hidden`/conditional rendering is
      what makes that true, and it is the difference between "revealed on hover" and "mouse-only":
      a `disabled` or unrendered control cannot be tabbed to, so focus could never reveal it.

      A **native button with no `tabindex` at all**, rather than `tabindex !== "-1"`. That weaker
      check passes for `tabindex="-2"`, and for a `<span role="button">` carrying no `tabindex` --
      which is exactly the regression that would take this out of the tab order while leaving every
      other assertion here green. Sequential reachability is then demonstrated rather than inferred,
      in the test below.
    */
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.hasAttribute("disabled")).toBe(false);
    expect(trigger.hasAttribute("tabindex")).toBe(false);

    // The gear's label is reused *inside* the menu, so this assertion is about the header specifically.
    expect(within(header).queryByLabelText("settings for Studio")).toBeNull();
  });

});

describe("MachineSection - right-click is the rest of the row", () => {
  /*
    The `⋯` is the other way in, and the one that works without a right-click at all -- which is the
    whole reason it exists (design 2026-08-30). A plain click, because that is what a touch tap and a
    keyboard <kbd>Enter</kbd> both arrive as.

    Escape then hands focus **to the button**, not to the fold. The row's fallback is the fold, so a
    test that only checked "focus went somewhere in the row" would pass with the button's own state
    thrown away -- and a reader who tabbed to the `⋯`, opened it and dismissed it would silently find
    themselves one control to the left.
  */
  it("opens from the button, and gives it focus back", async () => {
    const user = userEvent.setup();
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const { header } = headerAndSiblings();
    const trigger = within(header).getByRole("button", { name: "more actions for Studio" });
    /*
      By the fold's own two sentences, and anchored. `/Studio$/` alone matches three buttons on this
      row, and `[aria-expanded]` now matches two -- the `⋯` carries it as well.
    */
    const fold = within(header).getByRole("button", { name: /^(collapse|expand) Studio$/ });

    /*
      **Tabbed to, not focused programmatically.** `trigger.focus()` would prove the element can hold
      focus and say nothing about whether a reader can *get* there -- the permission glyph between
      them is a `role="img"` and skipped, so the fold is the previous stop and one Tab is the claim.
      This is the assertion that fails if the button is ever made `opacity-0` by a means that also
      takes it out of the tab order.
    */
    fold.focus();
    await user.tab();
    expect(document.activeElement).toBe(trigger);

    // Opened from the keyboard, which is also what a touch tap arrives as. `fireEvent.click` would
    // bypass the native activation this is meant to exercise.
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("menu", { name: "more actions for Studio" })).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  /*
    Right-click stays the fast path, and is the route the <kbd>Menu</kbd> key and <kbd>Shift+F10</kbd>
    also produce -- so this is the case that would notice if the row stopped listening on the header.
  */
  it("opens the machine's menu, naming the machine", async () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    fireEvent.contextMenu(headerAndSiblings().header, { clientX: 40, clientY: 60 });
    expect(await screen.findByRole("menu", { name: "more actions for Studio" })).toBeTruthy();
    expect(screen.getByLabelText("settings for Studio")).toBeTruthy();
  });

  /*
    Nothing renders until the row is asked. `MachineRowMenu` itself *is* mounted on every non-pending
    row -- it has to be, since it holds the open state and outlives the content that opens the
    settings modal -- so what this pins is that its content is not: no menu, and therefore none of
    the view controls that read `useMachineSessionView`. That hook lives in `MachineViewControls`,
    inside the content, so a sidebar of twenty machines carries no view subscriptions at all until
    one of them is right-clicked.
  */
  it("draws no menu before the right-click", () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  /*
    Escape puts focus back on the control it was taken from -- **not** on the menu's own trigger,
    which is where Radix would put it and which here is a 0x0 `aria-hidden` anchor. Focus parked
    there is invisible, unclickable, and the point Tab resumes from, so this is the assertion that
    the `onCloseAutoFocus` override is still wired: without it `document.activeElement` is the anchor
    (verified by reverting it).
  */
  it("hands focus back to the row on Escape, not to the hidden anchor", async () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const fold = screen.getByLabelText("collapse Studio");
    fold.focus();
    fireEvent.contextMenu(headerAndSiblings().header, { clientX: 40, clientY: 60 });
    await screen.findByRole("menu", { name: "more actions for Studio" });
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(fold);
  });

  /*
    ...and a mouse right-click, where nothing in the row had focus to record, falls back to the fold.

    Asserted as a *concrete* element rather than as "not the hidden anchor", which the `<body>` would
    also satisfy -- and the `<body>` is the failure this is about: it is where Tab resumes from, so
    focus left there sends the reader's next keystroke to the top of the document.
  */
  it("falls back to the fold when the menu came from a click", async () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    fireEvent.contextMenu(headerAndSiblings().header, { clientX: 40, clientY: 60 });
    await screen.findByRole("menu", { name: "more actions for Studio" });
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(screen.getByLabelText("collapse Studio"));
  });

  /*
    And the recorded control is re-checked before it is used, because `focus()` on a node that has
    left the document is silently a no-op -- which would land on the `<body>` while looking like a
    restore. Removing the node stands in for a re-render that drops it; what matters is that the
    fallback runs rather than that this particular path is reachable from the UI today.
  */
  it("falls back to the fold when the control it recorded has gone", async () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const plus = screen.getByLabelText("new chat on Studio");
    plus.focus();
    fireEvent.contextMenu(headerAndSiblings().header, { clientX: 40, clientY: 60 });
    await screen.findByRole("menu", { name: "more actions for Studio" });

    plus.remove();
    await userEvent.keyboard("{Escape}");

    expect(document.activeElement).toBe(screen.getByLabelText("collapse Studio"));
  });

  /*
    And it stops the browser's own menu, which in the packaged app is `Reload`/`Inspect` -- the wrong
    answer to a right-click on a machine, and it would appear beside ours rather than instead of it.
  */
  it("prevents the browser's menu", () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    headerAndSiblings().header.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});

describe("MachineSection - the pending row", () => {
  function mountPending() {
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={host({ pending: true, known: false })} addSlot={<button type="button">enrol</button>}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
  }

  /*
    The slot the pending row uses is the `+`'s slot, which is why it is one node and not two
    controls: a box that is not enrolled has no id to spawn against, so offering both would offer an
    action that cannot work.
  */
  it("replaces the plus with the caller's enrol button", () => {
    mountPending();
    const { header } = headerAndSiblings();
    expect(within(header).getByRole("button", { name: "enrol" })).toBeTruthy();
    expect(within(header).queryByLabelText("new chat on Studio")).toBeNull();
  });

  /*
    ...and no menu either: nothing to order, and no settings for a machine the relay has not got.

    Both routes, because they are now two: the `⋯` must be absent as well as the right-click inert.
    Offering a button here would be offering a menu whose every item acts on an id this row does not
    have yet.
  */
  it("has no context menu, and no button for one", () => {
    mountPending();
    expect(within(headerAndSiblings().header).queryByRole("button", { name: "more actions for Studio" })).toBeNull();
    fireEvent.contextMenu(headerAndSiblings().header, { clientX: 40, clientY: 60 });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  /* Which also means the browser's own menu is left alone -- there is nothing of ours to put there. */
  it("leaves the browser's menu to the browser", () => {
    mountPending();
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    headerAndSiblings().header.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});
