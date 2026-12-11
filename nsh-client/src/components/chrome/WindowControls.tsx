import { platform, View } from "nsh";
import { Button } from "nsh/base";
import { currentWindow } from "nsh/desktop";
import { Icon } from "../../ui/icons";

/**
 * Frameless window caption controls matching `packages/client/src/components/chrome/WindowControls.tsx`:
 * - On macOS, native traffic lights live on the left (handled in `SidebarHead`), so nothing draws here.
 * - On Windows / Linux with `titleBar={{ style: "hidden", height: 40 }}`:
 *   - If the host platform draws native caption buttons in the hidden title bar (`titleBar().right > 0`),
 *     we reserve that exact width so header icons never collide with the system buttons.
 *   - Otherwise we draw Tauri's 46px-wide Minimize / Maximize-Restore / Close buttons with
 *     `desktop={{ windowControl }}` so Windows 11 Snap Layouts & native caption hit-testing work.
 */
export function WindowControls() {
  if (platform.os === "macos") return null;

  const win = currentWindow();
  const reservedRight = () => win?.titleBar()?.right ?? 0;
  const maximized = () => win?.state()?.mode === "maximized";

  return (
    <View class="h-full flex-row items-stretch">
      {reservedRight() > 0 ? (
        <View style={{ width: reservedRight(), height: 40 }} />
      ) : (
        <View testID="window-controls" class="h-full flex-row items-stretch">
          <Button
            testID="window-minimize-btn"
            accessibilityLabel="Minimize"
            class="h-full w-[46px] items-center justify-center hover:bg-accent"
            desktop={{ windowControl: "minimize" }}
            onPress={() => win?.minimize()}
          >
            <Icon name="minus" size={14} tone="foreground" />
          </Button>

          <Button
            testID="window-maximize-btn"
            accessibilityLabel={maximized() ? "Restore" : "Maximize"}
            class="h-full w-[46px] items-center justify-center hover:bg-accent"
            desktop={{ windowControl: "maximize" }}
            onPress={() => {
              if (!win) return;
              win.setMode(maximized() ? "normal" : "maximized");
            }}
          >
            <Icon name={maximized() ? "copy" : "square"} size={13} tone="foreground" />
          </Button>

          <Button
            testID="window-close-btn"
            accessibilityLabel="Close"
            class="h-full w-[46px] items-center justify-center hover:bg-destructive"
            desktop={{ windowControl: "close" }}
            onPress={() => win?.close()}
          >
            <Icon name="x" size={14} tone="foreground" />
          </Button>
        </View>
      )}
    </View>
  );
}
