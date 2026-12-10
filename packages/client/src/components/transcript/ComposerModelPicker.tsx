import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
// `Bot` is the provider's mark in the new-chat card too, deliberately: the same idea gets the same
// glyph, so the pane and the card that made it read as one control set.
import { ShieldQuestion } from "lucide-react";
import { ProviderForkPicker } from "../branch/ProviderForkPicker.js";
import { vendorCanSetModel, type SessionEventMsg } from "@cadre/protocol";
import { joinHistory } from "./joinHistory.js";
import { DEFAULT_MODEL_ID } from "../modelIdentity.js";
import { modelFamily, optionFamily } from "../modelFamily.js";
import { mirrorMetadata } from "./mirrorMetadata.js";
import { useT } from "../../i18n/index.js";
import { COMPOSER_PILL, COMPOSER_PILL_ICON } from "../composer-chrome.js";
import { useController, useSessionState } from "../../react/context.js";
import { PermissionModePicker } from "../PermissionModePicker.js";
import { modelOptionsFor, shownModelOptions, useAvailableModels, withoutHiddenModels, type ModelOption } from "../useAvailableModels.js";
import { useEndpointModels } from "../useEndpointModels.js";
import { ModelEffortPicker } from "../ModelEffortPicker.js";
import { Tooltip } from "../ui/tooltip.js";
import { ModelRebindDialog } from "./ModelRebindDialog.js";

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
   * The combined popup opens its model-list view for this request. The trigger and 1M switch
   * continue to read the daemon's reported model.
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
  const liveEvents = useSessionState((s) => s.transcripts.get(sessionId));
  const historyEvents = useSessionState((s) => s.history.get(sessionId)?.events);
  const recorded = useMemo(() => mirrorMetadata(mirrorEvents ?? joinHistory(historyEvents ?? [], liveEvents ?? [])), [mirrorEvents, historyEvents, liveEvents]);
  // An unset/default binding names a configuration choice; the transcript names what this chat ran.
  // Explicit bindings and a stopped session's saved next model stay authoritative after a switch.
  const running = mirrorEvents !== undefined || bindingModel === undefined || (bindingModel === DEFAULT_MODEL_ID && !resting)
    ? recorded.model ?? bindingModel : bindingModel;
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

    Re-picking the running model while another pick is in flight sends it too: the combined
    popup raises every row pick, and comparing against the last sent model makes that a change.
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
  const [pendingRebind, setPendingRebind] = useState<{ sessionId: string; id: string; label: string }>();
  const requiresRestart = vendor !== undefined && !resting && !vendorCanSetModel(vendor);

  /** Pick `row` with or without 1M, close the menu, and send it (or confirm T1 restart). */
  const pickRow = (row: ModelOption, on: boolean) => {
    const next = on ? (row.longContextId ?? row.id) : row.id;
    if (next === (sent.current ?? current)) return;
    if (requiresRestart) {
      setPendingRebind({
        sessionId,
        id: next,
        label: on ? t("session.transcript.longContextPill", { model: row.label }) : row.label,
      });
      return;
    }
    switchTo(next);
  };
  // The chat's own pick, else what its vendor's new chats start at. See `effort.ts`.
  const chosenEffort = useSessionState((s) => s.sessionEfforts[sessionId] ?? (vendor === undefined ? undefined : s.effortByVendor[vendor]));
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
  // #998 §2: Codex and Gemini switch model via confirmed T1 `session.rebind { to: { model } }`,
  // while Claude switches in place (T0) and any resting session saves its model for next resume.
  const canChooseModel = vendor !== undefined;
  const why = !canChooseModel
    ? t("session.transcript.modelVendorWhy", { vendor: vendorName })
    : !writable
      ? t("session.transcript.modelUnavailableWhy")
      : busy && !resting && (!defers || requiresRestart)
        ? t("session.transcript.modelBusyWhy")
        : undefined;
  // Not a reason of its own: a machine that has advertised nothing yet still offers the vendor's own
  // `default`, so an empty list here means the machine cannot run this vendor - which is a state
  // `writable` and the composer's own note already speak for.
  const tracked = useSessionState((s) => s.sessions.get(sessionId)?.tracked === true);
  const suspended = useSessionState((s) => s.sessions.get(sessionId)?.suspension !== undefined);
  const disabled = why !== undefined || models.length === 0 || !tracked || suspended;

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
  const providerModels = useMemo(() => models.filter((row) =>
    row.id === option?.id || (vendor !== undefined && (optionFamily(row, vendor) === vendor
      || (row.source === "custom" && modelFamily(row.id) === undefined)))), [models, option?.id, vendor]);
  const menu = useMemo(
    () => withoutHiddenModels(
      shownModelOptions(providerModels, hiddenSources, option?.id, endpoint.served, vendor),
      hiddenModels,
      option?.id,
      vendor,
    ),
    [providerModels, hiddenSources, hiddenModels, option?.id, endpoint.served, vendor],
  );

  return (
    <>
      <div className="order-first mr-auto flex min-w-0 items-center">
      {mirrorEvents !== undefined && recorded.approvalPolicy !== undefined ? (
        <Tooltip label={`${t("session.permissions.aria")}: ${recorded.approvalPolicy}`} anchorClassName="min-w-0">
          <button type="button" disabled data-testid="composer-native-approval-policy"
            aria-label={`${t("session.permissions.aria")}: ${recorded.approvalPolicy}`}
            className={`${COMPOSER_PILL} inline-flex min-w-0 items-center whitespace-nowrap`}>
            <ShieldQuestion className={COMPOSER_PILL_ICON} aria-hidden />
            <span className="truncate">{recorded.approvalPolicy}</span>
          </button>
        </Tooltip>
      ) : mirrorEvents !== undefined && permissionMode === undefined ? null : <PermissionModePicker
        vendor={vendor}
        mode={permissionMode}
        disabled={!writable}
        {...(writable ? {} : { disabledWhy: t("session.transcript.modelUnavailableWhy") })}
        onChange={(next) => controller.setPermissionMode(sessionId, next)}
      />}
      </div>
      <ProviderForkPicker sessionId={sessionId} writable={forkable && tracked && !suspended}>{(providers) =>
      <ModelEffortPicker providers={providers} machineId={machineId} vendor={vendor} model={option} models={models} menu={menu} endpoint={endpoint}
        label={option === undefined ? t("session.transcript.modelPlaceholder") : atLongContext ? t("session.transcript.longContextPill", { model: option.label }) : option.label}
        effort={mirrorEvents === undefined ? chosenEffort : recorded.reasoningEffort} showDefaultEffort={mirrorEvents !== undefined} writable={writable} modelDisabled={disabled} why={why} whyId={whyId}
        atLongContext={atLongContext} openRequest={openRequest} onModel={pickRow}
        onEffort={(next) => { if (vendor !== undefined) setEffort(vendor, sessionId, next); }} />
      }</ProviderForkPicker>
      {pendingRebind !== undefined && pendingRebind.sessionId === sessionId ? (
        <ModelRebindDialog
          open={true}
          vendorName={vendorName}
          modelLabel={pendingRebind.label}
          onClose={() => setPendingRebind(undefined)}
          onConfirm={() => {
            const target = pendingRebind.id;
            setPendingRebind(undefined);
            // Re-validate at confirm time in case a turn started or the session became read-only
            // while the confirmation dialog was open.
            if (disabled || !writable) return;
            if (!requiresRestart) {
              switchTo(target);
              return;
            }
            sent.current = target;
            if (sentTimer.current !== undefined) clearTimeout(sentTimer.current);
            sentTimer.current = setTimeout(forgetSent, SWITCH_PENDING_MS);
            controller.rebindModel(sessionId, target);
          }}
        />
      ) : null}
      {pendingModel !== undefined && mirrorEvents === undefined && pendingModel !== running ? (
        <Tooltip label={t("session.transcript.modelNextTurnWhy", { model: option?.label ?? pendingModel })} anchorClassName="shrink-0">
          <span
            data-testid="composer-model-next-turn"
            className="shrink-0 whitespace-nowrap rounded-full bg-warn/15 px-1.5 py-0.5 text-2xs text-warn"
          >
            {t("session.transcript.modelNextTurn")}
          </span>
        </Tooltip>
      ) : null}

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
