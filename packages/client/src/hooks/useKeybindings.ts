import { useEffect } from "react";
import type { KeyBindings } from "../store/store.js";
import { navigateBack, navigateForward } from "../workbench/history.js";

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

/**
 * Dispatch the configured nav shortcuts to `IHistoryService`.
 *
 * The dock controller used to own this history; the editor part does now, so the
 * hook no longer takes a controller. That also means it works before anything has
 * been opened - `goBack()` on an empty history is a no-op rather than a null
 * dereference - and it covers editors VS Code opened itself, which the dock's
 * own cursor never saw.
 */
export function useKeybindings(bindings: KeyBindings): void {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // A Monaco action that already claimed this keystroke wins. Deliberately
      // narrow: skipping every event inside .monaco-editor would remove history
      // navigation from the one place it matters most.
      if (e.defaultPrevented) return;
      const combo = eventToCombo(e);
      if (combo === bindings.navBack) {
        e.preventDefault();
        void navigateBack();
      } else if (combo === bindings.navForward) {
        e.preventDefault();
        void navigateForward();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bindings.navBack, bindings.navForward]);
}
