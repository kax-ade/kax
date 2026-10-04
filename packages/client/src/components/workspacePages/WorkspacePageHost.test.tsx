import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { emptyContext } from "../../store/context.js";
import { createSessionStore } from "../../store/store.js";
import {
  getWorkspaceRoute,
  openMachineSettings,
  openWorkspacePage,
  resetWorkspacePage,
  useWorkspacePage,
} from "./route.js";
import { pageUnderneathOf, WorkspacePageHost } from "./WorkspacePageHost.js";

vi.mock("./SearchPage.js", () => ({ SearchPage: () => <div>search body</div> }));
vi.mock("./WorkspaceSettingsPage.js", () => ({
  // The section it was handed, on an attribute, so a case can tell Members from the rest of it.
  WorkspaceSettingsPage: ({ section }: { section?: string }) => (
    <div data-section={section ?? ""}>settings body</div>
  ),
}));
vi.mock("./MachineSettingsPage.js", () => ({
  MachineSettingsPage: () => <div>machine body</div>,
}));
vi.mock("./PluginStorePage.js", () => ({ PluginStorePage: () => <div>plugin store body</div> }));

beforeEach(() => {
  resetWorkspacePage();
});

function Probe() {
  return <span data-testid="page">{useWorkspacePage() ?? "none"}</span>;
}

const page = () => screen.getByTestId("page").textContent;

function mount({ strict = false, underneath, shared = false }: { strict?: boolean; underneath?: "conversation" | "editor" | "home"; shared?: boolean } = {}) {
  const store = createSessionStore();
  if (shared) {
    const context = emptyContext("relay", "srv-1");
    context.relayUrl = "wss://relay.test";
    store.getState().addServer({ serverId: "srv-1", relayUrl: "wss://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me" });
    store.getState().upsertContext(context);
    store.getState().setActiveScope({ contextId: "srv-1", workspaceId: "w-1" });
  }
  const tree = (
    <AppProvider
      value={{
        store,
        // The machine page's General section reads the machine's own name on mount; the host is
        // what these cases are about, so the answer only has to exist.
        controller: { readMachineName: async () => ({ name: null, hostname: "studio-host", version: "v1" }) } as unknown as Controller,
      }}
    >
      <WorkspacePageHost {...(underneath === undefined ? {} : { underneath })} />
      <Probe />
    </AppProvider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return store;
}

describe("WorkspacePageHost", () => {
  /*
    A section is a Settings-only argument, enforced by the overloads on `openWorkspacePage` rather
    than only by the route union it writes into.

    A **type**-level fence, because there is no runtime behaviour to observe: the body already
    discards a stray section, so a test that called it and asserted the route would pass whether or
    not the signature accepted the call. `@ts-expect-error` fails the typecheck if the error it
    names ever stops occurring, which is exactly the regression -- a signature loosened back to
    `(id, section?)` -- that nothing else here would catch.
  */
  it("takes a section only for Settings", () => {
    openWorkspacePage("settings", "machines");
    // @ts-expect-error -- Search has no sections, so it must not accept one.
    openWorkspacePage("search", "machines");
    // @ts-expect-error -- Members is a section of Settings now, not a page of its own.
    openWorkspacePage("members");
    resetWorkspacePage();
  });

  /*
    `returnTo` is gone from the machine route, so there is no "up to the section I came from" left to
    honour: a machine page closes to whatever is underneath like every other page.

    The fence is a **type**, not a render, and deliberately: the caller that used to pass it
    (`MachinesSection`'s permissions button) only ever passed it *through*, and the behaviour the
    reader sees is asserted by "closes a machine page to the conversation" below. Restoring it would
    take the field back on the route as well - which is what this fails on, the same way the section
    fence above fails on a loosened signature rather than on a stray argument the body discards.
  */
  it("refuses a returnTo on a machine page", () => {
    openMachineSettings({
      machineId: "m-1",
      machineName: "Studio",
      section: "permissions",
      // @ts-expect-error -- `returnTo` was retired with the `<`; the field is not on the route.
      returnTo: "machines",
    });
    resetWorkspacePage();
  });

  it("renders nothing at all until a page is asked for", () => {
    mount();
    expect(screen.queryByText("settings body")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it.each([
    ["search", "Search all chats", "search body"],
    ["plugins", "Plugin Store", "plugin store body"],
    ["settings", "Workspace settings", "settings body"],
  ] as const)("frames the %s page with its own title", (id, title, body) => {
    mount();
    act(() => openWorkspacePage(id));

    expect(screen.getByRole("region", { name: title })).toBeDefined();
    expect(screen.getByText(body)).toBeDefined();
  });

  /*
    Members was a page with its own title; it is a section of the settings page now. Asked for, it
    frames the *settings* page and hands it the section to land on - one page, one title, whichever
    door it was opened from.
  */
  it("frames Members as the settings page, opened on its Members section", () => {
    mount();
    act(() => openWorkspacePage("settings", "members"));

    expect(screen.getByRole("region", { name: "Workspace settings" })).toBeDefined();
    expect(screen.getByText("settings body").getAttribute("data-section")).toBe("members");
    expect(page()).toBe("settings");
  });

  /*
    Close, not back. The header carries one `x` on its right and no `<` on its left, the format the
    session panel beside it uses: the editor area shows the one thing you opened, so closing puts
    the conversation back. Both halves are asserted, because an `x` added beside a surviving `<`
    would pass on the first half alone and leave the old affordance still on screen.
  */
  it("closes to the conversation, and offers no back chevron", async () => {
    const store = mount();
    act(() => store.getState().setActiveSession("s-1"));
    act(() => openWorkspacePage("settings", "members"));

    expect(screen.queryByLabelText("back to the conversation")).toBeNull();
    await userEvent.setup().click(screen.getByLabelText("close, back to the conversation"));

    expect(page()).toBe("none");
  });

  /*
    The *icon* and its *side*, not just the label. The case above asserts the old name is gone, which
    a `ChevronLeft` wearing the new label would also satisfy - and so would an `x` still drawn before
    the title. Both halves of "the session panel's format" are what the instruction asked for, so
    both are pinned: lucide's own class for the glyph, and `compareDocumentPosition` for the side.

    `lucide-x`/`lucide-chevron-left` rather than a snapshot, which is the idiom `ui/select.test.tsx`
    documents: what matters is which glyph drew, not its path data.
  */
  it("draws an x on the right of the title, not a chevron on the left", () => {
    const store = mount();
    // A conversation underneath, so the label is the plain one and not one of the home variants.
    act(() => store.getState().setActiveSession("s-1"));
    act(() => openWorkspacePage("settings"));

    const close = screen.getByLabelText("close, back to the conversation");
    expect(close.querySelector(".lucide-x")).toBeTruthy();
    expect(close.querySelector(".lucide-chevron-left")).toBeNull();

    const title = screen.getByRole("heading", { name: "Workspace settings" });
    expect(title.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /*
    With no conversation and no draft open, closing a page shows home again, so the `x` names home
    -- "This machine" in a local workspace, "Start" in a shared one -- rather than a conversation that
    is not there. Opening Search from the Start page is the ordinary way to arrive here.
  */
  it("names this machine's page when nothing is open in a local workspace", async () => {
    mount();
    act(() => openWorkspacePage("search"));

    await userEvent.setup().click(screen.getByLabelText("close, back to this machine's page"));
    expect(page()).toBe("none");
  });

  it("names Start when nothing is open in a shared workspace", () => {
    mount({ shared: true });
    act(() => openWorkspacePage("search"));

    expect(screen.getByLabelText("close, back to Start")).toBeDefined();
  });

  // A draft keeps home away just as a conversation does (`AppShell`), so the `x` names it.
  it("names the conversation while only a draft is open", () => {
    const store = mount();
    act(() => store.getState().setActiveDraft("m-1"));
    expect(store.getState().activeDraftMachineId).toBe("m-1");
    act(() => openWorkspacePage("search"));

    expect(screen.getByLabelText("close, back to the conversation")).toBeDefined();
  });

  // A file or plugin tab keeps home away too, which only `AppShell` can see; it says so.
  it("names the editor when AppShell reports one underneath", () => {
    mount({ underneath: "editor" });
    act(() => openWorkspacePage("search"));

    expect(screen.getByLabelText("close, back to the editor")).toBeDefined();
  });

  /*
    One machine's settings used to be the page that went *up* rather than to the chat, because it is
    the only one reachable from another page. The chrome is one format now, so it closes like the
    rest: the opener's section is not consulted and the conversation comes back.
  */
  it("closes a machine page to the conversation, whichever section opened it", async () => {
    const store = mount();
    act(() => store.getState().setActiveSession("s-1"));
    act(() =>
      openMachineSettings({
        machineId: "m-1",
        machineName: "Studio",
        section: "permissions",
      }),
    );

    await userEvent.setup().click(screen.getByLabelText("close, back to the conversation"));

    expect(page()).toBe("none");
  });

  /** Escape is the same gesture as the close button, so it does the same thing. */
  it("closes a machine page on Escape too", () => {
    mount();
    act(() =>
      openMachineSettings({
        machineId: "m-1",
        machineName: "Studio",
        section: "permissions",
      }),
    );

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });

    expect(getWorkspaceRoute()).toBeUndefined();
  });

  it("closes on Escape", () => {
    mount();
    act(() => openWorkspacePage("settings"));

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });

    expect(page()).toBe("none");
  });

  /*
   * Escape is also how the query box clears itself and how a completion list closes. A nearer
   * handler that has already acted on the press marks it, and this listener must respect that or one
   * key would do two things - closing the page out from under someone shutting a dropdown.
   */
  it("leaves Escape alone once a nearer handler has claimed it", () => {
    mount();
    act(() => openWorkspacePage("settings"));

    act(() => {
      const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      event.preventDefault();
      window.dispatchEvent(event);
    });

    expect(page()).toBe("settings");
  });

  /** Every route into a conversation goes through the active session, so one rule covers them all. */
  it("closes when the user goes to a conversation", () => {
    const store = mount();
    act(() => openWorkspacePage("settings", "members"));

    act(() => store.getState().setActiveSession("s-1"));

    expect(page()).toBe("none");
  });

  /*
   * Leaving a conversation is not arriving at one. Ending a session, or a store reset that clears
   * `activeSessionId`, moves the user *to* the empty editor - which is exactly where a page belongs
   * - so closing there would take away the page they had just been reading for no reason they could
   * name. The rule the header states is "goes to a conversation", and `undefined` is not one.
   */
  it("stays open when the active session merely goes away", () => {
    const store = mount();
    act(() => store.getState().setActiveSession("s-1"));
    act(() => openWorkspacePage("settings", "members"));

    act(() => store.getState().setActiveSession(undefined));

    expect(page()).toBe("settings");
  });

  /* And the remembered value still moves, so the *next* real arrival closes it. */
  it("still closes on the next conversation after one went away", () => {
    const store = mount();
    act(() => store.getState().setActiveSession("s-1"));
    act(() => openWorkspacePage("settings", "members"));
    act(() => store.getState().setActiveSession(undefined));

    act(() => store.getState().setActiveSession("s-2"));

    expect(page()).toBe("none");
  });

  /*
   * Opening Settings puts a page on screen with nothing focused, so the first Tab starts
   * from wherever the caret was left - usually the sidebar row that was just pressed - and Escape
   * works only because the listener is on the window. Focusing the region moves the user *into* the
   * page, which is what a keyboard user needs and what a screen reader announces.
   *
   * Search is excluded on purpose: its own box asks for the caret, and a child's focus effect runs
   * before the parent's, so focusing the region here would take it straight back off the box.
   */
  it.each([
    ["settings", true],
    ["plugins", true],
    ["search", false],
  ] as const)("moves focus into the %s page: %s", (id, focused) => {
    mount();
    act(() => openWorkspacePage(id));

    const region = screen.getByRole("region");
    expect(document.activeElement === region).toBe(focused);
  });

  it("stays open when a page is opened while a session is already active", () => {
    const store = mount();
    act(() => store.getState().setActiveSession("s-1"));

    act(() => openWorkspacePage("settings", "members"));

    expect(page()).toBe("settings");
  });

  /*
   * A page open *before* the host mounts, which is reachable because the route is module state that
   * outlives any one mount - and is the ordering that catches the guard this effect must not use.
   *
   * `StrictMode` sets an effect up, tears it down and sets it up again while refs survive the
   * rehearsal, so a `hasRun` boolean is already spent by the second setup and the close path runs on
   * a page nobody navigated away from. Comparing a remembered *value* cannot be fooled that way,
   * because the session did not change. Development-only, and therefore easy to ship.
   */
  it("keeps an already-open page through StrictMode's replayed effects", () => {
    openWorkspacePage("search");

    mount({ strict: true });

    expect(page()).toBe("search");
    expect(screen.getByText("search body")).toBeDefined();
  });
});

describe("pageUnderneathOf", () => {
  const facts = { sessionOpen: false, draftOpen: false, editorOpen: false, sessionEditorActive: undefined };
  // A focused file or plugin tab keeps the remembered session id and clears `sessionEditorActive`:
  // what dismissing a page shows is that editor, not the conversation behind it.
  it("names the focused editor over a remembered session", () => {
    expect(pageUnderneathOf({ ...facts, sessionOpen: true, editorOpen: true, sessionEditorActive: false })).toBe("editor");
  });
  it("names the conversation when its editor has focus, even beside another editor", () => {
    expect(pageUnderneathOf({ ...facts, sessionOpen: true, editorOpen: true, sessionEditorActive: true })).toBe("conversation");
  });
  it("names a draft as the conversation", () => {
    expect(pageUnderneathOf({ ...facts, draftOpen: true })).toBe("conversation");
  });
  it("names an editor with no session behind it", () => {
    expect(pageUnderneathOf({ ...facts, editorOpen: true })).toBe("editor");
  });
  it("names home when nothing is open", () => {
    expect(pageUnderneathOf(facts)).toBe("home");
  });
});
