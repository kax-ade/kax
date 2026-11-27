import { Copy, Minus, Square, X } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useWindowChrome, windowActions, type ChromeButton } from "../../platform/windowChrome.js";
import { Tooltip } from "../ui/tooltip.js";

const BUTTON = "flex h-full w-[46px] items-center justify-center outline-none transition-colors";

/**
 * Minimize / maximize / close, drawn by the page where the OS no longer does (Windows, Linux).
 *
 * One side at a time, in the order the host gave (`windowChrome.ts`), so a Linux desktop that puts
 * close first gets close first. Full height of whatever strip hosts them, 46px wide, which is the
 * width Windows' own caption buttons use; close turns Windows red under the pointer (`styles.css`). Nothing at all
 * on macOS, whose real traffic lights the page only makes room for.
 *
 * Close has no tooltip, like every close button (owner, 2026-10-28); the other two keep theirs.
 */
export function WindowControls({ side, className, tone }: { side: "left" | "right"; className?: string; tone?: "lightbox" }) {
  const t = useT();
  const chrome = useWindowChrome();
  const buttons = chrome[side];
  if (!chrome.active || chrome.native || buttons.length === 0) return null;
  const actions = windowActions();
  const buttonClass = cn(BUTTON, tone === "lightbox"
    ? "text-white/90 hover:bg-white/15 focus-visible:bg-white/15"
    : "text-foreground/80 hover:bg-accent focus-visible:bg-accent");
  // A press here must not reach a drag spacer or VS Code's group focus behind it.
  const stop = (event: { stopPropagation(): void }) => event.stopPropagation();
  const label = (button: Exclude<ChromeButton, "close">): string =>
    button === "minimize" ? t("common.window.minimize") : chrome.maximized ? t("common.window.restore") : t("common.window.maximize");
  return (
    <div data-window-controls={side} className={cn("flex h-full shrink-0 items-stretch", className)}>
      {buttons.map((button) =>
        button === "close" ? (
          <button
            key={button}
            type="button"
            aria-label={t("common.window.close")}
            data-window-button="close"
            onMouseDown={stop}
            onClick={() => void actions.close()}
            className={buttonClass}
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        ) : (
          <Tooltip key={button} label={label(button)} side="bottom" anchorClassName="h-full">
            <button
              type="button"
              aria-label={label(button)}
              data-window-button={button}
              onMouseDown={stop}
              onClick={() => void (button === "minimize" ? actions.minimize() : actions.toggleMaximize())}
              className={buttonClass}
            >
              {button === "minimize" ? <Minus className="h-4 w-4" aria-hidden /> : null}
              {button === "maximize"
                ? chrome.maximized
                  ? <Copy className="h-3.5 w-3.5 -scale-x-100" aria-hidden />
                  : <Square className="h-3.5 w-3.5" aria-hidden />
                : null}
            </button>
          </Tooltip>
        ),
      )}
    </div>
  );
}
