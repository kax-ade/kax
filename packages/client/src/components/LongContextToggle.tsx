import { useId } from "react";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { DEFAULT_MODEL_ID, hasNativeLongContext } from "./modelIdentity.js";
import type { ModelOption } from "./useAvailableModels.js";

/**
 * The 1M-context switch, on the footer row of both composers.
 *
 * # Why a switch here rather than a row in machine settings
 *
 * `[1m]` is a **modifier, not a model** (#408): a live `claude 2.1.218` advertises `sonnet` and
 * `sonnet[1m]` as two spellings of one model under two context windows. Rendering them as two rows in
 * a picker offers one decision twice and lets the two halves disagree; the settings page therefore
 * folds them into one row with a badge, and the choice moved here, to the place where a chat is
 * actually started.
 *
 * # What it is allowed to do
 *
 * **Choose between two ids the machine advertised, and nothing else.** It never assembles a string:
 * `ModelOption.longContextId` was computed by `longContextIdFor` when the option was built, and this
 * control only says which of the two to use. That is what makes "on by default" safe - an option with
 * no 1M variant has no id to switch to, so the default cannot produce `haiku[1m]`, an id nobody has
 * ever served.
 *
 * # Three unavailable states, each of which says why
 *
 * A disabled control that is merely grey teaches nobody anything, and two of these are permanent
 * facts about the chosen model rather than transient ones:
 *
 * - **`default`** - CADRE's sentinel, dropped from `SpawnArgs` entirely, so there is no model here
 *   whose context window this could be about.
 * - **no 1M sibling** - the vendor named this model and did not name a 1M form of it. Haiku 4.5 is
 *   the everyday case.
 * - **already 1M** - the id itself carries the modifier and no plain sibling was advertised
 *   (`claude-opus-5[1m]`). On, and there is no off to offer.
 *
 * The reason rides on `title` for the pointer and in an `sr-only` span for a reader, exactly as
 * `ComposerModelPicker`'s refusal does - a disabled control is not focusable, so a description
 * attached to it alone would never be announced.
 *
 * A review noted the gap that leaves: a **sighted keyboard** user reaches neither the tooltip nor
 * the `sr-only` text. True, and it is the composer's existing bargain rather than a new one - the
 * model picker beside this control states its own refusals the same way, and the alternative
 * (`aria-disabled` on a still-focusable button) puts a focusable, inert control in a row of genuinely
 * disabled ones. Diverging here would make the two halves of one decision behave differently; if that
 * bargain is wrong it is wrong for the whole composer, and it should be changed for the whole
 * composer.
 */
export function LongContextToggle({
  option,
  on,
  disabled = false,
  disabledWhy,
  onChange,
}: {
  /** The **resolved** model this chat will run, or `undefined` when none is chosen yet. */
  option: ModelOption | undefined;
  /** What the caller wants when the model allows it: the stored preference, or the running model. */
  on: boolean;
  /** The surface's own refusal - a send in flight, a turn in flight, a session that cannot be typed in. */
  disabled?: boolean;
  /** Why that refusal, when there is one. Rendered instead of this control's own sentence. */
  disabledWhy?: string | undefined;
  onChange: (on: boolean) => void;
}) {
  const t = useT();
  // `useId` rather than anything derived from the model: a split editor mounts two panes for one
  // session, and two elements sharing an id makes `htmlFor` resolve to whichever came first.
  const id = useId();
  const whyId = useId();

  if (option !== undefined && hasNativeLongContext("claude", option.id)) return null;

  const locked = option?.longContextOnly === true;
  const available = option?.longContextId !== undefined && !locked;
  /**
   * This control's **own** reason, which is a fact about the chosen model.
   *
   * Kept apart from `disabledWhy` because that one is the surface's, is already on screen beside this
   * control (the picker states it), and saying it twice is what a reader traversing the composer
   * would hear. The pointer still gets it through `title`, where a duplicate costs nothing.
   */
  const ownWhy = option === undefined
    ? undefined
    : option.id === DEFAULT_MODEL_ID
      ? t("session.transcript.longContextDefaultWhy")
      : locked
        ? t("session.transcript.longContextLockedWhy", { model: option.label })
        : available
          ? undefined
          : t("session.transcript.longContextUnsupportedWhy", { model: option.label });
  const title = disabledWhy ?? ownWhy;

  return (
    <span
      className="flex h-7 items-center gap-1.5 rounded-full px-2.5"
      {...(title === undefined ? {} : { title })}
    >
      <Toggle
        id={id}
        // Locked is *on*, because the id being run is the 1M one; unavailable is off, because "on by
        // default" must never render as on for a model that cannot take it.
        checked={locked || (available && on)}
        disabled={disabled || !available}
        {...(ownWhy === undefined ? {} : { "aria-describedby": whyId })}
        onChange={onChange}
      />
      <label
        htmlFor={id}
        className={cn("select-none text-xs text-muted-foreground", (disabled || !available) && "opacity-60")}
      >
        {t("session.transcript.longContextLabel")}
      </label>
      {ownWhy === undefined ? null : (
        <span id={whyId} className="sr-only">
          {ownWhy}
        </span>
      )}
    </span>
  );
}

/**
 * The switch itself, as a plain `role="switch"` button rather than the `ui/switch` primitive.
 *
 * Radix's `Switch` renders a `button` and a `span` thumb and is the right control for a settings
 * page, where it sits in a row of its own at `h-5 w-9`. This row is 7 units tall and holds four
 * pill-shaped triggers; the primitive at that scale is a second visual language beside them. The
 * accessibility contract is the part that matters and it is kept in full: a real button, a real
 * `role="switch"`, `aria-checked`, keyboard-reachable, named by the label beside it.
 */
function Toggle({
  id,
  checked,
  disabled,
  onChange,
  ...rest
}: {
  id: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
} & Record<`aria-${string}`, string | undefined>) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
        checked ? "bg-primary" : "bg-input",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
      )}
      {...rest}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none block h-2.5 w-2.5 rounded-full bg-background shadow transition-transform",
          checked ? "translate-x-3" : "translate-x-0.5",
        )}
      />
    </button>
  );
}
