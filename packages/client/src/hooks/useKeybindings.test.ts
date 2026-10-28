import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";
import { eventToCombo, isBindableCombo, isTypingTarget, useKeybindings } from "./useKeybindings.js";
import { navigateBack, navigateForward } from "../workbench/history.js";
import { closeActiveSessionView } from "../components/closeSession.js";
import { onSearchIntent, resetSearchIntent, type SearchIntent } from "../search/intent.js";
import { resetWorkspacePage, useWorkspaceDialog } from "../components/workspacePages/route.js";

vi.mock("../workbench/history.js", () => ({
  navigateBack: vi.fn(async () => {}),
  navigateForward: vi.fn(async () => {}),
}));
vi.mock("../components/closeSession.js", () => ({
  closeActiveSessionView: vi.fn(async () => true),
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

  /** The dialog slot read back the way the host reads it, so a passing case implies Search would render. */
  const openPage = () => renderHook(() => useWorkspaceDialog()?.page).result.current;

  function press(target: EventTarget, init: KeyboardEventInit): void {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
  }

  it("fires on the bound combo outside a text field", () => {
    renderHook(() => useKeybindings({ navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" }));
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
    renderHook(() => useKeybindings({ navBack: "Alt+ArrowLeft", navForward: "Alt+ArrowRight", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" }));
    const input = document.body.appendChild(document.createElement("textarea"));

    press(input, { key: "ArrowLeft", altKey: true });
    expect(navigateBack).toHaveBeenCalledTimes(1);
    press(input, { key: "F7" });
    expect(navigateForward).not.toHaveBeenCalled();

    input.remove();
  });

  it("does not fire while the user is typing", () => {
    // The binding a broken settings pane could leave behind: a bare printable key.
    renderHook(() => useKeybindings({ navBack: "a", navForward: "b", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" }));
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
      useKeybindings({ navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" }),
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
    renderHook(() => useKeybindings({ navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" }));
    const button = document.body.appendChild(document.createElement("button"));

    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "[", ctrlKey: true });
    event.preventDefault(); // a Monaco action claimed it first
    button.dispatchEvent(event);

    expect(navigateBack).not.toHaveBeenCalled();
    button.remove();
  });
});

/**
 * The close chord (#975): the view of the open chat, from anywhere that is not a text field, a menu
 * or a dialog. `vscode` stands in for VS Code's own keybinding service, which also answers Ctrl/Cmd+W
 * on the window and ignores `defaultPrevented` - the reason the chord is claimed in the capture phase.
 */
describe("useKeybindings close chord", () => {
  const bindings = { navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" };
  const vscode = vi.fn();
  beforeEach(() => {
    vi.mocked(closeActiveSessionView).mockClear();
    vscode.mockClear();
    window.addEventListener("keydown", vscode);
  });
  afterEach(() => window.removeEventListener("keydown", vscode));
  const chat = () => true;
  function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  }

  it("closes the open chat exactly once: claimed before the workbench's own close hears it", () => {
    renderHook(() => useKeybindings(bindings, chat));
    const button = document.body.appendChild(document.createElement("button"));
    const event = press(button, { key: "w", ctrlKey: true });
    expect(closeActiveSessionView).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(vscode).not.toHaveBeenCalled();
    button.remove();
  });

  it("leaves the chord alone when the focused editor is not a chat", () => {
    renderHook(() => useKeybindings(bindings, () => false));
    const button = document.body.appendChild(document.createElement("button"));
    expect(press(button, { key: "w", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(closeActiveSessionView).not.toHaveBeenCalled();
    // A file tab is VS Code's to close, so the key still reaches it.
    expect(vscode).toHaveBeenCalledTimes(1);
    button.remove();
  });

  it("does not fire inside a text field, and keeps the workbench's close out of it too", () => {
    renderHook(() => useKeybindings(bindings, chat));
    const textarea = document.body.appendChild(document.createElement("textarea"));
    expect(press(textarea, { key: "w", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(closeActiveSessionView).not.toHaveBeenCalled();
    expect(vscode).not.toHaveBeenCalled();
    textarea.remove();
  });

  it("keeps a file's own editor as VS Code ships it", () => {
    renderHook(() => useKeybindings(bindings, chat));
    const editor = document.body.appendChild(document.createElement("div"));
    editor.className = "monaco-editor";
    const textarea = editor.appendChild(document.createElement("textarea"));
    press(textarea, { key: "w", ctrlKey: true });
    expect(closeActiveSessionView).not.toHaveBeenCalled();
    expect(vscode).toHaveBeenCalledTimes(1);
    editor.remove();
  });

  it("leaves the key to an open menu or dialog, and so does the workbench", () => {
    renderHook(() => useKeybindings(bindings, chat));
    for (const role of ["menu", "dialog", "listbox"]) {
      const overlay = document.body.appendChild(document.createElement("div"));
      overlay.setAttribute("role", role);
      const item = overlay.appendChild(document.createElement("button"));
      press(item, { key: "w", ctrlKey: true });
      overlay.remove();
    }
    expect(closeActiveSessionView).not.toHaveBeenCalled();
    expect(vscode).not.toHaveBeenCalled();
  });

  it("is not turned into another chord by Caps Lock", () => {
    renderHook(() => useKeybindings(bindings, chat));
    const button = document.body.appendChild(document.createElement("button"));
    press(button, { key: "W", ctrlKey: true });
    expect(closeActiveSessionView).toHaveBeenCalledTimes(1);
    const textarea = document.body.appendChild(document.createElement("textarea"));
    press(textarea, { key: "W", ctrlKey: true });
    expect(vscode).not.toHaveBeenCalled();
    button.remove();
    textarea.remove();
  });

  it("matches a Shift binding whatever Caps Lock does to the letter", () => {
    renderHook(() => useKeybindings({ ...bindings, closeSession: "Ctrl+Shift+Q" }, chat));
    const button = document.body.appendChild(document.createElement("button"));
    press(button, { key: "q", ctrlKey: true, shiftKey: true });
    expect(closeActiveSessionView).toHaveBeenCalledTimes(1);
    button.remove();
  });

  it("follows a rebinding, and still keeps the platform chord out of a text field", () => {
    renderHook(() => useKeybindings({ ...bindings, closeSession: "Alt+q" }, chat));
    const button = document.body.appendChild(document.createElement("button"));
    press(button, { key: "w", ctrlKey: true });
    expect(closeActiveSessionView).not.toHaveBeenCalled();
    press(button, { key: "q", altKey: true });
    expect(closeActiveSessionView).toHaveBeenCalledTimes(1);
    vscode.mockClear();
    const textarea = document.body.appendChild(document.createElement("textarea"));
    press(textarea, { key: "w", metaKey: true });
    expect(vscode).not.toHaveBeenCalled();
    button.remove();
    textarea.remove();
  });
});

/**
 * The sidebar chord: hide or show the session column. `vscode` stands in for VS Code's keybinding
 * service again, whose own Cmd/Ctrl+B hides the part inside the column and would leave an empty card.
 */
describe("useKeybindings sidebar chord", () => {
  const bindings = { navBack: "Ctrl+[", navForward: "Ctrl+]", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" };
  const vscode = vi.fn();
  const toggle = vi.fn();
  beforeEach(() => {
    vscode.mockClear();
    toggle.mockClear();
    window.addEventListener("keydown", vscode);
  });
  afterEach(() => window.removeEventListener("keydown", vscode));
  function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  }

  it("toggles once, before the workbench's own sidebar toggle hears it", () => {
    renderHook(() => useKeybindings(bindings, undefined, toggle));
    const button = document.body.appendChild(document.createElement("button"));
    const event = press(button, { key: "b", ctrlKey: true });
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(vscode).not.toHaveBeenCalled();
    button.remove();
  });

  it("fires from the composer, since the chord types nothing", () => {
    renderHook(() => useKeybindings(bindings, undefined, toggle));
    const textarea = document.body.appendChild(document.createElement("textarea"));
    press(textarea, { key: "b", ctrlKey: true });
    expect(toggle).toHaveBeenCalledTimes(1);
    textarea.remove();
  });

  it("leaves Ctrl+B to a terminal's shell", () => {
    renderHook(() => useKeybindings(bindings, undefined, toggle));
    const terminal = document.body.appendChild(document.createElement("div"));
    terminal.className = "xterm";
    const input = terminal.appendChild(document.createElement("textarea"));
    expect(press(input, { key: "b", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(toggle).not.toHaveBeenCalled();
    terminal.remove();
  });

  it("leaves the key to an open menu or dialog", () => {
    renderHook(() => useKeybindings(bindings, undefined, toggle));
    for (const role of ["menu", "dialog", "listbox"]) {
      const overlay = document.body.appendChild(document.createElement("div"));
      overlay.setAttribute("role", role);
      press(overlay.appendChild(document.createElement("button")), { key: "b", ctrlKey: true });
      overlay.remove();
    }
    expect(toggle).not.toHaveBeenCalled();
  });

  it("leaves the key to a Settings › Keybindings row that is listening for one", () => {
    renderHook(() => useKeybindings(bindings, undefined, toggle));
    const row = document.body.appendChild(document.createElement("button"));
    row.setAttribute("data-keybinding-capture", "");
    const heard = vi.fn();
    row.addEventListener("keydown", heard);
    press(row, { key: "b", ctrlKey: true });
    expect(toggle).not.toHaveBeenCalled();
    expect(heard).toHaveBeenCalledTimes(1);
    row.remove();
  });

  it("follows a rebinding, and claims nothing without a handler", () => {
    const { unmount } = renderHook(() => useKeybindings({ ...bindings, toggleSidebar: "Alt+s" }, undefined, toggle));
    const button = document.body.appendChild(document.createElement("button"));
    press(button, { key: "b", ctrlKey: true });
    expect(toggle).not.toHaveBeenCalled();
    press(button, { key: "s", altKey: true });
    expect(toggle).toHaveBeenCalledTimes(1);
    unmount();
    renderHook(() => useKeybindings(bindings));
    expect(press(button, { key: "b", ctrlKey: true }).defaultPrevented).toBe(false);
    button.remove();
  });

  it("leaves a rail chord rebound onto the chat-list chord to the chat list", () => {
    const rail = vi.fn();
    renderHook(() => useKeybindings({ ...bindings, toggleRailAutoHide: "Ctrl+b" }, undefined, toggle, rail));
    const button = document.body.appendChild(document.createElement("button"));
    press(button, { key: "b", ctrlKey: true });
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(rail).not.toHaveBeenCalled();
    button.remove();
  });

  it("answers the rail chord separately from the chat-list chord", () => {
    const rail = vi.fn();
    renderHook(() => useKeybindings(bindings, undefined, toggle, rail));
    const button = document.body.appendChild(document.createElement("button"));
    const event = press(button, { key: "b", ctrlKey: true, altKey: true });
    expect(rail).toHaveBeenCalledTimes(1);
    expect(toggle).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    press(button, { key: "b", ctrlKey: true });
    expect(rail).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledTimes(1);
    button.remove();
  });
});
