import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { eventToCombo, isBindableCombo, isTypingTarget, useKeybindings } from "./useKeybindings.js";
import { navigateBack, navigateForward } from "../workbench/history.js";
import { onSearchIntent, resetSearchIntent, type SearchIntent } from "../search/intent.js";
import { resetWorkspacePage, useWorkspacePage } from "../components/workspacePages/route.js";

vi.mock("../workbench/history.js", () => ({
  navigateBack: vi.fn(async () => {}),
  navigateForward: vi.fn(async () => {}),
}));

describe("eventToCombo", () => {
  it("serializes a plain key", () => {
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "ArrowLeft" }))).toBe("ArrowLeft");
  });

  it("prefixes modifiers in a stable order", () => {
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true }))).toBe("Alt+ArrowLeft");
    expect(eventToCombo(new KeyboardEvent("keydown", { key: "]", ctrlKey: true }))).toBe("Ctrl+]");
    expect(
      eventToCombo(new KeyboardEvent("keydown", { key: "K", ctrlKey: true, shiftKey: true })),
    ).toBe("Ctrl+Shift+K");
  });
});

describe("isBindableCombo", () => {
  it("requires a real modifier, or a key that types nothing", () => {
    expect(isBindableCombo({ key: "j", ctrlKey: true, altKey: false, metaKey: false })).toBe(true);
    expect(isBindableCombo({ key: "F7", ctrlKey: false, altKey: false, metaKey: false })).toBe(true);
    expect(isBindableCombo({ key: "a", ctrlKey: false, altKey: false, metaKey: false })).toBe(false);
    expect(isBindableCombo({ key: " ", ctrlKey: false, altKey: false, metaKey: false })).toBe(false);
    expect(isBindableCombo({ key: "ArrowLeft", ctrlKey: false, altKey: false, metaKey: false })).toBe(false);
    // F-keys only up to F24; `Foo` must not slip through the pattern.
    expect(isBindableCombo({ key: "F25", ctrlKey: false, altKey: false, metaKey: false })).toBe(false);
    expect(isBindableCombo({ key: "Foo", ctrlKey: false, altKey: false, metaKey: false })).toBe(false);
    // A lone modifier arrives with its own flag already set, so the flag test alone would accept it.
    expect(isBindableCombo({ key: "Control", ctrlKey: true, altKey: false, metaKey: false })).toBe(false);
    expect(isBindableCombo({ key: "Alt", ctrlKey: false, altKey: true, metaKey: false })).toBe(false);
    expect(isBindableCombo({ key: "Meta", ctrlKey: false, altKey: false, metaKey: true })).toBe(false);
  });
});

describe("isTypingTarget", () => {
  it("recognises the places a keystroke is text", () => {
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    // jsdom does not implement `isContentEditable`, so the attribute is what it can be asked about.
    Object.defineProperty(editable, "isContentEditable", { value: true });
    const widget = document.createElement("div");
    widget.setAttribute("role", "textbox");

    expect(isTypingTarget(document.createElement("input"))).toBe(true);
    expect(isTypingTarget(document.createElement("textarea"))).toBe(true);
    expect(isTypingTarget(editable)).toBe(true);
    expect(isTypingTarget(widget)).toBe(true);

    expect(isTypingTarget(document.createElement("button"))).toBe(false);
    expect(isTypingTarget(document.createElement("div"))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });

  it("does not count an input that takes no text", () => {
    // A shortcut suppressed over a checkbox or a slider is a shortcut lost for no reason.
    const of = (type: string) => {
      const input = document.createElement("input");
      input.type = type;
      return input;
    };
    for (const type of ["checkbox", "radio", "range", "button", "submit", "reset", "file", "color", "image"]) {
      expect(isTypingTarget(of(type)), type).toBe(false);
    }
    for (const type of ["text", "search", "password", "email", "number"]) {
      expect(isTypingTarget(of(type)), type).toBe(true);
    }
    const readOnly = of("text");
    readOnly.readOnly = true;
    expect(isTypingTarget(readOnly)).toBe(false);
  });
});

/**
 * The half of the trap that lives in the dispatcher.
 *
 * Even with the editor refusing bare keys, a binding stored by an older build is still on disk - and
 * a shortcut that fires while somebody is typing is unusable regardless of what it is bound to.
 */
describe("useKeybindings", () => {
  beforeEach(() => {
    vi.mocked(navigateBack).mockClear();
    vi.mocked(navigateForward).mockClear();
    // The mailbox is a module global, so an intent left parked by one case would be handed to
    // the next component that mounts in another.
    resetSearchIntent();
    // Same reasoning for the route: a page left open by one case would make the next one pass
    // without the chord having opened anything.
    resetWorkspacePage();
  });

  /** The route read back the way the host reads it, so a passing case implies a page would render. */
  const openPage = () => renderHook(() => useWorkspacePage()).result.current;

  function press(target: EventTarget, init: KeyboardEventInit): void {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
  }

  it("fires on the bound combo outside a text field", () => {
    renderHook(() => useKeybindings({ navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+F" }));
    const button = document.body.appendChild(document.createElement("button"));

    press(button, { key: "[", ctrlKey: true });
    expect(navigateBack).toHaveBeenCalledTimes(1);
    press(button, { key: "]", ctrlKey: true });
    expect(navigateForward).toHaveBeenCalledTimes(1);

    button.remove();
  });

  /**
   * The guard must be exactly as wide as the defect. `Alt+ArrowLeft` is the *default* binding and
   * types nothing, so suppressing it in the composer would take history navigation away from the pane
   * it is used in most - one silent loss of function traded for another.
   */
  it("still fires a modified combo inside a text field", () => {
    renderHook(() => useKeybindings({ navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight", openSearch: "Ctrl+Shift+F" }));
    const input = document.body.appendChild(document.createElement("textarea"));

    press(input, { key: "ArrowLeft", altKey: true });
    expect(navigateBack).toHaveBeenCalledTimes(1);
    press(input, { key: "F7" });
    expect(navigateForward).not.toHaveBeenCalled();

    input.remove();
  });

  it("does not fire while the user is typing", () => {
    // The binding a broken settings pane could leave behind: a bare printable key.
    renderHook(() => useKeybindings({ navBack: "a", navForward: "b", openSearch: "Ctrl+Shift+F" }));
    const input = document.body.appendChild(document.createElement("textarea"));

    press(input, { key: "a" });
    press(input, { key: "b" });

    expect(navigateBack).not.toHaveBeenCalled();
    expect(navigateForward).not.toHaveBeenCalled();
    input.remove();
  });

  /*
   * Two mailboxes, and the chord has to post to both.
   *
   * Search is a page in the editor area, so nothing is mounted to receive an intent until the route
   * says so - a chord that only published the intent would land it in an empty room. And the page
   * may already be open, in which case the route is a no-op and the focus is the entire effect. So
   * neither half implies the other, and asserting only one would let the other rot.
   *
   * Asserted through the mailboxes rather than through a mocked pane because there is no pane: this
   * hook is called above the JSX that could hold a provider, which is why both are module state.
   */
  it("opens the search page and asks for the box, from a text field included", () => {
    const seen: SearchIntent[] = [];
    const stop = onSearchIntent((intent) => seen.push(intent));
    renderHook(() =>
      useKeybindings({ navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+F" }),
    );
    const button = document.body.appendChild(document.createElement("button"));

    expect(openPage()).toBeUndefined();
    press(button, { key: "F", ctrlKey: true, shiftKey: true });
    expect(openPage()).toBe("search");
    // Empty and idle: the chord asks for the box, not for a fan-out across every machine using
    // whatever query happened to be left in it.
    expect(seen).toEqual([{ query: "", run: false }]);

    /*
     * And from inside a text field too, which is the deliberate half. `isBindableCombo` gates the
     * typing guard, so a chord that types nothing keeps working where it is used most - the box
     * this chord *focuses* is itself a text input, and suppressing it there would make a second
     * press a no-op. Only a bare printable key left on disk by an older build is swallowed.
     */
    const input = document.body.appendChild(document.createElement("input"));
    press(input, { key: "F", ctrlKey: true, shiftKey: true });
    expect(seen).toHaveLength(2);
    // A second press on an open page is not a toggle: the chord is "search", never "stop searching".
    expect(openPage()).toBe("search");

    stop();
    input.remove();
    button.remove();
  });

  it("still lets an already-handled keystroke through untouched", () => {
    renderHook(() => useKeybindings({ navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+F" }));
    const button = document.body.appendChild(document.createElement("button"));

    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "[", ctrlKey: true });
    event.preventDefault(); // a Monaco action claimed it first
    button.dispatchEvent(event);

    expect(navigateBack).not.toHaveBeenCalled();
    button.remove();
  });
});
