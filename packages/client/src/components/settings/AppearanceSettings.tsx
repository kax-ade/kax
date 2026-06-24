import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../../react/context.js";
import { cn } from "../../lib/utils.js";
import { exportTheme } from "../../theme/tauriThemes.js";
import type { ThemeMode } from "../../theme/schema.js";
import { AVAILABLE_FONTS } from "../../theme/fonts.js";

const MODES: ThemeMode[] = ["light", "dark", "system"];

export function AppearanceSettings() {
  const themes = useSessionState(useShallow((s) => s.availableThemes.map((t) => [t.id, t.name] as const)));
  const themeId = useSessionState((s) => s.themeId);
  const mode = useSessionState((s) => s.themeMode);
  const setThemeId = useSessionState((s) => s.setThemeId);
  const setThemeMode = useSessionState((s) => s.setThemeMode);
  const fonts = useSessionState((s) => s.fonts);
  const setFonts = useSessionState((s) => s.setFonts);
  const active = useSessionState((s) => s.availableThemes.find((t) => t.id === s.themeId));

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Theme</div>
        <select
          aria-label="theme"
          className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs"
          value={themeId}
          onChange={(e) => setThemeId(e.target.value)}
        >
          {themes.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Mode</div>
        <div className="flex w-fit overflow-hidden rounded-md border border-border text-xs">
          {MODES.map((m) => (
            <button
              key={m}
              className={cn("px-3 py-1 capitalize", mode === m ? "bg-primary text-primary-foreground" : "hover:bg-accent")}
              onClick={() => setThemeMode(m)}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Fonts</div>
        <div className="flex flex-col gap-2">
          {(["display", "body", "mono"] as const).map((role) => (
            <label key={role} className="flex items-center justify-between gap-2 text-xs">
              <span className="capitalize text-muted-foreground">{role}</span>
              <select
                aria-label={`${role} font`}
                className="rounded-md border border-border bg-background px-2 py-1 text-xs"
                value={fonts[role]}
                onChange={(e) => setFonts({ ...fonts, [role]: e.target.value })}
              >
                {AVAILABLE_FONTS[role].map((f) => <option key={f} value={f}>{f}</option>)}
              </select>
            </label>
          ))}
        </div>
      </div>

      <div>
        <button
          className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
          onClick={() => active && void exportTheme(active).catch(() => {})}
        >
          Export theme
        </button>
      </div>
    </div>
  );
}
