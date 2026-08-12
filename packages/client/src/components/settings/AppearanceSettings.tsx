import { useShallow } from "zustand/react/shallow";
import { useSessionState } from "../../react/context.js";
import { usePlatform } from "../../platform/context.js";
import type { LayoutMode } from "../../store/store.js";
import type { ThemeMode } from "../../theme/schema.js";
import { AVAILABLE_FONTS } from "../../theme/fonts.js";
import { Button } from "../ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";

const MODES: ThemeMode[] = ["light", "dark", "system"];

/**
 * The two layouts, and copy that promises only what §2.2 actually delivers.
 *
 * "The same tabs, in the same order, with the same one active" is the guarantee.
 * Scroll position, cursor, selection and undo are **not** promised: reopening an
 * editor carries them only as far as VS Code's own editor-state memory does across
 * a close, which is not something this feature implements or can commit to. Copy
 * that said "picks up where you left off" would be claiming that, so it does not.
 */
const LAYOUTS: { id: LayoutMode; label: string; blurb: string }[] = [
  {
    id: "buddy",
    label: "Buddy",
    blurb:
      "The chat fills the window; files you open sit beside it. Each chat remembers the files it "
      + "had open - the same tabs, in the same order, with the same one showing.",
  },
  {
    id: "workbench",
    label: "Workbench",
    blurb: "An editor: tabs and split groups arranged however you like, with nothing rearranging them.",
  },
];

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
  const layoutMode = useSessionState((s) => s.layoutMode);
  const setLayoutMode = useSessionState((s) => s.setLayoutMode);
  const layout = LAYOUTS.find((entry) => entry.id === layoutMode) ?? LAYOUTS[0]!;

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div>
        <div className="mb-1 text-xs font-medium text-muted-foreground">Layout</div>
        <div className="flex w-fit gap-1">
          {LAYOUTS.map((entry) => (
            <Button
              key={entry.id}
              size="sm"
              variant={layoutMode === entry.id ? "default" : "outline"}
              onClick={() => setLayoutMode(entry.id)}
            >
              {entry.label}
            </Button>
          ))}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{layout.blurb}</p>
      </div>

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
