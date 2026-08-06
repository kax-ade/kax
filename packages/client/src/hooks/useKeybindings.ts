import { useEffect } from "react";
import type { DockController } from "../dock/controller.js";
import type { KeyBindings } from "../store/store.js";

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

/** Dispatch configured nav shortcuts to the dock controller's back/forward. */
export function useKeybindings(dock: DockController | null, bindings: KeyBindings): void {
  useEffect(() => {
    if (!dock) return;
    function onKey(e: KeyboardEvent) {
      // A Monaco action that already claimed this keystroke wins. Deliberately
      // narrow: skipping every event inside .monaco-editor would remove history
      // navigation from the one place it matters most. See the workbench
      // design doc 7.
      if (e.defaultPrevented) return;
      const combo = eventToCombo(e);
      if (combo === bindings.navBack) { e.preventDefault(); dock!.back(); }
      else if (combo === bindings.navForward) { e.preventDefault(); dock!.forward(); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dock, bindings.navBack, bindings.navForward]);
}
