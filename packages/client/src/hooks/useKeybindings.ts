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
 * Keep the close chord (#975) inside the text field it was pressed in.
 *
 * VS Code's own keybinding service maps Ctrl/Cmd+W to "close the active editor", and it listens on
 * the workbench, an *ancestor* of every session pane - so without this the chord closed the chat
 * from inside the composer, before `useKeybindings`' own typing guard was ever asked. Installed as a
 * bubbling listener on the pane's own nodes (`panes.tsx`): the field itself, the composer or a
 * terminal's Ctrl+W delete-word, has already had the key by then, and only the workbench above
 * stops hearing it. A file's Monaco editor is not inside a session pane, so closing a file tab with
 * the chord is left exactly as VS Code ships it.
 */
export function keepCloseChordInTextField(e: KeyboardEvent): void {
  if (closeChord === undefined || !isTypingTarget(e.target)) return;
  if (eventToCombo(e) === closeChord) e.stopPropagation();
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
export function useKeybindings(bindings: KeyBindings): void {
  useEffect(() => {
    closeChord = bindings.closeSession;
  }, [bindings.closeSession]);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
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
      } else if (combo === bindings.closeSession) {
        /*
         * Close the chat on screen (#975) - the view only, the session keeps running.
         *
         * Stricter than the chords above, deliberately: it does not fire while the reader is typing,
         * even though Ctrl/Cmd+W types nothing. Closing the pane that holds the field you are writing
         * in is the one shortcut here that takes the field away, so the keystroke has to come from
         * somewhere that is not a text field. A menu or a dialog keeps it for the same reason.
         */
        if (isTypingTarget(e.target) || isOverlayTarget(e.target)) return;
        // Claimed before the lazy import resolves: the browser acts on the default synchronously.
        e.preventDefault();
        void closeActiveSessionView();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bindings.navBack, bindings.navForward, bindings.openSearch, bindings.closeSession]);
}
