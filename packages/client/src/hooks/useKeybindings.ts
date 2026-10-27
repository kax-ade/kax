import { useEffect } from "react";
import type { KeyBindings } from "../store/store.js";
import { navigateBack, navigateForward } from "../workbench/history.js";
import { requestSearch } from "../search/intent.js";
import { openWorkspacePage } from "../components/workspacePages/route.js";
import { closeActiveSessionView } from "../components/closeSession.js";

/** Serialize a keyboard event to a combo string, e.g. "Ctrl+Shift+K". */
export function eventToCombo(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  parts.push(e.key);
  return parts.join("+");
}

/** Keys that are a shortcut on their own, because they type nothing. F1..F24 plus the media-less rest. */
const STANDALONE_KEY = /^F([1-9]|1[0-9]|2[0-4])$/;

/**
 * Is this combo safe to bind to a global shortcut?
 *
 * A binding here is *global* and it wins over the page, so a bare printable key - `a`, Space, an
 * arrow - takes that key away from every text field in the app. The keybindings editor accepted
 * exactly that: it rejected only a lone modifier, so pressing `a` while listening bound `a`, and the
 * composer then swallowed every `a` with no message and no way to guess why.
 *
 * Shift is deliberately **not** enough on its own: `Shift+A` is how you type a capital A.
 */
export function isBindableCombo(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "metaKey">): boolean {
  // A lone modifier is not a combo. The settings pane discards those before it gets here, but the
  // predicate has to be right on its own terms: `Control` alone arrives with `ctrlKey` already true.
  if (BARE_MODIFIER.has(e.key)) return false;
  if (e.ctrlKey || e.altKey || e.metaKey) return true;
  return STANDALONE_KEY.test(e.key);
}

const BARE_MODIFIER = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph", "CapsLock", "OS"]);

/** Input types that hold text. The rest of `<input>` is a button, a slider or a picker. */
const TEXT_INPUT_TYPE = new Set([
  "", "text", "search", "url", "tel", "email", "password", "number", "date", "datetime-local", "month", "time", "week",
]);

/**
 * Is the keystroke going into something the user is typing in?
 *
 * `keydown` is listened for on `window`, so an editor shortcut and a text field see the same event.
 * Without this, a binding whose key is also a character makes every input in the app unusable; with
 * it, the shortcut simply does not fire while the user is typing, which is what every editor does.
 *
 * `isContentEditable` covers the markdown/rich surfaces, and the `role` check covers the widgets
 * that are text fields without being `<input>` elements.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA") return true;
  // Not every `<input>` takes text: a checkbox, a radio, a slider, a colour swatch and a file button
  // are all `<input>`, and a shortcut suppressed over those is a shortcut lost for no reason. A
  // read-only field takes none either.
  if (tag === "INPUT") {
    const input = target as HTMLInputElement;
    return !input.readOnly && TEXT_INPUT_TYPE.has(input.type.toLowerCase());
  }
  const role = target.getAttribute("role");
  return role === "textbox" || role === "searchbox" || role === "spinbutton";
}

/** The close chord as last configured, for {@link keepCloseChordInTextField}. */
let closeChord: string | undefined;

/**
 * Does this keystroke press `chord`? Letter case is ignored - Shift is its own part of the combo - so
 * Caps Lock turns neither `Ctrl+w` nor `Ctrl+Shift+Q` into something else, nor the shield below off.
 */
export function matchesChord(e: KeyboardEvent, chord: string | undefined): boolean {
  if (chord === undefined) return false;
  const combo = eventToCombo(e);
  if (combo === chord) return true;
  return e.key.length === 1 && combo.toLowerCase() === chord.toLowerCase();
}

/**
 * VS Code's own close-editor chord, Ctrl+W or Cmd+W, which its keybinding service answers whatever
 * CADRE's binding has been set to - so the shield has to know it as well as the configured one.
 */
function isPlatformCloseChord(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "w";
}

/**
 * Keep the close chord (#975) inside the text field, menu or dialog it was pressed in.
 *
 * VS Code's keybinding service maps Ctrl/Cmd+W to "close the active editor" and hears keys on the
 * way up to the window - so without this the chord closed the chat from inside the composer, or from
 * behind an open dialog, whatever CADRE's own handler decided. Installed as a *bubbling* listener on
 * the session pane, its hoisted header and the document (`panes.tsx`, {@link useKeybindings}): the
 * field itself - the composer, a terminal's Ctrl+W delete-word - has had the key by then, and only
 * what is above stops hearing it. A file's Monaco editor is left alone, so closing a file tab with
 * the chord stays exactly as VS Code ships it.
 */
export function keepCloseChordInTextField(e: KeyboardEvent): void {
  if (!matchesChord(e, closeChord) && !isPlatformCloseChord(e)) return;
  const inFileEditor = e.target instanceof Element && e.target.closest(".monaco-editor") !== null;
  if ((isTypingTarget(e.target) && !inFileEditor) || isOverlayTarget(e.target)) e.stopPropagation();
}

/**
 * Is the keystroke aimed at a surface that owns its own keys - a menu, a listbox or a dialog?
 *
 * Closing the chat underneath an open menu or dialog would pull the ground out from under the thing
 * the reader is looking at, so the close chord (#975) yields to them the way it yields to typing.
 */
function isOverlayTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest("[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']") !== null;
}

/**
 * Dispatch the configured nav shortcuts to `IHistoryService`.
 *
 * The dock controller used to own this history; the editor part does now, so the hook no longer
 * takes a controller. That also means it works before anything has been opened - `goBack()` on an
 * empty history is a no-op rather than a null dereference - and it covers editors VS Code opened
 * itself, which the dock's own cursor never saw.
 */
/** One column chord, claimed in the capture phase. See the sidebar chord's comment in {@link useKeybindings}. */
function useColumnChord(chord: string, handler: (() => void) | undefined): void {
  useEffect(() => {
    if (!handler) return;
    function onChord(e: KeyboardEvent) {
      if (!matchesChord(e, chord)) return;
      if (e.target instanceof Element && e.target.closest(".xterm, .quick-setup-shell, [data-keybinding-capture]")) return;
      if (isOverlayTarget(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      handler?.();
    }
    window.addEventListener("keydown", onChord, true);
    return () => window.removeEventListener("keydown", onChord, true);
  }, [chord, handler]);
}

export function useKeybindings(
  bindings: KeyBindings,
  /**
   * Whether the focused editor is a chat, read synchronously when the close chord is pressed. Absent
   * means no chat can be closed from here (a jsdom test of the other chords).
   */
  chatEditorActive?: () => boolean,
  /** Hide or show the session column. Absent means the chord is left to whatever else hears it. */
  onToggleSidebar?: () => void,
  /** Auto-hide or pin the workspace rail. Absent, like the one above, leaves the chord alone. */
  onToggleRailAutoHide?: () => void,
): void {
  useEffect(() => {
    closeChord = bindings.closeSession;
    document.addEventListener("keydown", keepCloseChordInTextField);
    return () => document.removeEventListener("keydown", keepCloseChordInTextField);
  }, [bindings.closeSession]);
  /*
    The close chord (#975), in the **capture** phase and ahead of everything else on the page.

    VS Code's keybinding service answers Ctrl/Cmd+W on the window as well, and it does not look at
    `defaultPrevented`. Two bubbling handlers would therefore both run whenever the chord is the
    default one: VS Code would close the chat, and ours - reading the active editor a tick later,
    after a lazy import - would find the *next* tab active and close that too. Claiming the key on
    the way down and stopping it there means exactly one close. Only when a chat is the focused editor,
    decided synchronously: a file tab is VS Code's to close, and the key passes through untouched.

    It does not fire in a text field, a menu or a dialog, even though the chord types nothing: closing
    the pane you are writing in takes the field away, and a menu or dialog owns its own keys.
  */
  useEffect(() => {
    function onCloseChord(e: KeyboardEvent) {
      if (!matchesChord(e, bindings.closeSession)) return;
      if (isTypingTarget(e.target) || isOverlayTarget(e.target)) return;
      if (chatEditorActive?.() !== true) return;
      e.preventDefault();
      e.stopPropagation();
      void closeActiveSessionView();
    }
    window.addEventListener("keydown", onCloseChord, true);
    return () => window.removeEventListener("keydown", onCloseChord, true);
  }, [bindings.closeSession, chatEditorActive]);
  /*
    The sidebar chord, captured for the close chord's reason: VS Code's keybinding service answers
    Cmd/Ctrl+B with its own "toggle sidebar", which hides the part *inside* the session column and
    leaves an empty card behind. Claimed on the way down, so only the column moves.

    It fires from the composer, as Codex's does - the chord types nothing - but not from a terminal,
    where Ctrl+B belongs to the shell (back a character, tmux's prefix), nor from a menu or dialog,
    which owns its own keys, nor from a Settings › Keybindings row that is listening for a new chord -
    which would otherwise watch the column vanish and never record the key.
  */
  useColumnChord(bindings.toggleSidebar, onToggleSidebar);
  // The rail's chord, on the same terms: it moves a column, so it is claimed the same way.
  // Never both at once: a rail chord rebound onto the chat-list chord is the chat list's.
  useColumnChord(bindings.toggleRailAutoHide, bindings.toggleRailAutoHide === bindings.toggleSidebar ? undefined : onToggleRailAutoHide);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.target instanceof Element && e.target.closest(".quick-setup-shell")) return;
      // A Monaco action that already claimed this keystroke wins. Deliberately
      // narrow: skipping every event inside .monaco-editor would remove history
      // navigation from the one place it matters most.
      if (e.defaultPrevented) return;
      /**
       * Typing beats a shortcut - but only a keystroke that *is* typing.
       *
       * The guard exists for the binding a broken settings pane could leave on disk: a bare printable
       * key, which would then be swallowed app-wide and make the composer unusable with nothing on
       * screen to explain it. It must not be wider than that. The defaults are `Alt+ArrowLeft` and
       * `Alt+ArrowRight`, which type nothing, and suppressing those whenever the composer has focus
       * would take history navigation away from the pane where it is used most - trading one silent
       * loss of function for another.
       */
      if (!isBindableCombo(e) && isTypingTarget(e.target)) return;
      const combo = eventToCombo(e);
      if (combo === bindings.navBack) {
        e.preventDefault();
        void navigateBack();
      } else if (combo === bindings.navForward) {
        e.preventDefault();
        void navigateForward();
      } else if (combo === bindings.openSearch) {
        e.preventDefault();
        /*
         * Both halves, and both are needed. `openWorkspacePage` puts the search page on screen -
         * it is a page in the editor area now, not a panel that is always mounted in the sidebar -
         * and the intent is what focuses the box once it is there. Neither implies the other: the
         * page can already be open, in which case only the focus is new.
         *
         * Two module mailboxes rather than a workbench import, for the reason both of them exist:
         * this hook is called above the JSX that would hold a provider, and a lazy pane import
         * would pull `monaco-vscode-views-service-override` into every jsdom test.
         *
         * `run: false` deliberately. The user asked for the search box, not for a fan-out across
         * every machine using whatever query happened to be left in it.
         */
        openWorkspacePage("search");
        requestSearch({ query: "", run: false });
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bindings.navBack, bindings.navForward, bindings.openSearch]);
}
