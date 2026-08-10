import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useSessionState } from "../../react/context.js";
import { eventToCombo, isBindableCombo } from "../../hooks/useKeybindings.js";
import { DEFAULT_KEYBINDINGS, type KeyBindings } from "../../store/store.js";
import { Button } from "../ui/button.js";

const ROWS: { key: keyof KeyBindings; label: string }[] = [
  { key: "navBack", label: "Navigate back" },
  { key: "navForward", label: "Navigate forward" },
];

const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta"]);

/** What a rejected keystroke is told. Says what would happen, not just that it was refused. */
const REJECTION = "That key types text. Add Ctrl, Alt or Meta - a bare key would be taken away from every text field.";

export function KeybindingsSettings() {
  const keybindings = useSessionState((s) => s.keybindings);
  const setKeybindings = useSessionState((s) => s.setKeybindings);
  const [listening, setListening] = useState<keyof KeyBindings | null>(null);
  const [rejected, setRejected] = useState<string>();

  function capture(e: ReactKeyboardEvent, key: keyof KeyBindings) {
    e.preventDefault();
    if (e.key === "Escape") {
      setListening(null);
      setRejected(undefined);
      return;
    }
    if (MODIFIERS.has(e.key)) return; // wait for a non-modifier key
    /**
     * A bare key is not a binding.
     *
     * These shortcuts are dispatched from a `window` listener, so binding `a` (or Space, or an
     * arrow) hands that key to the shortcut everywhere - and the composer became untypeable with
     * nothing on screen to explain it. `useKeybindings` now also refuses to fire while the user is
     * typing, which is the other half; this half is what keeps the setting from being a trap in the
     * first place, and says so instead of silently doing nothing.
     */
    if (!isBindableCombo(e.nativeEvent)) {
      setRejected(REJECTION);
      return; // keep listening: the next keystroke can be a valid one
    }
    setRejected(undefined);
    setKeybindings({ ...keybindings, [key]: eventToCombo(e.nativeEvent) });
    setListening(null);
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-2">
        {ROWS.map(({ key, label }) => (
          <div key={key} className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{label}</span>
            {/*
              The label names the row *and* reads out the combo. It used to be a flat
              `rebind ${label}`, which **overrides** the button's own children - so the one thing a
              user needs from this control, the shortcut currently bound, was invisible to assistive
              tech.
            */}
            <Button
              variant="outline"
              size="sm"
              aria-label={
                listening === key ? `press the keys for ${label}` : `rebind ${label}, currently ${keybindings[key]}`
              }
              className="min-w-[120px] font-mono"
              onClick={() => { setListening(key); setRejected(undefined); }}
              onKeyDown={(e) => { if (listening === key) capture(e, key); }}
            >
              {listening === key ? "Press keys..." : keybindings[key]}
            </Button>
          </div>
        ))}
        {rejected ? <p role="alert" className="text-xs text-destructive">{rejected}</p> : null}
      </div>
      <div>
        <Button variant="outline" size="sm" onClick={() => setKeybindings(DEFAULT_KEYBINDINGS)}>Reset to defaults</Button>
      </div>
    </div>
  );
}
