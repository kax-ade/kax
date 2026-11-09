import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useSessionState } from "../../react/context.js";
import { eventToCombo, isBindableCombo } from "../../hooks/useKeybindings.js";
import { DEFAULT_KEYBINDINGS, type KeyBindings } from "../../store/store.js";
import { Button } from "../ui/button.js";
import { useT, type MessageKey } from "../../i18n/index.js";

/** Keys, not labels: this is module scope, so a resolved string would freeze at import. */
const ROWS = [
  { key: "navBack", labelKey: "settings.keybindings.navBack" },
  { key: "navForward", labelKey: "settings.keybindings.navForward" },
  { key: "openSearch", labelKey: "settings.keybindings.openSearch" },
  { key: "closeSession", labelKey: "settings.keybindings.closeSession" },
  { key: "toggleSidebar", labelKey: "settings.keybindings.toggleSidebar" },
  { key: "toggleRailAutoHide", labelKey: "settings.keybindings.toggleRailAutoHide" },
  { key: "enhancePrompt", labelKey: "settings.keybindings.enhancePrompt" },
] as const satisfies readonly { key: keyof KeyBindings; labelKey: MessageKey }[];

const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta"]);

/** What a rejected keystroke is told. Says what would happen, not just that it was refused.
 * The text now lives in the catalog under `settings.keybindings.rejection`. */
const REJECTION_KEY = "settings.keybindings.rejection" satisfies MessageKey;

export function KeybindingsSettings() {
  const t = useT();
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
      setRejected(t(REJECTION_KEY));
      return; // keep listening: the next keystroke can be a valid one
    }
    setRejected(undefined);
    setKeybindings({ ...keybindings, [key]: eventToCombo(e.nativeEvent) });
    setListening(null);
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-col gap-2">
        {ROWS.map(({ key, labelKey }) => {
          const label = t(labelKey);
          return (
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
                listening === key
                  ? t("settings.keybindings.listeningAria", { label })
                  : t("settings.keybindings.rebindAria", { label, combo: keybindings[key] })
              }
              className="min-w-[120px] font-mono"
              // Read by `useKeybindings`, whose captured chords would otherwise get here first.
              data-keybinding-capture={listening === key ? "" : undefined}
              onClick={() => { setListening(key); setRejected(undefined); }}
              onKeyDown={(e) => { if (listening === key) capture(e, key); }}
            >
              {listening === key ? t("settings.keybindings.pressKeys") : keybindings[key]}
            </Button>
          </div>
          );
        })}
        {rejected ? <p role="alert" className="text-xs text-destructive">{rejected}</p> : null}
      </div>
      <div>
        <Button variant="outline" size="sm" onClick={() => setKeybindings(DEFAULT_KEYBINDINGS)}>{t("settings.keybindings.resetDefaults")}</Button>
      </div>
    </div>
  );
}
