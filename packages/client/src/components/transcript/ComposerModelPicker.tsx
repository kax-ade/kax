import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
// `Bot` is the provider's mark in the new-chat card too, deliberately: the same idea gets the same
// glyph, so the pane and the card that made it read as one control set.
import { Cpu, ShieldQuestion } from "lucide-react";
import { ProviderForkPicker } from "../branch/ProviderForkPicker.js";
import { vendorCanSetModel, type SessionEventMsg } from "@cadre/protocol";
import { mirrorMetadata } from "./mirrorMetadata.js";
import { useT } from "../../i18n/index.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "../composer-chrome.js";
import { useController, useSessionState } from "../../react/context.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { PermissionModePicker } from "../PermissionModePicker.js";
import { longContextKeys, ModelRowAside } from "../ModelRowAside.js";
import { modelOptionsFor, shownModelOptions, useAvailableModels, withoutHiddenModels, type ModelOption } from "../useAvailableModels.js";
import { ModelMenuGroups } from "../ModelMenuGroups.js";
import { useEndpointModels } from "../useEndpointModels.js";
import { EffortPicker } from "../EffortPicker.js";
import { cliEffortLevels } from "../effort.js";

/**
 * How long one pick suppresses an identical one, when nothing has answered it.
 *
 * A deadline rather than a state machine, because the thing being waited for **may never arrive**: a
 * refused or dropped `session.setModel` leaves no trace in this store at all. The dedup only ever
 * had to cover a double-click and an impatient re-pick inside one round trip, so a bound generous
 * enough for a slow relay and short enough that a user retrying by hand never notices it is the
 * whole requirement. Erring long only costs one suppressed duplicate the daemon answers as a no-op;
 * erring short costs nothing at all.
 */
export const SWITCH_PENDING_MS = 5_000;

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
  forkable = writable,
  busy,
  vendorName,
  openRequest = 0,
  mirrorEvents,
}: {
  sessionId: string;
  /** False when this reader cannot write here at all - an observer, or a session that has ended. */
  writable: boolean;
  /** Allows a separate provider fork even when this conversation's settings are read-only. */
  forkable?: boolean;
  /**
   * True while a turn is in flight. A reason to refuse only against a daemon that would apply the
   * switch to the running turn - see `SessionSummary.modelSwitchDefers` and #1418.
   */
  busy: boolean;
  /** The vendor as a person writes it, for the refusal sentence. Owned by the caller, which has it. */
  vendorName: string;
  /**
   * Bumped by a bare `/model` in the composer, to open this menu.
   *
   * **A counter, not a boolean.** Two bare `/model`s are two requests, and a flag the first left
   * true would make the second open nothing — while a flag the parent had to reset would need a
   * second round trip through this component to do it.
   *
   * This is the only state that moved out of Radix's hands, and the component is **no less
   * truthful for it**: `open` is about whether a list is on screen, not about which model is
   * running. Everything the comments above insist on staying non-optimistic — the trigger, the
   * dedup window, the 1M switch — reads the daemon's word exactly as before.
   */
  openRequest?: number;
  /** Native transcript metadata for an occupied session, which has no CADRE binding. */
  mirrorEvents?: readonly SessionEventMsg[];
}) {
  const t = useT();
  const controller = useController();
  // `useId`, not the session id: a split editor mounts two panes for the same session, and two
  // elements sharing an id makes `aria-describedby` resolve to whichever the document holds first.
  // `TranscriptComposer` says the same about its own note and problem ids.
  const whyId = useId();
  const vendor = useSessionState((s) => s.sessions.get(sessionId)?.vendor);
  const resting = useSessionState((s) => s.sessions.get(sessionId)?.state === "dead");
  const machineId = useSessionState((s) => s.sessions.get(sessionId)?.machineId);
  const bindingModel = useSessionState((s) => s.sessions.get(sessionId)?.model);
  /*
    A model picked mid-turn that the daemon is holding for the end of the turn (#1418).

    The picker draws it as the selection, because it *is* what the next message runs under, and
    labels it "takes effect next turn" so nobody reads it as the model answering right now. Still
    the daemon's word rather than the click's: it arrives on the summary, so every window agrees,
    and a refused pick never shows here. Drawing it as the value also keeps "never mind"
    expressible - re-picking the running model is a change Radix raises, and the daemon answers it
    by withdrawing the waiting pick.
  */
  const pendingModel = useSessionState((s) => s.sessions.get(sessionId)?.pendingModel);
  // Whether this session's daemon holds a mid-turn pick for the next turn. An older one applies it
  // at once, into the reply in flight, so against it the picker still waits for the turn.
  const defers = useSessionState((s) => s.sessions.get(sessionId)?.modelSwitchDefers === true);
  const recorded = useMemo(() => mirrorMetadata(mirrorEvents ?? []), [mirrorEvents]);
  const running = mirrorEvents === undefined ? bindingModel : recorded.model ?? bindingModel;
  // What the next message runs under: the waiting pick, else the running model.
  const current = (mirrorEvents === undefined ? pendingModel : undefined) ?? running;
  /*
    The approval mode the *daemon* reports for this session, never a local preference.

    Read off the summary for the same reason `current` is: the daemon's word is the only one that is
    true of the running conversation, and it is what makes the pill agree across every window —
    including the one that did not switch it. See `SessionSummary.permissionMode`.
  */
  const bindingPermissionMode = useSessionState((s) => s.sessions.get(sessionId)?.permissionMode);
  const permissionMode = mirrorEvents === undefined ? bindingPermissionMode : recorded.permissionMode ?? bindingPermissionMode;
  const advertised = useAvailableModels(machineId ?? "", vendor);

  /*
    The model of the last command sent, until the daemon's report catches up with it.

    The guard below compares against *this* rather than against `current`, because `current` is the
    daemon's word and the daemon's word lags the command by a round trip: with `current` alone, a
    second pick of a switch already in flight reads as a change and sends the same command twice.

    A ref rather than state: nothing renders from it, and a re-render on send would be a re-render
    that changes nothing on screen.

    **The window has to close on its own, and that is the half this got wrong.** It used to be
    cleared only by a report that *agreed* with it, on the reasoning that a refused switch would
    self-heal. It does not: a refused `session.setModel` is a targeted `reply_error` that correlates
    with nothing in `sentText`, so it writes no send failure and moves no summary, and a command the
    transport dropped moves nothing either. `current` therefore never catches up, the entry never
    clears, and every later pick of that same model is swallowed - permanently, and precisely when
    the user has just been told "Your model change was not sent" and is retrying. So it now closes
    on **any** report ({@link current} moving at all, whether or not it agrees - a report of some
    third model is still the daemon having spoken, and the suppressed model is then an ordinary
    forward choice from what the trigger shows) and, failing that, on {@link SWITCH_PENDING_MS}.

    **What this still does not fix, stated rather than implied.** Re-picking the model *currently
    shown* while another switch is in flight cannot reach this code at all: Radix's controlled setter
    drops a selection equal to the `value` prop, so no event is raised. So "pick B, change your mind,
    pick A back" inside the round trip is not expressible, and B lands. The alternative is showing
    the pending model in the trigger, which trades this narrow window for a durable one - a refusal
    arrives with no model change behind it, so an optimistic trigger would sit on a model the session
    is *not* running until something else moved it, which is the lie this component is arranged
    around. The window here is one round trip, and one further click corrects it.
  */
  const sent = useRef<string | undefined>(undefined);
  const sentTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const forgetSent = useCallback(() => {
    if (sentTimer.current !== undefined) clearTimeout(sentTimer.current);
    sentTimer.current = undefined;
    sent.current = undefined;
  }, []);
  // Any report answers the pick. Runs on mount too, which is a no-op on an empty ref.
  useEffect(() => { forgetSent(); }, [current, forgetSent]);
  // And nothing survives the pane: a stray timer would fire against an unmounted component.
  useEffect(() => forgetSent, [forgetSent]);

  /*
    Which advertised option the running model *is*, allowing for the modifier.

    `sonnet[1m]` and `sonnet` are one model under two context windows (#408), and the menu holds one
    row per model - so a session running the 1M form matches the `sonnet` row and the switch beside
    the trigger carries the rest. Matching on the exact string alone would find nothing here and
    prepend a second row spelled `sonnet[1m]`, which is the two-rows-for-one-model this fold exists
    to remove.

    **On the row's `longContextId`, not on the base id**, and an independent review was right to
    press on the difference. Matching `sonnet[1m]` to `sonnet` because the strings share a stem is a
    match on spelling; matching it to the row that would *send* it is a match on evidence. They come
    apart when a later harvest keeps `sonnet` and drops its sibling: that row can no longer produce
    the id this session is running, so claiming it as the row would draw the switch off and dead over
    a conversation that is at 1M right now. Unmatched, the running id becomes its own row below -
    on, locked, and true.
  */
  const selected = useMemo(() => {
    if (current === undefined) return undefined;
    return advertised.find((option) => option.id === current)
      ?? advertised.find((option) => option.longContextId === current);
  }, [advertised, current]);

  /*
    The running model is always in the menu, even when the machine's advertisement does not name it.

    A vendor list is harvested from a real session's `initialize` reply rather than probed for, so a
    daemon restarted since this session began advertises nothing while the session goes on running
    something - and a trigger showing the `Model` placeholder *over a real model* is a lie of exactly
    the kind `DraftControls` avoids by resolving its value. Prepending the live id keeps the trigger
    truthful and costs one row nobody has to open the menu to see.

    Built through `modelOptionsFor` rather than as a literal, so the fallback row learns the same
    thing about `[1m]` every other row knows: a session running `claude-opus-5[1m]` on a machine that
    has advertised nothing still shows its switch on and locked, rather than showing none at all.
  */
  const models = useMemo<readonly ModelOption[]>(() => {
    if (current === undefined || selected !== undefined || vendor === undefined) return advertised;
    const own = modelOptionsFor([{ vendor, id: current, label: current, source: "custom" }], vendor);
    return [...own, ...advertised];
  }, [advertised, current, selected, vendor]);
  const option = selected ?? (current === undefined ? undefined : models[0]);
  // Running at 1M: the session's id is its row's 1M variant (a 1M-only row's own id included).
  const atLongContext = current !== undefined && option?.longContextId === current;
  const chosenRow = option;
  /** Pick `row` with or without 1M, close the menu, and send it. */
  const pickRow = (row: ModelOption, on: boolean) => {
    setOpen(false);
    switchTo(on ? (row.longContextId ?? row.id) : row.id);
  };
  // The chat's own pick, else what its vendor's new chats start at. See `effort.ts`.
  const effort = useSessionState((s) => s.sessionEfforts[sessionId] ?? (vendor === undefined ? undefined : s.effortByVendor[vendor]));
  const setEffort = useSessionState((s) => s.setEffort);


  /*
    One command per decision, whichever control made it.

    The switch and the picker both produce a whole model id, so they share the dedup window rather
    than keeping one each: "turn 1M off" and "pick the plain sibling" are the same command, and two
    windows would let one of them slip past the other inside a round trip.
  */
  const switchTo = useCallback((next: string) => {
    // Guarded even though the daemon treats it as a no-op (`rebind_tier` answers `None` and it does
    // nothing, silently). Radix re-fires on a re-select of the same item, and a command per click
    // that provably changes nothing is still a command that can fail and raise a "your model change
    // was not sent" notice about a change nobody made.
    if (next === (sent.current ?? current)) return;
    sent.current = next;
    if (sentTimer.current !== undefined) clearTimeout(sentTimer.current);
    sentTimer.current = setTimeout(forgetSent, SWITCH_PENDING_MS);
    controller.setModel(sessionId, next);
  }, [controller, current, forgetSent, sessionId]);

  /*
    Rendered for a vendor that can never switch, disabled, rather than omitted.

    The session-liveness design §7 requires a per-vendor difference to "be reported, not hidden", and
    this pane has already learnt that lesson the expensive way once: it offered `Terminal` for Codex
    exactly as for Claude and let the daemon's refusal explain the boundary afterwards, in the tab the
    reader had just left. A control that is simply absent for a reason nobody states is also how a
    reader never learns the feature exists at all.
  */
  // An exited agent needs no in-place model change: the daemon saves this choice for resume.
  const canChooseModel = vendor !== undefined && (resting || vendorCanSetModel(vendor));
  const why = !canChooseModel
    ? t("session.transcript.modelVendorWhy", { vendor: vendorName })
    : !writable
      ? t("session.transcript.modelUnavailableWhy")
      : busy && !resting && !defers
        ? t("session.transcript.modelBusyWhy")
        : undefined;
  // Not a reason of its own: a machine that has advertised nothing yet still offers the vendor's own
  // `default`, so an empty list here means the machine cannot run this vendor - which is a state
  // `writable` and the composer's own note already speak for.
  const disabled = why !== undefined || models.length === 0;

  /*
    What the endpoint this session's machine authenticates through says it serves (#453, #454).

    Asked here rather than per row so the menu costs one `machine.providers.read` however many
    models it holds, and gated on `disabled` because a picker nobody can use has nothing to describe
    — a read-only viewer, a Codex session, a machine with no models. The hook caches per machine, so
    two panes on one machine still ask once.
  */
  const endpoint = useEndpointModels(machineId ?? "", vendor, !disabled);
  // The Models list's "Show" filter, honoured here. The running model always stays listed.
  const hiddenSources = useSessionState((s) => (vendor === undefined ? undefined : s.hiddenModelSources[vendor]));
  // And the single models hidden there for this machine (#1373).
  const hiddenModels = useSessionState((s) =>
    vendor === undefined || machineId === undefined ? undefined : s.hiddenModels[machineId]?.[vendor]);
  const menu = useMemo(
    () => withoutHiddenModels(
      shownModelOptions(models, hiddenSources, option?.id, endpoint.served, vendor),
      hiddenModels,
      option?.id,
      vendor,
    ),
    [models, hiddenSources, hiddenModels, option?.id, endpoint.served, vendor],
  );

  /*
    `/model` with no id, answered by opening the control that already exists rather than by a second
    one built for the command.

    **Gated on `disabled`**, so the command cannot reach past a refusal the trigger is already
    stating: opening a menu over a Codex session would offer a choice the daemon would refuse. A turn
    in flight is such a refusal only against a daemon that does not hold the pick for the next turn
    (#1418). The send seam has its own check for the vendor case (`refusal` on the
    advertisement); this is the same answer at the other end, and the two agreeing is the point.

    Skipping the initial `0` matters: without it every pane would open its model menu on mount.
  */
  const [open, setOpen] = useState(false);
  const lastRequest = useRef(openRequest);
  useEffect(() => {
    if (openRequest === lastRequest.current) return;
    lastRequest.current = openRequest;
    if (!disabled) setOpen(true);
  }, [openRequest, disabled]);

  return (
    <>
      <ProviderForkPicker sessionId={sessionId} writable={forkable} />
      <Select
        dropUp
        // The *option's* id rather than the running one, which differ by the modifier when the
        // session is at 1M. See {@link selected}.
        value={option?.id ?? ""}
        open={open}
        onOpenChange={setOpen}
        disabled={disabled}
        onValueChange={(next) => {
          const picked = models.find((entry) => entry.id === next);
          // The switch's state travels with the pick, because the two are halves of one id: leaving
          // 1M behind when the model changes would be the composer altering a setting nobody touched.
          switchTo(picked?.id ?? next);
        }}
      >
        <SelectTrigger
          data-testid="composer-model"
          aria-label={t("session.transcript.modelAria")}
          {...(why === undefined ? {} : { title: why })}
          {...(why === undefined ? {} : { "aria-describedby": whyId })}
          // The shared pill, so this trigger and the new-chat card's four cannot drift: they used to
          // be the same declaration written out twice, each commented as having to match the other.
          className={COMPOSER_PILL}
        >
          <Cpu className={COMPOSER_PILL_ICON} aria-hidden />
          {/* A custom id is whatever the user typed into machine settings, so the pill's `max-w`
              needs something to do when the name is longer than it. */}
          <span className="truncate">
            {option === undefined
              ? <SelectValue placeholder={t("session.transcript.modelPlaceholder")} />
              : atLongContext ? t("session.transcript.longContextPill", { model: option.label }) : option.label}
          </span>
        </SelectTrigger>
        <SelectContent className="min-w-[max(22rem,var(--anchor-width))]">
          {/* In a section per vendor when a proxy serves several (#1373). See `ModelMenuGroups`. */}
          <ModelMenuGroups options={menu} vendor={vendor}>{(option) => (
            <SelectItem
              key={option.id}
              value={option.id}
              /*
                **The id, beside the vendor's name for it.** `Opus` alone does not say which Opus, and
                the table that used to answer that is wrong on a proxied endpoint — see
                `ModelIdLine`. The trigger is unaffected: the `aside` and `description` sit outside
                `ItemText`, so the closed pill stays one short line.
              */
              // Two lines at most, as the draft's picker shows them: the name with its id, then the
              // machine's own description when there is one ("Default" is only explained by it).
              className="py-1.5 text-xs"
              aside={vendor === undefined ? null : (
                <ModelRowAside
                  vendor={vendor}
                  option={option}
                  endpoint={endpoint}
                  on={atLongContext && option.id === chosenRow?.id}
                  onLongContext={(on) => pickRow(option, on)}
                />
              )}
              onKeyDown={longContextKeys(option, (on) => pickRow(option, on))}
              // Selecting the row that is already chosen raises no change, so a click on it is read
              // here: picking the model's row means the model without 1M.
              onClick={() => { if (atLongContext && option.id === chosenRow?.id && !option.longContextOnly) pickRow(option, false); }}
              description={
                option.description === undefined ? undefined : (
                  <span className="line-clamp-1 text-2xs text-muted-foreground group-data-[highlighted]:text-accent-foreground/80" title={option.description}>
                    {option.description}
                  </span>
                )
              }
            >
              {option.label}
            </SelectItem>
          )}</ModelMenuGroups>
        </SelectContent>
      </Select>
      {pendingModel !== undefined && mirrorEvents === undefined && pendingModel !== running ? (
        <span
          data-testid="composer-model-next-turn"
          title={t("session.transcript.modelNextTurnWhy", { model: option?.label ?? pendingModel })}
          className="shrink-0 whitespace-nowrap rounded-full bg-warn/15 px-1.5 py-0.5 text-2xs text-warn"
        >
          {t("session.transcript.modelNextTurn")}
        </span>
      ) : null}
      {/*
        How hard the next message is thought about, immediately right of the model it applies to. Not
        under `busy`: like a message typed mid-turn, the level waits with the message for the turn it
        starts.
      */}
      {/* On every chat, a mirrored one included: sending to it resumes the agent under CADRE, and
          the level rides that message like any other. */}
      <EffortPicker
        vendor={vendor}
        model={option}
        cliLevels={cliEffortLevels(models)}
        value={effort}
        disabled={!writable}
        {...(writable ? {} : { disabledWhy: t("spawn.effort.unavailableWhy") })}
        testId="composer-effort"
        onChange={(next) => { if (vendor !== undefined) setEffort(vendor, sessionId, next); }}
      />
      {/*
        **What this session asks about**, in the same pill the new-chat card offers, and in the same
        place in the row: after the model, its effort and its 1M switch.

        Live here, unlike the provider beside it: `session.setPermissionMode` is a T0 rebind, so the
        gate can be moved on a running conversation. Disabled under `disabled`'s *writability* half
        only — a reader who cannot write here cannot change it — and deliberately **not** under
        `busy`: a turn in flight is the moment a person most wants to stop being asked (or to start),
        and the daemon's own gate on this command is about roles rather than about turns.
      */}
      {mirrorEvents !== undefined && recorded.approvalPolicy !== undefined ? (
        <button type="button" disabled data-testid="composer-native-approval-policy"
          aria-label={`${t("session.permissions.aria")}: ${recorded.approvalPolicy}`}
          title={`${t("session.permissions.aria")}: ${recorded.approvalPolicy}`}
          className={`${COMPOSER_PILL} inline-flex min-w-0 items-center whitespace-nowrap`}>
          <ShieldQuestion className={COMPOSER_PILL_ICON} aria-hidden />
          <span className="truncate">{recorded.approvalPolicy}</span>
        </button>
      ) : mirrorEvents !== undefined && permissionMode === undefined ? null : <PermissionModePicker
        vendor={vendor}
        mode={permissionMode}
        disabled={!writable}
        {...(writable ? {} : { disabledWhy: t("session.transcript.modelUnavailableWhy") })}
        onChange={(next) => controller.setPermissionMode(sessionId, next)}
      />}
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
