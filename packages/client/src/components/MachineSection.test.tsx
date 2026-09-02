import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { accessRows } from "../test-support/machine-access.js";
import { MachineSection } from "./MachineSection.js";
import { getWorkspaceRoute, resetWorkspacePage } from "./workspacePages/route.js";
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
  if (access !== undefined) store.getState().setMachineAccess(accessRows(access), SERVER_ID);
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
  store.getState().setMachineAccess([{ machineId: "m-1", permission: "write" }], SERVER_ID);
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
    /* The leading access slot is a bare wrapper: no label and no text of its own, because what names
       it is the glyph inside -- and there is often no glyph at all, since `MachineAccessMark` draws
       nothing until the relay answers and nothing ever in a local context. Reading through to the
       child is what lets one expected array cover both an answered row and an unanswered one.

       The empty box reports `"access slot"` rather than `""` so that it stays distinguishable from a
       control that lost its label, which is the failure this helper exists to catch. */
    if (child.getAttribute("data-slot") === "access") {
      return child.querySelector("[aria-label]")?.getAttribute("aria-label") ?? "access slot";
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
    store.getState().setMachineAccess([{ machineId: "m-1", permission: "write" }], SERVER_ID);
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
  it("orders the row: permission, name, fold | count, plus", () => {
    const store = collapsedStore();
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={host({ sessions: [session("s-1"), session("s-2")] })}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
    expect(rowOrder(headerAndSiblings().header)).toEqual([
      // Access leads, in the slot the liveness dot used to hold.
      "You can run and type here",
      // The name, which is a button now and therefore announces what pressing it does rather than
      // only what it says. `rowOrder` reports the accessible name, so this slot reads "settings for
      // Studio" while the visible text is still "Studio".
      "settings for Studio",
      "expand Studio",
      "spacer",
      "2",
      "new chat on Studio",
      "menu anchor",
    ]);
  });

  /*
    **No liveness on this row at all**, which is the other half of the same change (2026-09-02).

    The dot this row used to lead with drew a 6px `bg-ok` circle for *machine reachable*, and the
    session rows one indent below draw the same 6px `bg-ok` circle for *chat running*. One picture,
    two unrelated questions, and nothing in the column to say which had been answered. Reachability is
    `ChatList`'s ONLINE/OFFLINE headings now, so the mark below is left meaning exactly one thing.

    Pinned by the labels rather than by counting children, because a status dot re-added under a
    *different* name would slip past the order assertion above -- that one proves the first slot holds
    access, not that liveness is absent anywhere. `MachineStatusDot` itself is still live code and
    still tested: `workspace/MachinesSection.tsx` draws it on a surface with no categories to group by.
  */
  it("draws no liveness mark, whether the machine is up or down", () => {
    for (const online of [true, false]) {
      // Two mounts, one case: a second header in the document would make `headerAndSiblings` ambiguous.
      cleanup();
      mount(host({ online, sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
      const { header } = headerAndSiblings();
      for (const name of ["machine online", "machine offline", "liveness unknown", "not on this server yet"]) {
        expect(within(header).queryByRole("img", { name })).toBeNull();
      }
    }
  });

  /*
    The leading column is held open even when there is nothing to put in it.

    `MachineAccessMark` renders `null` until `GET /machines/access` lands, and forever in a local
    context where nobody was going to be asked -- so the common case for a fresh window is an *empty*
    first slot. Without a fixed box every name in the roster would sit 12px left of where it ends up,
    and the whole list would step sideways as the answer arrived.

    So the box is the claim here, not the glyph: same slot, same position, one of them empty.
  */
  /*
    The category heading says OFFLINE for a machine nobody has said anything about, because that is
    where a reader looks for machines they cannot start work on. This is the row refusing to repeat
    the claim: a checkout-only machine is *unreported*, not reported down, and the difference is what
    somebody diagnosing "why can't I reach that box" needs. It rode on the liveness dot until the
    dot came off (2026-09-02).
  */
  it("says the liveness is unknown on a machine the roster never described", () => {
    mount(host({ known: false, online: false, sessions: [session("s-1")] }));
    expect(headerAndSiblings().header.getAttribute("title")).toBe("liveness unknown");
  });

  /*
    And does not say it about the two states that *are* reports. An unconditional tooltip would be
    the same defect in the other direction -- every row claiming the roster is silent about it.
  */
  it("makes no liveness claim on a machine the roster did describe", () => {
    for (const online of [true, false]) {
      mount(host({ online, sessions: [session("s-1")] }));
      expect(headerAndSiblings().header.getAttribute("title")).toBeNull();
      cleanup();
    }
  });

  it("reserves the access column before the relay has answered", () => {
    mount(host({ sessions: [session("s-1")] }));
    /*
      The box, not just its place in the order. Reserving the column is the whole job of this
      wrapper -- an empty `<span>` with no size sits in the child list exactly as this one does and
      still lets every name in the roster jump 12px left the moment `GET /machines/access` lands.
      So the size classes are the assertion and the order below is the corroboration.
    */
    const slot = headerAndSiblings().header.querySelector('[data-slot="access"]');
    expect(slot?.className).toContain("h-3");
    expect(slot?.className).toContain("w-3");
    expect(slot?.className).toContain("shrink-0");
    expect(rowOrder(headerAndSiblings().header)).toEqual([
      "access slot",
      "settings for Studio",
      "collapse Studio",
      "spacer",
      "1",
      "new chat on Studio",
      "menu anchor",
    ]);
  });

  /*
    Expanded, the count **stays** - and that is the change (2026-09-01).

    It used to disappear on the reasoning that a machine whose rows you can see does not need to be
    told how many there are. True of one row read on its own, and wrong for the list: the count is
    what makes a machine comparable to the machines above and below it, and a number present in only
    one fold state cannot be scanned down a column. It also made the header's contents depend on the
    fold, so the one place a reader looks for "how much is on this box" moved as they worked.

    Everything else keeps its slot either way, which is what stops the `+` sliding under the cursor
    when a fold opens - the reason the count is the innermost thing on the right and the `+` the
    outermost.
  */
  it("keeps the count in its slot whether folded or not", () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    expect(rowOrder(headerAndSiblings().header)).toEqual([
      "You can run and type here",
      "settings for Studio",
      "collapse Studio",
      "spacer",
      "1",
      "new chat on Studio",
      "menu anchor",
    ]);
  });

  /*
    Zero is an answer, not an absence.

    A machine in the workspace with nothing in the selected project is exactly the row somebody is
    deciding whether to start work on, and a blank there is indistinguishable from a machine whose
    count has not arrived - which is the ambiguity the spinner below exists to remove.
  */
  it("shows a zero for a machine with nothing in this project", () => {
    mount(host({ sessions: [] }), new Map([["m-1", "write"]]));
    expect(screen.getByTitle("0 sessions").textContent).toBe("0");
  });

  /*
    One trailing control, the `+`, and the machine's **name** as the way into its settings.

    The `⋯` that used to sit between them is gone (design 2026-08-30). What replaces it is not
    another glyph: the name is a real button, so the row's one non-obvious action is on the one thing
    a reader was already looking at. This pins the announcement as well as the element, because the
    button's visible text says only "Studio" -- the accessible name is the sole place the row states
    that pressing it opens settings.
  */
  it("makes the name the button that opens machine settings", () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const { header } = headerAndSiblings();
    expect(within(header).getByLabelText("new chat on Studio")).toBeTruthy();

    const trigger = within(header).getByRole("button", { name: "settings for Studio" });
    expect(trigger.textContent).toBe("Studio");
    /*
      A **native button with no `tabindex` at all**, rather than `tabindex !== "-1"`. That weaker
      check passes for `tabindex="-2"` and for a `<span role="button">` carrying no `tabindex`, which
      is exactly the regression that would take the row's only focus host out of the tab order while
      leaving every other assertion here green -- and with it the <kbd>Menu</kbd>-key route to the
      context menu, which needs *something* inside the row to be focused.
    */
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.hasAttribute("disabled")).toBe(false);
    expect(trigger.hasAttribute("tabindex")).toBe(false);

    // And nothing left on the row that opens a menu: right-click is the only route to it now. The
    // 0x0 anchor carries `aria-haspopup` too, hence the exclusion rather than a bare query.
    expect(within(header).queryByRole("button", { name: "more actions for Studio" })).toBeNull();
    const advertised = [...header.querySelectorAll("[aria-haspopup=menu]")].filter(
      (node) => node.getAttribute("aria-hidden") !== "true",
    );
    expect(advertised).toEqual([]);
  });

  /*
    Pressing it asks for the page, on General -- which carries the folders (design 2026-09-02).

    Asserted on the route rather than by mounting `WorkspacePageHost`: what this row is responsible
    for is the *request*. Rendering the page here would drag `LocalFoldersSection` and its controller
    into a suite about a sidebar row, and would fail for reasons that have nothing to do with it.
  */
  it("asks for this machine's settings page, landing on General", async () => {
    const user = userEvent.setup();
    resetWorkspacePage();
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    await user.click(within(headerAndSiblings().header).getByRole("button", { name: "settings for Studio" }));
    expect(getWorkspaceRoute()).toMatchObject({
      page: "machine",
      machineId: "m-1",
      machineName: "Studio",
      section: "general",
    });
  });

});

describe("MachineSection - right-click is the rest of the row", () => {
  /*
    The keyboard route, which is the one the `⋯` used to carry and the reason its removal is not a
    regression: <kbd>Menu</kbd>/<kbd>Shift+F10</kbd> arrive as a `contextmenu` event that bubbles to
    the header from whichever control inside the row has focus. The name being a button is what
    guarantees there *is* such a control on every enrolled row -- before this the row could be
    entered only at the fold, and a row whose name was plain text had nothing to press the key on.

    **Tabbed to, not focused programmatically.** `name.focus()` alone would prove the element can
    hold focus and say nothing about whether a reader can get there, so one Tab from outside is the
    claim. What precedes the name is the access slot, and on *somebody else's* machine -- which this
    fixture is, since it sets a permission and not a sharing flag -- that slot holds
    `MachinePermissionIcon`, a `role="img"` span that takes no focus. The name is therefore still the
    row's first stop.

    On a machine of the reader's **own** the slot holds `MachineSharingToggle`, a real `<button>`, so
    the padlock becomes the first stop and the name is one Tab further in. That is the right order for
    a leftmost control and is deliberate; `MachineSharingToggle.test.tsx` owns the padlock's focus.

    Escape then hands focus back **to the name**, not to the fold. The row's fallback is the fold, so
    a test that only checked "focus went somewhere in the row" would pass with the recorded control
    thrown away -- and a reader who opened the menu from the name would silently find themselves one
    control to the right of where they started.
  */
  it("opens from the focused name, and gives it focus back", async () => {
    const user = userEvent.setup();
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const { header } = headerAndSiblings();
    const name = within(header).getByRole("button", { name: "settings for Studio" });

    await user.tab();
    expect(document.activeElement).toBe(name);

    // What the browser delivers for the Menu key, from the element that has focus.
    fireEvent.contextMenu(name, { clientX: 40, clientY: 60 });

    expect(await screen.findByRole("menu", { name: "more actions for Studio" })).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(name));
  });

  /*
    Right-click stays the fast path, and is the route the <kbd>Menu</kbd> key and <kbd>Shift+F10</kbd>
    also produce -- so this is the case that would notice if the row stopped listening on the header.
  */
  it("opens the machine's menu, naming the machine", async () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    fireEvent.contextMenu(headerAndSiblings().header, { clientX: 40, clientY: 60 });
    const menu = await screen.findByRole("menu", { name: "more actions for Studio" });
    /*
      Scoped to the menu, because the row's name carries this same label: one action offered twice
      (the name and this item), deliberately sharing one phrasing so it does not read as two. An
      unscoped `getByLabelText` matched both and failed on the ambiguity -- which is the assertion
      doing its job, and the reason it is anchored to the menu rather than made vaguer.
    */
    expect(within(menu).getByLabelText("settings for Studio")).toBeTruthy();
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

/**
 * The count's slot while an answer is outstanding.
 *
 * `awaitingSessionList` is the store's record of the machines a session list has been *asked* of and
 * not heard back from, and while a machine is in it the slot cannot honestly hold a `0`: `0` and "no
 * answer yet" are different facts, and a row is read as though they were the same.
 *
 * The record is deliberately of the **question**, not of the answer - which is why every other case
 * in this file needs no setup to show a number. See `SessionState.awaitingSessionList`.
 */
describe("MachineSection - the count while an answer is outstanding", () => {
  const LOADING = "Counting sessions on this machine…";

  /** Like `mount`, plus the one fact that makes this row's count outstanding. */
  function mountAwaiting(group: HostGroup, over?: (store: ReturnType<typeof createSessionStore>) => void) {
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    store.getState().setMachineAccess([{ machineId: "m-1", permission: "write" }], SERVER_ID);
    store.getState().setMachineCollapsed(group.machineId, false);
    store.getState().awaitSessionList(group.machineId);
    over?.(store);
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={group}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
    return store;
  }

  it("spins in the number's place until the answer lands", () => {
    const store = mountAwaiting(host({ sessions: [] }));
    expect(screen.getByRole("img", { name: LOADING })).toBeTruthy();
    // Nothing claims a count while it is unknown - a `0` here is the defect, not the fallback.
    expect(screen.queryByTitle("0 sessions")).toBeNull();

    act(() => { store.getState().settleSessionList("m-1"); });

    expect(screen.queryByRole("img", { name: LOADING })).toBeNull();
    expect(screen.getByTitle("0 sessions").textContent).toBe("0");
  });

  /*
    Nothing outstanding, nothing spinning - and this is the case that keeps every fixture, scenario
    and screenshot quiet without any of them saying so. It is the whole reason the store records the
    question rather than the answer.
  */
  it("shows the number when nothing has been asked", () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    expect(screen.queryByRole("img", { name: LOADING })).toBeNull();
    expect(screen.getByTitle("1 sessions").textContent).toBe("1");
  });

  /* One slot, so an answer landing cannot move the `+` under a cursor already on its way to it. */
  it("occupies exactly the slot the number will take", () => {
    mountAwaiting(host({ sessions: [] }));
    expect(rowOrder(headerAndSiblings().header)).toEqual([
      "You can run and type here",
      "settings for Studio",
      "collapse Studio",
      "spacer",
      LOADING,
      "new chat on Studio",
      "menu anchor",
    ]);
  });

  it.each([
    ["the enrol offer, which has no machine to ask", host({ pending: true, known: false })],
    ["a synthetic off-roster row, which nothing will answer for", host({ known: false, sessions: [session("s-1")] })],
  ] as const)("does not spin for %s", (_label, group) => {
    mountAwaiting(group);
    expect(screen.queryByRole("img", { name: LOADING })).toBeNull();
  });

  /*
    And the enrol offer draws **no number either**, which is the one row that opts out of "always".

    It is a box that is not on the relay yet, so there is no machine whose sessions could be counted;
    `host.sessions` is empty by construction and "0 sessions" would be a result stated about a machine
    that does not exist. Raised by an independent review.
  */
  it("draws neither a count nor a spinner on the enrol offer", () => {
    mountAwaiting(host({ pending: true, known: false }));
    expect(screen.queryByTitle("0 sessions")).toBeNull();
    expect(screen.queryByRole("img", { name: LOADING })).toBeNull();
  });

  /*
    An offline machine **does** keep spinning, which is the one arm of this rule that reads wrong at
    first glance. A question asked before the machine dropped is still outstanding, and the event that
    ends the wait is the pool letting the machine go (`forgetMachine` settles it) rather than the
    registry's liveness flipping - so deciding this from `online` would clear the spinner while the
    answer was genuinely still in flight.
  */
  it("keeps spinning for a machine that went offline with a question outstanding", () => {
    mountAwaiting(host({ online: false }));
    expect(screen.getByRole("img", { name: LOADING })).toBeTruthy();
  });

  /*
    A machine we could not *ask* is not a machine we are waiting on. The dot already says unreachable
    in red, and a spinner beside it would read as progress where the pool is in a backoff.
  */
  it("does not spin for a machine the pool cannot reach", () => {
    mountAwaiting(host({ sessions: [] }), (store) => {
      store.getState().setMachineDialFailure("m-1", {
        machineId: "m-1",
        attempts: 1,
        reason: "machine.join denied",
        retryAfter: Date.now() + 1_000,
      });
    });
    expect(screen.queryByRole("img", { name: LOADING })).toBeNull();
    expect(screen.getByTitle("0 sessions").textContent).toBe("0");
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
