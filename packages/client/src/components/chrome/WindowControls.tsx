import { Copy, Minus, Square, X } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useWindowChrome, windowActions, type ChromeButton } from "../../platform/windowChrome.js";
import { Tooltip } from "../ui/tooltip.js";

/**
 * Minimize / maximize / close, drawn by the page where the OS no longer does (Windows, Linux).
 *
 * One side at a time, in the order the host gave (`windowChrome.ts`), so a Linux desktop that puts
 * close first gets close first. Full height of whatever strip hosts them, 46px wide, which is the
 * width Windows' own caption buttons use; close turns Windows red under the pointer. Nothing at all
 * on macOS, whose real traffic lights the page only makes room for.
 */
export function WindowControls({ side, className }: { side: "left" | "right"; className?: string }) {
  const t = useT();
  const chrome = useWindowChrome();
  const buttons = chrome[side];
  if (!chrome.active || chrome.native || buttons.length === 0) return null;
  const actions = windowActions();
  const label = (button: ChromeButton): string => {
    if (button === "minimize") return t("common.window.minimize");
    if (button === "close") return t("common.window.close");
    return chrome.maximized ? t("common.window.restore") : t("common.window.maximize");
  };
  return (
    <div data-window-controls={side} className={cn("flex h-full shrink-0 items-stretch", className)}>
      {buttons.map((button) => (
        <Tooltip key={button} label={label(button)} side="bottom" anchorClassName="h-full">
          <button
            type="button"
            aria-label={label(button)}
            data-window-button={button}
            // A press here must not reach a drag spacer or VS Code's group focus behind it.
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => {
              if (button === "minimize") void actions.minimize();
              else if (button === "maximize") void actions.toggleMaximize();
              else void actions.close();
            }}
            className={cn(
              "flex h-full w-[46px] items-center justify-center text-foreground/80 outline-none transition-colors hover:bg-accent focus-visible:bg-accent",
              button === "close" && "hover:bg-[#e81123] hover:text-white focus-visible:bg-[#e81123] focus-visible:text-white",
            )}
          >
            {button === "minimize" ? <Minus className="h-4 w-4" aria-hidden /> : null}
            {button === "maximize"
              ? chrome.maximized
                ? <Copy className="h-3.5 w-3.5 -scale-x-100" aria-hidden />
                : <Square className="h-3.5 w-3.5" aria-hidden />
              : null}
            {button === "close" ? <X className="h-4 w-4" aria-hidden /> : null}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}
