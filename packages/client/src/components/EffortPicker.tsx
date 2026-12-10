import { ChevronUp, Gauge } from "lucide-react";
import type { Vendor } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "./composer-chrome.js";
import { DEFAULT_EFFORT, effortLabel, effortLevelsFor, effortOffered, modelDefaultEffort, type EffortSource } from "./effort.js";
import { EffortPanel } from "./EffortPanel.js";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";
import { selectTriggerVariants } from "./ui/select.js";
import { Tooltip } from "./ui/tooltip.js";
import { cn } from "../lib/utils.js";

/** The next message's reasoning effort, with Gear Zero's dial and a reset to the vendor's level. */
export function EffortPicker({ vendor, model, cliLevels, value, disabled, disabledWhy, testId, modelName, onChange }: {
  vendor: Vendor | undefined;
  model: EffortSource | undefined;
  cliLevels?: readonly string[] | undefined;
  value: string | undefined;
  disabled?: boolean;
  disabledWhy?: string;
  testId: string;
  modelName?: string | undefined;
  onChange: (effort: string) => void;
}) {
  const t = useT();
  const levels = effortLevelsFor(vendor, model, cliLevels);
  const choice = value ?? DEFAULT_EFFORT;
  // Keep a stale choice resettable even if the machine stops reporting effort levels.
  if (levels.length === 0 && choice === DEFAULT_EFFORT) return null;
  const atDefault = choice === DEFAULT_EFFORT;
  // A reported catalog default wins over the implicit provider default.
  const defaultLevel = modelDefaultEffort(model);
  const current = atDefault ? defaultLevel ?? DEFAULT_EFFORT : choice;
  const defaultDetail = defaultLevel === undefined ? t("spawn.effort.defaultDetail")
    : t("spawn.effort.modelDefault", { level: effortLabel(defaultLevel, t) });
  const title = disabledWhy ?? (effortOffered(choice, model) ? undefined : t("spawn.effort.notOffered"));
  return (
    <Popover>
      <Tooltip label={title}>
        <PopoverTrigger data-testid={testId} disabled={disabled}
          aria-label={t("spawn.effort.aria") + ": " + effortLabel(current, t)} className={cn(selectTriggerVariants(), COMPOSER_PILL)}>
          <Gauge className={COMPOSER_PILL_ICON} aria-hidden />
          <span className="truncate">{effortLabel(current, t)}</span>
          <ChevronUp className="h-4 w-4 shrink-0 opacity-50" aria-hidden />
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent side="top" align="end" sideOffset={8} className="w-[260px] max-w-[calc(100vw-16px)] p-1.5" aria-label={t("spawn.effort.aria")}>
        <EffortPanel defaultLevel={defaultLevel} disabled={disabled} levels={levels} current={current} atDefault={atDefault} defaultDetail={defaultDetail}
          modelName={modelName} onChange={onChange} />
      </PopoverContent>
    </Popover>
  );
}
