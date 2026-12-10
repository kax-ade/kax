import type { KeyboardEvent, PointerEvent, SyntheticEvent } from "react";
import type { Vendor } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { ModelIdLine } from "./ModelIdLine.js";
import type { EndpointModels } from "./useEndpointModels.js";
import type { ModelOption } from "./useAvailableModels.js";
import { Tooltip } from "./ui/tooltip.js";

/**
 * **The right side of a model row: its alias, and the 1M switch when the model has one.**
 *
 * The switch is on the row because the choice it makes is "this model, at 1M": clicking the row picks
 * the model, clicking **1M** picks it with 1M context, in one step. Whether a row has a switch is
 * decided by what the CLI listed (`ModelOption.longContextId`) — a model listed only at 1M shows a
 * fixed **1M** mark instead, and one with no 1M form shows nothing.
 *
 * # Keyboard and screen readers
 *
 * A listbox option cannot hold a control of its own that the keyboard can reach, so the **1M** chip is
 * for the pointer only (`tabIndex={-1}`, hidden from assistive technology) and the row itself takes
 * the keys: **Right arrow** picks the highlighted model at 1M and **Left arrow** without it — see
 * {@link longContextKeys}. The row's description says so, for a screen reader.
 *
 * The chip keeps its pointer events to itself: the row would otherwise take the press as picking the
 * plain model as well.
 */
export function ModelRowAside({
  vendor,
  option,
  endpoint,
  on,
  onLongContext,
}: {
  vendor: Vendor;
  option: ModelOption;
  endpoint: EndpointModels;
  /** This row is the chosen one, at 1M. */
  on: boolean;
  /** Pick this model with (`true`) or without (`false`) 1M context. */
  onLongContext: (on: boolean) => void;
}) {
  const t = useT();
  // What the row would send as it stands: its 1M id when it is on (or the model has no other form).
  const sending = on || option.longContextOnly === true
    ? { ...option, id: option.longContextId ?? option.id, ...(option.resolvedModel === undefined || option.resolvedModel.endsWith("[1m]") ? {} : { resolvedModel: `${option.resolvedModel}[1m]` }) }
    : option;
  const id = <ModelIdLine vendor={vendor} option={sending} endpoint={endpoint} />;
  if (option.longContextId === undefined) return id;
  const keep = (event: SyntheticEvent | PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const chip = "shrink-0 rounded-sm border px-1 text-2xs leading-4";
  return (
    <span className="inline-flex items-center gap-2">
      {id}
      {option.longContextOnly === true ? (
        <Tooltip label={t("session.transcript.longContextOnly")} anchorClassName="shrink-0">
          <span className={cn(chip, "border-primary-ink/50 text-primary-ink")} data-testid="model-1m-fixed">
            1M
          </span>
        </Tooltip>
      ) : (
        <>
          <Tooltip label={t("session.transcript.longContextFor", { model: option.label })} anchorClassName="shrink-0">
            <button
              type="button"
              tabIndex={-1}
              aria-hidden="true"
              aria-pressed={on}
              data-testid="model-1m-switch"
              className={cn(
                chip,
                on ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:text-foreground",
              )}
              onPointerDown={keep}
              onPointerUp={keep}
              onMouseDown={keep}
              onMouseUp={keep}
              onClick={(event) => {
                keep(event);
                onLongContext(!on);
              }}
            >
              1M
            </button>
          </Tooltip>
          <span className="sr-only">{` · ${t(on ? "session.transcript.longContextOnHint" : "session.transcript.longContextOffHint")}`}</span>
        </>
      )}
    </span>
  );
}

/**
 * The row's own keys for its 1M switch: Right arrow picks the model at 1M, Left arrow without it.
 * Returns the handler to put on the `SelectItem`, or `undefined` for a row with no switch.
 */
export function longContextKeys(option: ModelOption, pick: (on: boolean) => void): ((event: KeyboardEvent) => void) | undefined {
  if (option.longContextId === undefined || option.longContextOnly === true) return undefined;
  return (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    event.stopPropagation();
    pick(event.key === "ArrowRight");
  };
}
