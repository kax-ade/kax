import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { exportTheme } from "../theme/tauriThemes.js";
import type { ThemeMode } from "../theme/schema.js";

const MODES: ThemeMode[] = ["light", "dark", "system"];

export function ThemeControls() {
  const themes = useSessionState(useShallow((s) => s.availableThemes.map((t) => [t.id, t.name] as const)));
  const themeId = useSessionState((s) => s.themeId);
  const mode = useSessionState((s) => s.themeMode);
  const setThemeId = useSessionState((s) => s.setThemeId);
  const setThemeMode = useSessionState((s) => s.setThemeMode);
  const active = useSessionState((s) => s.availableThemes.find((t) => t.id === s.themeId));

  return (
    <div className="flex items-center gap-2">
      <select
        className="rounded-md border border-border bg-background px-2 py-1 text-xs"
        value={themeId}
        onChange={(e) => setThemeId(e.target.value)}
      >
        {themes.map(([id, name]) => (
          <option key={id} value={id}>{name}</option>
        ))}
      </select>
      <div className="flex overflow-hidden rounded-md border border-border text-xs">
        {MODES.map((m) => (
          <button
            key={m}
            className={cn("px-2 py-1 capitalize", mode === m ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
            onClick={() => setThemeMode(m)}
          >
            {m}
          </button>
        ))}
      </div>
      <button
        className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
        onClick={() => active && void exportTheme(active).catch(() => {})}
      >
        Export
      </button>
    </div>
  );
}
