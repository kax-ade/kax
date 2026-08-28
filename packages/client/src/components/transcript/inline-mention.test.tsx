/**
 * The `@`-menu, driven through a real textarea.
 *
 * A plain `<textarea>` stands in for `ComposerPrimitive.Input` — carrying the same
 * `data-cadre-composer` attribute the menu finds it by — plus a keydown handler that records
 * whether a **submit** would have happened. That last part is the point: the composer is
 * `submitMode="enter"`, so the property this feature rests on is that Enter reaches the menu and not
 * the send path, and only a listener positioned like assistant-ui's can show that.
 */

import { emptyConfigStore } from "../../store/configStore.js";
import { emptyCredentialStore } from "../../store/credentials.js";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { PlatformProvider } from "../../platform/context.js";
import type { Platform } from "../../platform/types.js";
import { InlineMentionMenu } from "./InlineMentionMenu.js";
import type { MentionCandidate } from "./mentionQuery.js";
import type { PickedUser } from "./mentionDraft.js";

const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  localDaemon: null,
  credentials: emptyCredentialStore,
  config: emptyConfigStore,
  async getAppVersion() { return "test"; },
  themeReader() { return null; },
  async exportTheme() {},
  async openExternal() {},
};

const PEOPLE: MentionCandidate[] = [
  { userId: "u-bob", name: "Bob Chen", online: true },
  { userId: "u-cara", name: "Cara", online: false },
];

/**
 * The composer, as far as this menu is concerned.
 *
 * The bubble-phase Enter handler is assistant-ui's stand-in. It is the assertion target for "the
 * menu got there first", so it deliberately does *not* check `defaultPrevented` — a menu that only
 * called `preventDefault` without stopping propagation would still let a real listener registered
 * this way run, and this has to catch that.
 */
function Harness({ onPick, onSubmit }: { onPick: (u: PickedUser) => void; onSubmit: () => void }) {
  return (
    // `data-cadre-composer-root` because the menu scopes its lookup to its own composer rather than
    // the document's first one -- which is what stops two open session panels sharing one field.
    <div data-cadre-composer-root>
      <textarea
        data-cadre-composer=""
        aria-label="Message"
        onKeyDown={(event) => {
          if (event.key === "Enter") onSubmit();
        }}
      />
      <InlineMentionMenu people={PEOPLE} onPick={onPick} />
    </div>
  );
}

function mount() {
  const onPick = vi.fn();
  const onSubmit = vi.fn();
  const store = createSessionStore();
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller: {} as unknown as Controller }}>
        <Harness onPick={onPick} onSubmit={onSubmit} />
      </AppProvider>
    </PlatformProvider>,
  );
  const box = screen.getByLabelText("Message") as HTMLTextAreaElement;
  return { box, onPick, onSubmit };
}

beforeEach(() => localStorage.clear());

describe("inline @-menu", () => {
  it("stays shut until an @ is typed", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "hello");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("opens on @ and filters as the name is typed", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());
    expect(screen.getAllByRole("option")).toHaveLength(2);

    await userEvent.type(box, "ca");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    expect(screen.getByRole("option").textContent).toContain("Cara");
  });

  it("does not open for an @ inside a word", async () => {
    // `ops@example.com` must stay text, which is the same rule the daemon relies on.
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "ping ops@ex");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("closes once the query stops naming anybody", async () => {
    // The space-tolerant query has to give up, or `@Bob can you look` keeps a dead menu open.
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@Cara");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());
    await userEvent.type(box, " can you");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("Enter chooses a name and does NOT send the message", async () => {
    // **The property the whole feature rests on.** The composer is `submitMode="enter"`, so without
    // a capture-phase intercept the first Enter sends a half-written message and loses the pick.
    const { box, onPick, onSubmit } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@ca");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    await userEvent.keyboard("{Enter}");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onPick).toHaveBeenCalledWith({ userId: "u-cara", name: "Cara" });
    expect(box.value).toBe("@Cara ");
    /*
      **And the menu is shut.** The suite asserted the text and the pick but never this, which is
      how a real bug shipped: the completed run `@Cara ` still parses as a query, and the `keyup`
      that follows the very Enter that chose reopened the menu on it.
    */
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("Tab chooses and closes it too", async () => {
    // Same completed-run hazard as Enter, by the same route.
    const { box, onPick } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@ca");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    await userEvent.keyboard("{Tab}");
    expect(onPick).toHaveBeenCalledWith({ userId: "u-cara", name: "Cara" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("clicking a name chooses and closes it too", async () => {
    const { box, onPick } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@ca");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    await userEvent.click(screen.getByRole("option"));
    expect(onPick).toHaveBeenCalledWith({ userId: "u-cara", name: "Cara" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(box.value).toBe("@Cara ");
  });

  it("stays shut when the name lands against punctuation, where no space is added", async () => {
    // The other shape of a completed run: `@Cara` with the caret before a comma and no trailing
    // space. The latch is computed from the text after the write precisely so both shapes are
    // covered by one rule.
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "hey , look");
    // Caret back to just after "hey ", then type the mention so a comma follows it.
    box.setSelectionRange(4, 4);
    await userEvent.type(box, "@ca", { initialSelectionStart: 4, initialSelectionEnd: 4 });
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    await userEvent.keyboard("{Enter}");
    expect(box.value).toBe("hey @Cara, look");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("reopens once the completed run is edited again", async () => {
    // The latch is held against the *current* query, not for ever: backspacing into the name is a
    // reader changing their mind, and the menu has to come back for that.
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@ca");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

    // `@Cara ` -> `@Cara` -> `@Car`: a different query, so the latch lets go.
    await userEvent.keyboard("{Backspace}{Backspace}");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());
  });

  it("closes when a space is typed after a complete name, with no selection made", async () => {
    /*
      The reported case, driven the way it was hit: type the whole name and then a space, never
      touching the menu. It stayed open because the query was trimmed before matching, so `@Cara `
      still named Cara -- and nothing but deleting the space would shut it.

      Distinct from choosing a name, which the latch in `choose` handles. This one never chooses.
    */
    const { box, onPick } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@Cara");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    await userEvent.type(box, " ");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(onPick).not.toHaveBeenCalled();
    expect(box.value).toBe("@Cara ");
  });

  it("keeps offering a two-word name across its own space", async () => {
    // The other side of the same rule: `@Bob ` is not finished, it is on its way to "Bob Chen".
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@Bob ");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());
    expect(screen.getByRole("option").textContent).toContain("Bob Chen");
  });

  it("Enter sends normally once the menu is shut", async () => {
    // The intercept is scoped to an open menu; ordinary typing must be unaffected.
    const { box, onSubmit } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "just a message");
    await userEvent.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalled();
  });

  it("arrow keys move the selection, and Enter takes the highlighted one", async () => {
    const { box, onPick } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");

    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() =>
      expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true"));
    await userEvent.keyboard("{Enter}");
    expect(onPick).toHaveBeenCalledWith({ userId: "u-cara", name: "Cara" });
  });

  it("wraps around at the ends rather than sticking", async () => {
    const { box, onPick } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    // Up from the first lands on the last.
    await userEvent.keyboard("{ArrowUp}");
    await userEvent.keyboard("{Enter}");
    expect(onPick).toHaveBeenCalledWith({ userId: "u-cara", name: "Cara" });
  });

  it("Escape shuts the menu and leaves the text alone", async () => {
    const { box, onPick } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@ca");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(box.value).toBe("@ca");
    expect(onPick).not.toHaveBeenCalled();
  });

  it("replaces only the run being typed, keeping the rest of the draft", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "hey @bo");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());
    await userEvent.keyboard("{Enter}");
    expect(box.value).toBe("hey @Bob Chen ");
  });

  it("drives its own composer, not the first one on the page", async () => {
    // **Buddy mode mounts two session panels.** With a document-wide lookup both menus found the
    // *first* textarea, so choosing a name in the right-hand chat rewrote the left-hand draft.
    // Raised by an independent review.
    const store = createSessionStore();
    const pickLeft = vi.fn();
    const pickRight = vi.fn();
    render(
      <PlatformProvider value={webPlatform}>
        <AppProvider value={{ store, controller: {} as unknown as Controller }}>
          <>
            <div data-cadre-composer-root>
              <textarea data-cadre-composer="" aria-label="Left" />
              <InlineMentionMenu people={PEOPLE} onPick={pickLeft} />
            </div>
            <div data-cadre-composer-root>
              <textarea data-cadre-composer="" aria-label="Right" />
              <InlineMentionMenu people={PEOPLE} onPick={pickRight} />
            </div>
          </>
        </AppProvider>
      </PlatformProvider>,
    );

    const right = screen.getByLabelText("Right") as HTMLTextAreaElement;
    const left = screen.getByLabelText("Left") as HTMLTextAreaElement;
    await userEvent.click(right);
    await userEvent.type(right, "@ca");
    await waitFor(() => expect(screen.getAllByRole("listbox")).toHaveLength(1));
    await userEvent.keyboard("{Enter}");

    expect(right.value).toBe("@Cara ");
    expect(left.value).toBe("");
    expect(pickRight).toHaveBeenCalled();
    expect(pickLeft).not.toHaveBeenCalled();
  });

  it("leaves the keys alone while an IME is composing", async () => {
    // While composing CJK the IME itself uses the arrows to pick candidates and Enter to commit.
    // Stealing those loses the text being composed -- invisible to anybody testing in English, and
    // the worst thing this component can do. Raised by an independent review.
    const { box, onPick, onSubmit } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@ca");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    // `isComposing` is not settable through userEvent, so the event is built the way an IME's is.
    const composing = new KeyboardEvent("keydown", {
      key: "Enter", bubbles: true, cancelable: true,
    });
    Object.defineProperty(composing, "isComposing", { value: true });
    act(() => { box.dispatchEvent(composing); });

    expect(onPick).not.toHaveBeenCalled();
    expect(composing.defaultPrevented).toBe(false);
    expect(onSubmit).toHaveBeenCalled();
  });

  it("tells assistive technology which option is highlighted", async () => {
    // Focus stays in the textarea while the highlight moves, so `aria-activedescendant` is the only
    // thing that announces the change. Raised by an independent review.
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "@");
    await waitFor(() => expect(box.getAttribute("aria-expanded")).toBe("true"));

    const options = screen.getAllByRole("option");
    expect(box.getAttribute("aria-activedescendant")).toBe(options[0]?.id);
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() =>
      expect(box.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[1]?.id));

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(box.getAttribute("aria-expanded")).toBe("false"));
    expect(box.getAttribute("aria-activedescendant")).toBeNull();
  });

  it("offers nothing while disabled, however much is typed", async () => {
    const store = createSessionStore();
    render(
      <PlatformProvider value={webPlatform}>
        <AppProvider value={{ store, controller: {} as unknown as Controller }}>
          <div data-cadre-composer-root>
            <textarea data-cadre-composer="" aria-label="Message" />
            <InlineMentionMenu people={PEOPLE} onPick={vi.fn()} disabled />
          </div>
        </AppProvider>
      </PlatformProvider>,
    );
    const box = screen.getByLabelText("Message");
    await userEvent.click(box);
    await userEvent.type(box, "@");
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
