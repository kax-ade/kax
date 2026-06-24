import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useSessionState } from "../../react/context.js";
import { eventToCombo } from "../../hooks/useKeybindings.js";
import { DEFAULT_KEYBINDINGS, type KeyBindings } from "../../store/store.js";

const ROWS: { key: keyof KeyBindings; label: string }[] = [
  { key: "navBack", label: "Navigate back" },
  { key: "navForward", label: "Navigate forward" },
];

const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta"]);

export function KeybindingsSettings() {
  const keybindings = useSessionState((s) => s.keybindings);
  const setKeybindings = useSessionState((s) => s.setKeybindings);
  const [listening, setListening] = useState<keyof KeyBindings | null>(null);

  function capture(e: ReactKeyboardEvent, key: keyof KeyBindings) {
    e.preventDefault();
    if (e.key === "Escape") {
      setListening(null);
      return;
    }
    if (MODIFIERS.has(e.key)) return; // wait for a non-modifier key
    setKeybindings({ ...keybindings, [key]: eventToCombo(e.nativeEvent) });
    setListening(null);
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-2">
        {ROWS.map(({ key, label }) => (
          <div key={key} className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{label}</span>
            <button
              aria-label={`rebind ${label}`}
              className="min-w-[120px] rounded-md border border-border px-2 py-1 font-mono text-xs hover:bg-accent"
              onClick={() => setListening(key)}
              onKeyDown={(e) => { if (listening === key) capture(e, key); }}
            >
              {listening === key ? "Press keys…" : keybindings[key]}
            </button>
          </div>
        ))}
      </div>
      <div>
        <button
          className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
          onClick={() => setKeybindings(DEFAULT_KEYBINDINGS)}
        >
          Reset to defaults
        </button>
      </div>
    </div>
  );
}
