import { ShieldAlert, ShieldCheck, ShieldHalf, ShieldQuestion } from "lucide-react";
import { useId } from "react";
import {
  PERMISSION_MODES,
  permissionModeSupported,
  providerLabel,
  type PermissionMode,
  type Vendor,
} from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "./composer-chrome.js";
import { cn } from "../lib/utils.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import { Tooltip } from "./ui/tooltip.js";

/**
 * **How much of CADRE's approval gate is switched off**, as a pill in the composer's toolbar.
 *
 * One component for both composers — the new-chat card, where it sets what the session *starts*
 * in, and a live session, where it changes what it *is* in. That is unlike the model pill beside
 * it, which is deliberately two components with two sets of copy, and the difference is worth
 * stating: a model is a different question on the two surfaces ("which one shall I use" versus
 * "change it"), whereas this asks the same question in both, and a session whose safety posture
 * read differently depending on which composer you happened to be looking at would be the exact
 * confusion the field exists to prevent.
 *
 * # Four rows, and the one that is missing is missing on purpose
 *
 * `ask` / `auto` / `bypass` / `plan` — Codex desktop's Ask for approval, Approve for me and Full
 * access for both vendors, with Claude's plan mode beside them (owner, 2026-10-24). See {@link PermissionMode} in `@cadre/protocol`. There is no "reads
 * only" or "edits in this folder", and that is not an oversight: both need a measured list of which
 * tools each vendor's gate actually sees, and a table guessed from the tool names a transcript
 * happens to show could either auto-approve a mutation or describe a mode that does nothing at all.
 * The protocol enum is additive, so they arrive here as two more rows and no redesign.
 *
 * # What the pill looks like is part of the feature
 *
 * `bypass` gets the destructive tone and a tooltip; a mode this build cannot name gets a caution
 * tone and a question-mark glyph; `ask` and `plan` are ordinary chrome, because under both of them
 * every tool call is still put to a person. A session where nobody is being asked has to be
 * *visibly* different from one where they are — including in a window that did not switch it off,
 * which is why the mode travels on the session summary rather than living in the client that set
 * it. Colour is not the only signal: the glyph changes too, and the accessible name carries the
 * mode.
 *
 * # A row this build cannot name is shown, not hidden
 *
 * `PermissionMode` is an open enum, so a newer daemon can report a mode this build has never heard
 * of. It renders as `Unknown (<mode>)` rather than falling back to "Ask me", because the honest
 * failure here is "I do not know what this session is doing" and the dishonest one is drawing a
 * gated session over an ungated one.
 */
export function PermissionModePicker({
  vendor,
  mode,
  disabled,
  disabledWhy,
  draft = false,
  onChange,
}: {
  /** The vendor whose modes are on offer. `undefined` on a draft with no provider chosen yet. */
  vendor: Vendor | undefined;
  /** The mode in force. `undefined` is `ask` — a daemon that predates the field, or nobody asking. */
  mode: PermissionMode | undefined;
  disabled?: boolean;
  /** Why the whole control is dead, as the trigger's title. */
  disabledWhy?: string;
  draft?: boolean;
  onChange: (mode: PermissionMode) => void;
}) {
  const t = useT();
  const valueId = useId();
  const current: PermissionMode = mode ?? "ask";
  const known = (PERMISSION_MODES as readonly string[]).includes(current);
  const off = current === "bypass";
  /*
    Three appearances, and the third exists because an independent review pointed out that it was
    missing: `ask` and `plan` are both states in which every tool call is put to a person, so they
    share the reassuring glyph and no tone at all; `bypass` is the destructive one; and a mode this
    build **cannot name** gets its own caution, because it might be either.

    That last one is the whole point. A newer daemon can report a partly or wholly ungated mode this
    version has never heard of, and drawing it with the same tick as "Ask me" would be this control
    telling its one load-bearing lie about a state it explicitly does not understand.

    The glyph carries the state as well as the tone does, because a reader who cannot tell the tones
    apart still has to be able to see that this session is not the ordinary one.
  */
  // "Approve for me" is neither: some requests are approved without a person, so it says so with a
  // glyph of its own, without the destructive tone of nobody being asked at all.
  const reviewed = current === "auto";
  const Icon = off ? ShieldAlert : reviewed ? ShieldHalf : known ? ShieldCheck : ShieldQuestion;
  const label = (value: string): string =>
    value === "ask"
      ? t("session.permissions.ask")
      : value === "auto"
        ? t("session.permissions.auto")
        : value === "bypass"
          ? t("session.permissions.bypass")
          : value === "plan"
            ? t("session.permissions.plan")
            : t("session.permissions.unknown", { mode: value });
  const detail = (value: string): string =>
    value === "ask"
      ? t("session.permissions.askDetail")
      : value === "auto"
        ? t("session.permissions.autoDetail")
        : value === "bypass"
          ? t("session.permissions.bypassDetail")
          : t("session.permissions.planDetail");
  /** Why a row is dead for this vendor: plan mode, or a reviewer, it does not have. */
  const unsupportedWhy = (value: string, name: string): string =>
    value === "auto"
      ? t("session.permissions.autoUnsupported", { vendor: name })
      : t("session.permissions.planUnsupported", { vendor: name });

  const trigger = (
    <SelectTrigger
      data-testid="composer-permission-mode"
      hideChevron={draft}
      aria-label={draft ? undefined : `${t("session.permissions.aria")}: ${label(current)}`}
      aria-labelledby={draft ? valueId : undefined}
      title={draft ? undefined :
        disabledWhy
        ?? (off
          ? t("session.permissions.bypassWhy")
          : reviewed
            ? t("session.permissions.autoWhy")
            : known
              ? undefined
              : t("session.permissions.unknownDetail"))
      }
      className={cn(COMPOSER_PILL, off && "text-destructive", !known && "text-warn")}
    >
      <Icon className={COMPOSER_PILL_ICON} aria-hidden />
      <span id={draft ? valueId : undefined} className="truncate">
        <SelectValue />
      </span>
    </SelectTrigger>
  );
  return (
    <Select dropUp value={current} disabled={disabled} onValueChange={onChange}>
      {draft ? <Tooltip label={t("spawn.draft.changePermissionsTooltip")}>{trigger}</Tooltip> : trigger}
      <SelectContent>
        {PERMISSION_MODES.map((value) => {
          const unsupported = vendor !== undefined && !permissionModeSupported(vendor, value);
          return (
            <SelectItem
              key={value}
              value={value}
              /*
                Disabled with the reason on the row rather than absent, which is `DraftControls`'
                rule for a provider a machine cannot run: a control that is simply missing for a
                reason nobody states is indistinguishable from one that is broken.
              */
              disabled={unsupported}
              description={
                <span className="block text-xs text-muted-foreground">
                  {unsupported && vendor !== undefined
                    ? unsupportedWhy(value, providerLabel(vendor) ?? vendor)
                    : detail(value)}
                </span>
              }
            >
              {label(value)}
            </SelectItem>
          );
        })}
        {/*
          The mode the daemon actually reported, when this build has no name for it. Rendered as a
          row so `SelectValue` has something to show: a controlled value with no matching item
          leaves a Radix trigger **blank** (and, worse, gets cleared — see `ui/select.tsx`), which
          would draw an empty pill over a session in an unknown state.
        */}
        {known ? null : (
          <SelectItem
            value={current}
            description={
              <span className="block text-xs text-muted-foreground">
                {t("session.permissions.unknownDetail")}
              </span>
            }
          >
            {label(current)}
          </SelectItem>
        )}
      </SelectContent>
    </Select>
  );
}


