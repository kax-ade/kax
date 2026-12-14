import type { SessionEventMsg } from "@kax/protocol";
import { useMemo } from "react";
import { useT } from "../../i18n/index.js";
import { screenInUse } from "./screen-in-use.js";
export { COMPUTER_USE_PREFIX, screenInUse } from "./screen-in-use.js";

export function ScreenControl({ events }: { events: readonly SessionEventMsg[] }) {
  const t = useT();
  const tool = useMemo(() => screenInUse(events), [events]);
  if (tool === undefined) return null;
  return (
    <div role="status" className="flex w-full max-w-full items-center gap-2 px-1 text-xs text-muted-foreground" data-testid="screen-control">
      <span aria-hidden className="size-1.5 shrink-0 animate-pulse rounded-full bg-warn motion-reduce:animate-none" />
      <span className="truncate">{t("session.screenControl.active", { tool })}</span>
    </div>
  );
}
