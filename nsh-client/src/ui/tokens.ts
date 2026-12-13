/**
 * Shared design-system recipes mirrored 1:1 from Kax's Tauri client:
 * - `packages/client/src/components/ui/typography.ts`
 * - `packages/client/src/components/composer-chrome.ts`
 * - `packages/client/src/components/settings/dialogSize.ts`
 * - `docs/design-system.md`
 *
 * Semantic tokens only — never raw Tailwind palette colors (`emerald`, `amber`, `red`).
 */

/** Small-caps label over a compact group of rows inside a menu, list, or card (11px). */
export const EYEBROW = "text-[11px] font-medium uppercase tracking-wide text-muted-foreground";

/** Heading of a section of a page or sidebar project group (12px bold uppercase). */
export const SECTION_LABEL = "text-xs font-bold uppercase tracking-wide text-muted-foreground";

/** Title of a workspace page or modal dialog (18px semibold). */
export const PAGE_TITLE = "text-lg font-semibold tracking-tight text-foreground";

/** Exact `SETTINGS_DIALOG_SIZE` from `packages/client/src/components/settings/dialogSize.ts`. */
export const SETTINGS_DIALOG_SIZE = "m-auto w-[820px] max-w-[90%] h-[560px] max-h-[80%]";

/** Unified composer card chrome shared by DraftPanel and live SessionColumn (`composer-chrome.ts`). */
export const COMPOSER_CARD =
  "rounded-xl border border-input/45 focus-within:border-input bg-card flex-col overflow-hidden";

/** Ghost pill button inside composer toolbar (`COMPOSER_PILL` in `composer-chrome.ts`). */
export const COMPOSER_PILL =
  "h-7 px-2.5 rounded-full hover:bg-accent active:bg-row-selected flex-row items-center gap-1";

/** Ghost icon button inside composer toolbar (`COMPOSER_ICON_BUTTON` in `composer-chrome.ts`). */
export const COMPOSER_ICON_BTN =
  "w-7 h-7 rounded-full hover:bg-accent active:bg-row-selected items-center justify-center";

/** Circular 28×28 SendHorizontal button at right end of composer toolbar (`COMPOSER_SEND`). */
export const COMPOSER_SEND =
  "w-7 h-7 rounded-full bg-primary hover:bg-primary/90 items-center justify-center disabled:opacity-40";

/** Borderless navigation row recipe (`#2100` wash hover/selected chrome). */
export function navRowClass(active: boolean): string {
  return active
    ? "w-full px-2 py-1 rounded-md bg-accent flex-row items-center gap-2"
    : "w-full px-2 py-1 rounded-md hover:bg-accent flex-row items-center gap-2";
}

/** Quiet icon-only button meeting the 24px minimum hit-target rule (`HIT_TARGET_24`). */
export const ICON_BTN_24 =
  "w-6 h-6 rounded-md items-center justify-center hover:bg-accent";

/** Popup surface for dropdown `<Menu>` matching Tauri `ui/dropdown-menu.tsx`. */
export const MENU_POPUP_CLASS =
  "p-1 rounded-lg bg-popover border border-border shadow-lg flex-col gap-0.5";

/** Interactive item row inside `<Menu>` matching Tauri `DropdownMenuItem`. */
export const MENU_ITEM_CLASS =
  "px-2 py-1.5 rounded-sm hover:bg-accent focus:bg-accent flex-row items-center gap-2";

/** Separator inside `<Menu>`. */
export const MENU_SEP_CLASS = "h-[1px] my-1 bg-divider";

/** Tooltip bubble matching Tauri `ui/tooltip.tsx`. */
export const TOOLTIP_CLASS =
  "px-2 py-1 rounded-md bg-popover border border-border shadow-md";

/** Summary card pinned breakpoint (`docs/design-system.md`). */
export const SUMMARY_PIN_MIN_PX = 1144;

/** Compact relative timestamp (`now`, `4m`, `2h`, `3d`) for ChatList rows. */
export function formatRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days}d`;
  return `${Math.floor(days / 30)}mo`;
}

/**
 * Exact transcript time-divider format from `docs/design-system.md`:
 * - today: `14:32`
 * - yesterday: `Yesterday 14:32`
 * - past week: `Tuesday 14:32`
 * - older: `12 Dec 14:32`
 */
export function formatTurnTimestamp(iso?: string, nowMs = Date.now()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const time = `${hh}:${mm}`;

  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfDate) / 86_400_000);

  if (dayDiff === 0) return time;
  if (dayDiff === 1) return `Yesterday ${time}`;
  if (dayDiff > 1 && dayDiff < 7) {
    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    return `${days[date.getDay()]} ${time}`;
  }
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${date.getDate()} ${months[date.getMonth()]} ${time}`;
}
