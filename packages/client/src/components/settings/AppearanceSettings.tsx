import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../../react/context.js";
import { usePlatform } from "../../platform/context.js";
import type { ThemeMode } from "../../theme/schema.js";
import { AVAILABLE_FONTS } from "../../theme/fonts.js";
import { Button } from "../ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";

const MODES: ThemeMode[] = ["light", "dark", "system"];

/**
 * No Layout section: buddy is the only arrangement the app offers.
 *
 * There used to be a pair of buttons here choosing between buddy and workbench
 * mode. Workbench mode is not deleted - it is still in `store.ts` as a
 * `LayoutMode`, still enforced-by-absence in `AppShell`, and still driven by the
 * scenarios - but it is no longer something a user can select, and this was the
 * only place they could. `store.ts` declines to load a saved one for the same
 * reason; see `DEFAULT_LAYOUT_MODE`.
 */
export function AppearanceSettings() {
  const platform = usePlatform();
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
        <Select value={themeId} onValueChange={setThemeId}>
          <SelectTrigger aria-label="theme" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            {themes.map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Mode</div>
        <div className="flex w-fit gap-1">
          {MODES.map((m) => (
            <Button
              key={m}
              size="sm"
              variant={mode === m ? "default" : "outline"}
              className="capitalize"
              onClick={() => setThemeMode(m)}
            >
              {m}
            </Button>
          ))}
        </div>
      </div>

      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Fonts</div>
        <div className="flex flex-col gap-2">
          {(["display", "body", "mono"] as const).map((role) => (
            <div key={role} className="flex items-center justify-between gap-2">
              <span className="text-xs capitalize text-muted-foreground">{role}</span>
              <Select value={fonts[role]} onValueChange={(v) => setFonts({ ...fonts, [role]: v })}>
                <SelectTrigger aria-label={`${role} font`} className="w-48"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {AVAILABLE_FONTS[role].map((f) => <SelectItem key={f} value={f}>{f}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
      </div>

      <div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => active && void platform.exportTheme(active.id, JSON.stringify(active, null, 2)).catch(() => {})}
        >
          Export theme
        </Button>
      </div>
    </div>
  );
}
