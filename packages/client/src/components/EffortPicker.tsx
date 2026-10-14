import { Gauge } from "lucide-react";
import type { Vendor } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "./composer-chrome.js";
import { DEFAULT_EFFORT, effortDetail, effortLabel, effortLevelsFor, effortOffered, type EffortSource } from "./effort.js";
import { Select, SelectContent, SelectItem, SelectTrigger } from "./ui/select.js";

/**
 * **The reasoning effort a message is sent at**, beside the model it applies to.
 *
 * A "next message" control like the model pill: what is picked travels on the next `session.input`
 * and the daemon applies it before that turn. `Default` hands the level back to the vendor. The
 * levels are the ones the machine says this model takes, or the vendor's usual set when it has not
 * said; a model that takes none hides the pill rather than offering a choice that does nothing.
 */
export function EffortPicker({
  vendor,
  model,
  cliLevels,
  value,
  disabled,
  disabledWhy,
  testId,
  onChange,
}: {
  vendor: Vendor | undefined;
  /** The chosen model's row, for which levels it takes. */
  model: EffortSource | undefined;
  /** The levels the CLI reported for its default model, for a model it did not list. */
  cliLevels?: readonly string[] | undefined;
  /** The level chosen, or `undefined` for none (the vendor's own). */
  value: string | undefined;
  disabled?: boolean;
  disabledWhy?: string;
  testId: string;
  onChange: (effort: string) => void;
}) {
  const t = useT();
  const levels = effortLevelsFor(vendor, model, cliLevels);
  const current = value ?? DEFAULT_EFFORT;
  // Hidden only when there is nothing to offer *and* nothing to take back: a level picked earlier
  // (for another model, or before the machine stopped reporting levels) keeps the pill, so its
  // Default is still there to clear it.
  if (levels.length === 0 && current === DEFAULT_EFFORT) return null;
  // A level this model does not list (picked for another model) is still shown, so the pill never
  // claims a level other than the one the next message will carry.
  const options = [DEFAULT_EFFORT, ...levels, ...(current === DEFAULT_EFFORT || levels.includes(current) ? [] : [current])];
  /*
    What Default is, said as precisely as the machine allows. Claude clears its flag, so the agent's
    own configuration applies. A codex thread cannot clear a level once set, so Default there is the
    model's own default level where the machine reports one.
  */
  const codexDefault = vendor === "codex" ? model?.defaultEffort : undefined;
  const defaultDetail = codexDefault === undefined
    ? t("spawn.effort.defaultDetail")
    : t("spawn.effort.modelDefault", { level: effortLabel(codexDefault, t) });
  return (
    <Select dropUp value={current} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger
        data-testid={testId}
        aria-label={`${t("spawn.effort.aria")}: ${effortLabel(current, t)}`}
        {...(disabledWhy === undefined
          ? effortOffered(current, model) ? {} : { title: t("spawn.effort.notOffered") }
          : { title: disabledWhy })}
        className={COMPOSER_PILL}
      >
        <Gauge className={COMPOSER_PILL_ICON} aria-hidden />
        {/* The chosen level by name, Default included; the gauge icon says what the pill is about. */}
        <span className="truncate">{effortLabel(current, t)}</span>
      </SelectTrigger>
      <SelectContent>
        {options.map((level) => (
          <SelectItem
            key={level}
            value={level}
            className="py-1.5 text-xs"
            // A sentence under every level, so the choice says what it does rather than only how much.
            // `aside={null}` takes the two-line layout, which also makes the sentence the option's
            // accessible description; it wraps rather than being cut.
            aside={null}
            description={
              <span className="whitespace-normal text-2xs text-muted-foreground group-data-[highlighted]:text-accent-foreground/80">
                {level === DEFAULT_EFFORT ? defaultDetail : effortDetail(level, t)}
              </span>
            }
          >
            {effortLabel(level, t)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
