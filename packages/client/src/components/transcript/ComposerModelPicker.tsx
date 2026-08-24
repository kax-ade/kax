import { useEffect, useId, useMemo, useRef } from "react";
import { Cpu } from "lucide-react";
import { vendorCanSetModel } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useController, useSessionState } from "../../react/context.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { useAvailableModels, type ModelOption } from "../useAvailableModels.js";

/**
 * The model this conversation's **next** message runs under, switchable in place from the composer.
 *
 * `session.setModel` is a front door that was built for exactly this control and has been waiting
 * for it: its own schema doc says it is "kept separate from `SessionRebind` because it is the one
 * rebind that is never a restart when the adapter supports it, so a client offering a model picker
 * needs no tier machinery". So there is no protocol or daemon work behind this component - the whole
 * feature is this trigger and {@link ControllerApi.setModel}.
 *
 * **"Per prompt" is implemented as "on the pick", not as a field on the send.** `SessionInput`
 * carries no model, so the alternative was to hold the choice locally and send `session.setModel`
 * immediately before each `session.input`. That is worse in the one case that matters: the daemon
 * can refuse the switch (§4.2 makes a rebind require an idle conversation), and a refusal arriving
 * *after* the prompt has gone out runs the message on the old model while the picker shows the new
 * one - told success, got the wrong model, which is the shape `rebind.rs`'s #149 C6 comment records
 * as already having cost us once. Switching on the pick puts the refusal where the user is looking,
 * before there is a message to mis-route, and the next prompt is then genuinely the first one under
 * the new model.
 *
 * **Nothing is optimistic.** The trigger shows the model the *daemon* last reported on the summary,
 * which moves when `binding_changed` lands - and that event is also what puts `switched to X` in the
 * scrollback (`convert.ts`), so the transcript records the switch without this component writing a
 * note of its own.
 */
export function ComposerModelPicker({
  sessionId,
  writable,
  busy,
  vendorName,
}: {
  sessionId: string;
  /** False when this reader cannot write here at all - an observer, or a session that has ended. */
  writable: boolean;
  /** True while a turn is in flight, which is the state the daemon refuses a rebind in. */
  busy: boolean;
  /** The vendor as a person writes it, for the refusal sentence. Owned by the caller, which has it. */
  vendorName: string;
}) {
  const t = useT();
  const controller = useController();
  // `useId`, not the session id: a split editor mounts two panes for the same session, and two
  // elements sharing an id makes `aria-describedby` resolve to whichever the document holds first.
  // `TranscriptComposer` says the same about its own note and problem ids.
  const whyId = useId();
  const vendor = useSessionState((s) => s.sessions.get(sessionId)?.vendor);
  const machineId = useSessionState((s) => s.sessions.get(sessionId)?.machineId);
  const current = useSessionState((s) => s.sessions.get(sessionId)?.model);
  const advertised = useAvailableModels(machineId ?? "", vendor);

  /*
    The model of the last command sent, until the daemon's report catches up with it.

    The guard below compares against *this* rather than against `current`, because `current` is the
    daemon's word and the daemon's word lags the command by a round trip: with `current` alone, a
    second pick of a switch already in flight reads as a change and sends the same command twice.

    A ref rather than state: nothing renders from it, and a re-render on send would be a re-render
    that changes nothing on screen. It is cleared the moment the report agrees, so a *refused* switch
    self-heals - the stale entry only ever costs one extra command the daemon answers as a no-op.

    **What this does not fix, stated rather than implied.** Re-picking the model *currently shown*
    while another switch is in flight cannot reach this code at all: Radix's controlled setter drops
    a selection equal to the `value` prop, so no event is raised. So "pick B, change your mind, pick
    A back" inside the round trip is not expressible, and B lands. The alternative is showing the
    pending model in the trigger, which trades this narrow window for a durable one - a refusal
    arrives as a targeted `reply_error` with no model change behind it, so an optimistic trigger
    would sit on a model the session is *not* running until something else moved it, which is the
    lie this component is arranged around. The window here is one round trip, it closes on the
    daemon's own report, and one further click corrects it.
  */
  const sent = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (sent.current === current) sent.current = undefined;
  }, [current]);

  /*
    The running model is always in the menu, even when the machine's advertisement does not name it.

    A vendor list is harvested from a real session's `initialize` reply rather than probed for, so a
    daemon restarted since this session began advertises nothing while the session goes on running
    something - and a trigger showing the `Model` placeholder *over a real model* is a lie of exactly
    the kind `DraftControls` avoids by resolving its value. Prepending the live id keeps the trigger
    truthful and costs one row nobody has to open the menu to see.
  */
  const models = useMemo<readonly ModelOption[]>(() => {
    if (current === undefined || advertised.some((option) => option.id === current)) return advertised;
    return [{ id: current, label: current, source: "custom" as const }, ...advertised];
  }, [advertised, current]);

  /*
    Rendered for a vendor that can never switch, disabled, rather than omitted.

    The session-liveness design §7 requires a per-vendor difference to "be reported, not hidden", and
    this pane has already learnt that lesson the expensive way once: it offered `Terminal` for Codex
    exactly as for Claude and let the daemon's refusal explain the boundary afterwards, in the tab the
    reader had just left. A control that is simply absent for a reason nobody states is also how a
    reader never learns the feature exists at all.
  */
  const why = !vendorCanSetModel(vendor)
    ? t("session.transcript.modelVendorWhy", { vendor: vendorName })
    : !writable
      ? t("session.transcript.modelUnavailableWhy")
      : busy
        ? t("session.transcript.modelBusyWhy")
        : undefined;
  // Not a reason of its own: a machine that has advertised nothing yet still offers the vendor's own
  // `default`, so an empty list here means the machine cannot run this vendor - which is a state
  // `writable` and the composer's own note already speak for.
  const disabled = why !== undefined || models.length === 0;

  return (
    <>
      <Select
        value={current ?? ""}
        disabled={disabled}
        onValueChange={(next) => {
          // Guarded even though the daemon treats it as a no-op (`rebind_tier` answers `None` and it
          // does nothing, silently). Radix re-fires on a re-select of the same item, and a command
          // per click that provably changes nothing is still a command that can fail and raise a
          // "your model change was not sent" notice about a change nobody made.
          if (next === (sent.current ?? current)) return;
          sent.current = next;
          controller.setModel(sessionId, next);
        }}
      >
        <SelectTrigger
          data-testid="composer-model"
          aria-label={t("session.transcript.modelAria")}
          {...(why === undefined ? {} : { title: why })}
          {...(why === undefined ? {} : { "aria-describedby": whyId })}
          className={cn(
            // Chrome under a text field, not a form control: no border and no fill until it is
            // hovered or open. Same treatment as the new-chat card's footer row, so the two
            // composers read as the same place with the same controls.
            "h-7 w-auto max-w-[14rem] gap-1 rounded-full border-transparent bg-transparent px-2.5 text-xs shadow-none",
            "hover:bg-accent data-[state=open]:bg-accent",
          )}
        >
          <Cpu className="mr-1 h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />
          {/* A custom id is whatever the user typed into machine settings, so the pill's `max-w`
              needs something to do when the name is longer than it. */}
          <span className="truncate">
            <SelectValue placeholder={t("session.transcript.modelPlaceholder")} />
          </span>
        </SelectTrigger>
        <SelectContent>
          {models.map((option) => (
            <SelectItem key={option.id} value={option.id}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {/*
        The refusal in the accessibility tree as well as in the tooltip. A disabled trigger is not
        focusable, so neither its name nor its description is ever announced *on it* - but the text is
        here, inside the composer, for a reader traversing it. Visible text was the alternative and is
        a paragraph under every Codex composer for a fact that does not change; `title` serves the
        pointer, this serves the reader, and the transient causes (a turn in flight, a read-only
        session) are each already stated on screen by the activity strip and `composerReason`.
      */}
      {why === undefined ? null : (
        <span id={whyId} className="sr-only">
          {why}
        </span>
      )}
    </>
  );
}
