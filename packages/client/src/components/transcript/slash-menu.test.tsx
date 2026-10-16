/**
 * The `/` menu, driven through a real textarea.
 *
 * A plain `<textarea>` stands in for `ComposerPrimitive.Input` — carrying the same
 * `data-cadre-composer` attribute the menu finds it by — plus a keydown handler that records
 * whether a **submit** would have happened. That last part is the point: the composer is
 * `submitMode="enter"`, so the property this feature rests on is that Enter reaches the menu and not
 * the send path, and only a listener positioned like assistant-ui's can show that.
 */

import { emptyConfigStore } from "../../store/configStore.js";
import { emptyCredentialStore } from "../../store/credentials.js";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SlashCommand } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { PlatformProvider } from "../../platform/context.js";
import type { Platform } from "../../platform/types.js";
import { SlashCommandMenu } from "./SlashCommandMenu.js";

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

const COMMANDS: SlashCommand[] = [
  { name: "goal", source: "cadre" },
  { name: "loop", source: "cadre" },
  { name: "model", source: "cadre" },
  { name: "compact", source: "vendor", description: "Clear history but keep a summary" },
  { name: "rewind", source: "vendor", argumentHint: "[n]" },
];

/** What `/model ` completes to in these cases: one row, id and label. */
const MODELS = [{ id: "claude-sonnet-5", label: "Sonnet 5" }];

function mount(commands: readonly SlashCommand[] = COMMANDS) {
  const onSubmit = vi.fn();
  const store = createSessionStore();
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller: {} as unknown as Controller }}>
        <div data-cadre-composer-root>
          <textarea
            data-cadre-composer=""
            aria-label="Message"
            onKeyDown={(event) => {
              if (event.key === "Enter") onSubmit();
            }}
          />
          <SlashCommandMenu commands={commands} vendorName="Codex" models={MODELS} />
        </div>
      </AppProvider>
    </PlatformProvider>,
  );
  return { box: screen.getByLabelText("Message") as HTMLTextAreaElement, onSubmit };
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("the / menu", () => {
  it("stays shut until a slash starts the draft", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "hello");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("opens on a bare slash and offers everything", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());
    expect(screen.getAllByRole("option")).toHaveLength(5);
  });

  /** The case that matters most here: paths are typed constantly in this repository. */
  it("does not open inside a path", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "look at src/foo");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  /**
   * The argument stage: once the name is complete, the menu offers what may follow it, and Enter
   * completes the word rather than sending. `/goal ` → `pause resume clear`; `/goal ship` is free
   * text and closes it.
   */
  it("offers goal's words after the name, and Enter completes one without sending", async () => {
    const { box, onSubmit } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/goal ");
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(
        expect.arrayContaining([expect.stringContaining("pause")]),
      ),
    );
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(box.value).toBe("/goal pause "));
    expect(onSubmit).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  /**
   * Completing the name hands straight over to the argument stage. The hook latches the run it
   * finds after a completion so a menu never reopens on the row just chosen — and a *different*
   * stage is not that row, so it opens rather than waiting for the reader to type again.
   */
  it("opens the argument stage the moment the name is completed", async () => {
    const { box, onSubmit } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/go");
    await waitFor(() => expect(screen.getByRole("option").textContent).toContain("/goal"));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(box.value).toBe("/goal "));
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
        expect.stringContaining("pause"),
        expect.stringContaining("resume"),
        expect.stringContaining("clear"),
      ]),
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("offers the roster after /model, id and label", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/model ");
    await waitFor(() => expect(screen.getByRole("option").textContent).toContain("claude-sonnet-5"));
    expect(screen.getByRole("option").textContent).toContain("Sonnet 5");
  });

  it("closes on free text after the name", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/goal ship");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("filters as the name is typed, and closes when nothing matches", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/go");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    expect(screen.getByRole("option").textContent).toContain("/goal");

    await userEvent.type(box, "zzz");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  /**
   * The trap the `@`-menu's header records as having shipped once. `preventDefault` alone is not
   * enough — the listener has to stop the event in the capture phase — so this asserts the submit
   * that a bubble-phase handler like assistant-ui's would have run.
   */
  it("chooses on Enter and does not send the message", async () => {
    const { box, onSubmit } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/go");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));

    await userEvent.keyboard("{Enter}");
    expect(box.value).toBe("/goal ");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  /**
   * Choosing leaves the caret past the space, so the next keystroke starts the argument rather than
   * extending the command name.
   *
   * **Asserted as a caret position rather than by typing more**, and the reason is the test library
   * rather than the composer. `userEvent` caches its own idea of an element's value once it has
   * typed there, and the menu writes through the prototype's value setter precisely to bypass that
   * kind of interception — so a follow-on `type`/`keyboard` here edits `"/go"`, the string
   * `userEvent` still believes in, and produces `/goship it`. Nothing in the app sees that value:
   * the e2e types an argument after choosing, in a real browser, which is where the claim belongs.
   */
  it("leaves the caret ready for an argument", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/go");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await userEvent.keyboard("{Enter}");

    expect(box.value).toBe("/goal ");
    expect(box.selectionStart).toBe("/goal ".length);
  });

  /**
   * And the menu is gone, rather than reopening on the name it just completed. A command with an
   * argument grammar hands over to its argument stage instead (see "opens the argument stage the
   * moment the name is completed"), so this is shown on one without.
   */
  it("closes once an argumentless command is chosen", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/comp");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(box.value).toBe("/compact "));
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  /**
   * A highlighted run is replaced, not kept.
   *
   * Slicing from `selectionStart` left the selected text behind — `/go` with `go` selected became
   * `/goal go` — and somebody who highlights something before choosing a replacement means it to
   * go. Raised by an independent review. The `@` menu reads the same line of the shared hook, so
   * this covers both.
   */
  it("replaces a selected run rather than typing around it", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/go");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    // Select the `go`, the way a drag would, and tell the menu the caret moved.
    box.setSelectionRange(1, 3);
    box.dispatchEvent(new Event("select", { bubbles: true }));
    await waitFor(() => expect(screen.getAllByRole("option").length).toBeGreaterThan(1));

    const goal = screen.getAllByRole("option").find((row) => row.textContent?.includes("/goal"));
    expect(goal).toBeDefined();
    fireEvent.mouseDown(goal as HTMLElement);
    await waitFor(() => expect(box.value).toBe("/goal "));
  });

  it("moves the highlight with the arrows", async () => {
    const { box } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(5));
    expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");

    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() =>
      expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true"));
  });

  it("dismisses on Escape without sending anything", async () => {
    const { box, onSubmit } = mount();
    await userEvent.click(box);
    await userEvent.type(box, "/go");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeDefined());

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(box.value).toBe("/go");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  describe("what each row says", () => {
    it("gives a CADRE command its label and grammar from the catalogue", async () => {
      const { box } = mount();
      await userEvent.click(box);
      await userEvent.type(box, "/loop");
      await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
      const row = screen.getByRole("option");
      expect(row.textContent).toContain("Repeat a prompt on a schedule");
      expect(row.textContent).toContain("<interval> <prompt>");
    });

    /** A vendor's prose comes off the wire, already localised by the vendor. */
    it("gives a vendor command the description it advertised", async () => {
      const { box } = mount();
      await userEvent.click(box);
      await userEvent.type(box, "/comp");
      await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
      expect(screen.getByRole("option").textContent)
        .toContain("Clear history but keep a summary");
    });

    it("heads the vendor half once, and only when there is one", async () => {
      const { box } = mount();
      await userEvent.click(box);
      await userEvent.type(box, "/");
      await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(5));
      expect(screen.getAllByText("Codex commands")).toHaveLength(1);

      // Filtered down to CADRE's own, the heading has nothing to head.
      await userEvent.type(box, "goal");
      await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
      expect(screen.queryByText("Codex commands")).toBeNull();
    });

    /**
     * A plugin's prompts arrive as `vendor` rows carrying `plugin`, between CADRE's and the
     * vendor's. Each plugin is its own section, under its own name, and is not the vendor's.
     */
    it("heads each plugin's prompts with the plugin's name, apart from the vendor's", async () => {
      const prompt = (name: string, id: string, plugin: string): SlashCommand => ({
        name, source: "vendor", description: `the ${name} prompt`, argumentHint: "<what>",
        plugin: { id, name: plugin },
      });
      const { box } = mount([
        { name: "goal", source: "cadre" },
        prompt("asset-studio:sprite", "cadre.asset-studio", "Asset Studio"),
        prompt("asset-studio:tiles", "cadre.asset-studio", "Asset Studio"),
        prompt("github:review", "cadre.github", "GitHub"),
        { name: "compact", source: "vendor", description: "Clear history but keep a summary" },
      ]);
      await userEvent.click(box);
      await userEvent.type(box, "/");
      await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(5));
      const rows = screen.getAllByRole("option").map((row) => row.textContent ?? "");
      expect(rows[1]).toMatch(/^Asset Studio\/asset-studio:sprite<what>the asset-studio:sprite prompt$/);
      expect(rows[2]).toMatch(/^\/asset-studio:tiles/);
      expect(rows[3]).toMatch(/^GitHub\/github:review/);
      expect(rows[4]).toMatch(/^Codex commands\/compact/);
    });

    /**
     * A capability the vendor lacks must produce a stated refusal rather than a silently missing
     * entry, or a reader never learns the command exists.
     */
    it("shows a refused command with its reason", async () => {
      const { box } = mount([{ name: "model", source: "cadre", refusal: "vendorLacksCapability" }]);
      await userEvent.click(box);
      await userEvent.type(box, "/mo");
      await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
      const row = screen.getByRole("option");
      expect(row.textContent).toContain("Codex cannot do this in place.");
      expect(row.getAttribute("aria-disabled")).toBe("true");
    });

    /** An unknown reason still says the true thing — which is why the enum is open. */
    it("falls back for a refusal this build cannot name", async () => {
      const { box } = mount([
        { name: "model", source: "cadre", refusal: "somethingNewer" as never },
      ]);
      await userEvent.click(box);
      await userEvent.type(box, "/mo");
      await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
      expect(screen.getByRole("option").textContent).toContain("Not available in this session.");
    });
  });

  /** Nothing advertised, nothing offered — a daemon that predates the event, and the draft pane. */
  it("offers nothing when the session has advertised nothing", async () => {
    const { box } = mount([]);
    await userEvent.click(box);
    await userEvent.type(box, "/");
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
