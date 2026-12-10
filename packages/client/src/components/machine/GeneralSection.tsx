import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useController } from "../../react/context.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { useLocalDaemonControls } from "../../daemon/context.js";
import { useMachineAccessState, useMachineManageable, type MachineWriteAccess } from "../MachinePermissionIcon.js";
import { useRelayOffline } from "../relayOffline.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { Tooltip } from "../ui/tooltip.js";

/**
 * Why the rename is disabled, or `undefined` when it is not — **four refusals, not one**.
 *
 * The single sentence this replaces was a permission claim, and it was made in three states where
 * the relay had claimed nothing at all. A machine's *owner*, against a relay too old to serve
 * `PATCH /machines/{id}`, was told "only the owner and this workspace's admins can rename it" — a
 * statement that is both false and unactionable, and the bug this function exists to close.
 *
 * The states, in precedence order:
 *
 * - **`local`** — no relay in front of this machine. The name is a row on a relay, so there is
 *   nothing here to rename; `renameMachine` would throw for want of an active server.
 * - **`unsupported`** — the relay answered about this machine and sent no `defaultName`. A current
 *   relay always sends one (`toMachineInfo` reads a `NOT NULL` column), so its absence means the
 *   relay predates renaming — and it has no `PATCH /machines/{id}` either. Detected from the roster
 *   row rather than from a version, because the row is the thing that actually knows.
 * - **`checking` / `unknown`** — `GET /machines/access` has not answered, or failed. These are facts
 *   about the *fetch*, never about the lattice, so neither may be worded as a refusal. `unknown`
 *   carries a retry, because the access fetch has none of its own and a lock with no way out is a
 *   dead end — the argument `MachineAccessNotice` makes, which cannot help here: this reader's
 *   *permission* is `write`, so that notice renders nothing.
 * - **`denied`** — the relay resolved a role and it was not enough. The only one of the four that is
 *   a statement about permissions, and now the only one worded as one.
 * - **`offline`** — the relay is unreachable, so the `PATCH` cannot leave this client. Last, and
 *   deliberately: every refusal above it will still be true when the relay comes back, and this one
 *   will not, so a reader is better served by the durable answer where there is one.
 *
 * A pure function so the precedence is testable without mounting anything.
 */
export function renameBlock(
  access: MachineWriteAccess,
  manageable: boolean,
  /** `false` when the roster row is present and carries no `defaultName`. See `unsupported`. */
  relayKnowsRenames: boolean,
  /** The relay behind this context is unreachable. Optional, so existing callers are unchanged. */
  relayOffline = false,
): { key: MessageKey; retry: boolean } | undefined {
  if (access === "local") return { key: "machine.settings.renameLocal", retry: false };
  if (!relayKnowsRenames) return { key: "machine.settings.renameUnsupported", retry: false };
  if (access === "checking") return { key: "machine.settings.accessChecking", retry: false };
  if (access === "unknown") return { key: "machine.settings.accessUnknown", retry: true };
  if (!manageable) return { key: "machine.settings.renameDenied", retry: false };
  // A retry here would be the bar's Retry with a different label, and the bar is where a reader
  // meets the outage first — so this one states the fact and leaves the recovery in one place.
  if (relayOffline) return { key: "connection.relayOffline.controlTooltip", retry: false };
  return undefined;
}

/**
 * **What a machine is called** — its own name, and what this workspace calls it.
 *
 * # Two names, both edited here
 *
 * A machine has a *default* name, which its daemon advertises to every relay it is bound to, and it
 * may have an *override* per workspace. This section edits both: the default through
 * `machine.name.write`, which the daemon answers over the local socket for the person at the
 * keyboard and over a relay for the machine's owner; the override through the relay's
 * `PATCH /machines/{id}`.
 *
 * The default used to be edited in the app's own settings and shown here read-only with a button
 * that opened that dialog -- for this box only, because the dialog could only ever address this box.
 * That made one setting live in two places chosen by which machine you were looking at, and needed
 * a "which box is this" heuristic with a documented failure direction just to decide which place to
 * show (design 2026-09-07 §D3). The command was always addressed by `machineId`; now the field is.
 *
 * The distinction is the whole feature and the reason both are on screen here: a workspace that has
 * not renamed the machine **follows** the default and moves when it moves, which is a promise the
 * reader can only be held to if the page says what it is following. So the helper line always names
 * the default, and Reset appears exactly when there is an override to drop.
 *
 * # Why the gate is `useMachineManageable` rather than `useMachineWritable`
 *
 * Every other writable section here asks "may I write to this machine", which is the relay's
 * `CanWrite` and is true for a plain workspace member. Renaming is `CanManage` — the owner and the
 * workspace's managers. Reusing the writable gate would light the button up for a member and then
 * have the relay refuse them, which reads as a broken product rather than as a permission.
 *
 * It also fails **closed** while the access fetch is in flight, unlike the writable gate. See the
 * hook for why the asymmetry is deliberate.
 *
 * # The input follows the roster **unless the reader is typing**
 *
 * `workspace/GeneralSection` re-seeds on the workspace id alone, which protects in-progress typing
 * by never following a remote rename at all. That is not good enough here, because a rename now
 * arrives by push (`registry.machine.updated`): a field pinned to the name the page opened with
 * would let somebody press Rename and silently put back the name a colleague had just changed.
 *
 * So the seed is conditional on a dirty flag rather than on the dependency list. Clean field follows
 * the roster; dirty field is left alone; a successful write clears the flag, which is also what stops
 * a Reset from leaving the discarded text on screen beside "Renamed.". All three were found by an
 * independent review.
 */
export function GeneralSection({
  machineId,
  machineName,
}: {
  machineId: string;
  machineName: string;
}) {
  const t = useT();
  const controller = useController();
  const manageable = useMachineManageable(machineId);
  /* Per instance, for the reason `DefaultNameField` gives: two of these can be mounted at once. */
  const nameFieldId = useId();
  /*
    The roster row rather than the route's `machineName`, so the field and the helper line update
    when a rename lands — including one this reader just made, which comes back as a broadcast. The
    route's copy is a snapshot taken when the page opened and `route.ts` says so in as many words.
  */
  const machine = useSessionState((s) => s.machines.get(machineId));
  const current = machine?.name ?? machineName;
  /*
    Blank reads as absent, which is a defensive normalisation rather than a case the relay produces:
    it only ever sends the `name` column, and nothing writes an empty one.

    Handled **here** rather than by tightening `MachineInfo.defaultName` to `.min(1)`, and the
    difference is not cosmetic. `relay/registry.ts` drops a `MachineInfo` that fails to parse
    (`flatMap` -> `[]`) and silently discards a `RegistryEvent` that does -- so a stricter schema
    would turn an empty parenthetical in one helper line into a machine that vanishes from the
    roster. Raised by an independent review, which proposed the schema; the reader is the safe half.
  */
  const defaultName = machine?.defaultName === "" ? undefined : machine?.defaultName;
  const overridden = machine?.nameOverridden ?? false;
  /*
    Absent `defaultName` means "too old to rename" only once there is a row to have carried it. A
    machine whose roster entry has not arrived yet has said nothing either way, and calling that an
    old relay would greet every page open with the wrong sentence.
  */
  const relayKnowsRenames = machine === undefined || defaultName !== undefined;
  const access = useMachineAccessState(machineId);
  const blocked = renameBlock(access, manageable, relayKnowsRenames, useRelayOffline());
  const [rechecking, setRechecking] = useState(false);

  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  /** Has the reader edited the field since it was last seeded? See the header. */
  const dirty = useRef(false);
  /*
    Which submission is the live one.

    The page does not remount when the route moves to another machine, so without this a rename of
    machine A that resolves after the reader has moved to B would write A's outcome -- "Renamed.", or
    A's error -- onto B's section. The same guard `ProvidersSection` uses, for the same reason.
  */
  const generation = useRef(0);

  useEffect(() => {
    dirty.current = false;
    setName(current);
    setError(undefined);
    setSaved(false);
    generation.current += 1;
    // `current` is deliberately absent: this arm is the *machine* changing. The roster following is
    // the effect below, which is conditional rather than unconditional.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the machine changing, not its name, see above
  }, [machineId]);

  useEffect(() => {
    // Only when the reader has nothing at stake. A dirty field is theirs until they save or leave.
    if (!dirty.current) setName(current);
  }, [current]);

  const trimmed = name.trim();
  const changed = trimmed !== "" && trimmed !== current;

  const submit = useCallback(
    async (next: string | null) => {
      const mine = ++generation.current;
      setBusy(true);
      setError(undefined);
      setSaved(false);
      try {
        await controller.renameMachine(machineId, next);
        if (generation.current !== mine) return;
        // Clean again, so the roster's own answer seeds the field -- which is how a Reset stops
        // showing the text it just discarded, and how a rename settles on what the relay stored
        // rather than on what was typed.
        dirty.current = false;
        setName(next ?? current);
        setSaved(true);
      } catch (err: unknown) {
        if (generation.current !== mine) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generation.current === mine) setBusy(false);
      }
    },
    [controller, current, machineId],
  );

  return (
    <div className="grid gap-4">
      {/*
        The machine's own name first: it is what every workspace that has not renamed the machine is
        called, and what Reset below returns to. The workspace's override is the exception to it, so
        it reads second.
      */}
      {/*
        Keyed on the machine, so an identity change is a remount rather than a prop change. The local
        row's id moves once ("local" -> the daemon's real id), and a prop change would leave one render
        in which the field addressed the new id while still holding the previous read's CAS token;
        keying makes "the token belongs to the machine addressed" true by construction rather than by a
        generation guard that only catches up in an effect. Raised by an independent review.
      */}
      <DefaultNameField key={machineId} machineId={machineId} mayEdit={access === "local" || manageable} />

      <div className="flex flex-col gap-1">
        <Label htmlFor={nameFieldId} className="text-xs font-medium text-muted-foreground">
          {t("machine.settings.nameLabel")}
        </Label>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(trimmed);
          }}
        >
          <Input
            id={nameFieldId}
            aria-label={t("machine.settings.nameAria")}
            className="max-w-xs"
            value={name}
            disabled={blocked !== undefined || busy}
            onChange={(event) => {
              dirty.current = true;
              setName(event.target.value);
            }}
          />
          <Tooltip label={blocked === undefined ? undefined : t(blocked.key)}>
            <Button
              type="submit"
              variant="outline"
              aria-label={t("machine.settings.renameAria")}
              disabled={blocked !== undefined || busy || !changed}
            >
              {t("machine.settings.rename")}
            </Button>
          </Tooltip>
          {/*
            Shown only when there is an override to drop. A permanently visible Reset on a machine
            that is already following its default would be a control whose only effect is to say
            "nothing changed", and the helper line below already says which state you are in.
          */}
          {overridden ? (
            <Button
              type="button"
              variant="ghost"
              aria-label={t("machine.settings.resetNameAria")}
              disabled={blocked !== undefined || busy}
              onClick={() => void submit(null)}
            >
              {t("machine.settings.resetName")}
            </Button>
          ) : null}
        </form>
        <p className="text-xs text-muted-foreground">
          {defaultName === undefined
            // A relay too old to send `defaultName`, which is also one with no rename route. Say the
            // general rule rather than invent a default this build cannot know.
            ? t("machine.settings.nameHintUnknown")
            : overridden
              ? t("machine.settings.nameHintOverridden", { default: defaultName })
              : t("machine.settings.nameHintFollowing", { default: defaultName })}
        </p>
        {/*
          Said on the page, not only in the button's `title`.

          `MachineAccessNotice` cannot carry this one: it explains the machine's *permission*, which
          for the reader this line is for is `write` -- so it renders nothing, and they would be left
          with a greyed-out field and no reason at all. A disabled control with no addressee reads as
          a broken page rather than as a permission, which is the argument that notice itself makes.

          Which sentence it is comes from `renameBlock`, because "you may not" was being said in
          three states where nothing had refused anything.
        */}
        {blocked === undefined ? null : (
          <p role="status" className="text-xs text-muted-foreground">
            {t(blocked.key)}
          </p>
        )}
        {/*
          The way out of `unknown`, which is otherwise a lock with no key: the access fetch has no
          automatic retry by design, so the surface the missing answer inconveniences is the one that
          asks again. Same seam and same swallowed failure as `MachineAccessNotice`'s button -- a
          retry that fails again lands the reader back on the same sentence, which is the honest
          rendering rather than a second voice saying it.
        */}
        {blocked?.retry === true ? (
          <div>
            <Button
              variant="outline"
              size="sm"
              disabled={rechecking}
              onClick={() => {
                setRechecking(true);
                void controller.refreshMachineAccess().finally(() => { setRechecking(false); });
              }}
            >
              {t("machine.settings.accessRetry")}
            </Button>
          </div>
        ) : null}
        {error === undefined ? null : (
          <p role="alert" aria-label={t("machine.settings.renameErrorAria")} className="text-xs text-destructive">
            {error}
          </p>
        )}
        {saved && error === undefined ? (
          <p role="status" className="text-xs text-muted-foreground">
            {t("machine.settings.renameSaved")}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * **The machine's own name** — the default its daemon advertises to every relay it is bound to.
 *
 * Addressed at `machineId`, whichever machine that is: `machine.name.read` and `.write` are
 * answered by that machine's daemon, unconditionally over the local socket and for the owner over a
 * relay. `mayEdit` is the client's honest rendering of that rule, not its enforcement -- a daemon
 * still refuses a write this gets wrong, and the refusal is shown.
 *
 * # Clearing it does not rename anything back
 *
 * An unconfigured daemon advertises no name at all, which leaves every relay's stored name exactly
 * where it is. The alternative — treating "unset" as "advertise my hostname" — would rename every
 * machine that was enrolled with `cadre login --name` the moment its daemon was upgraded. The help
 * text says so, because a Clear that quietly means "stop steering" is otherwise indistinguishable
 * from one that means "undo".
 *
 * # Hidden when the daemon cannot answer
 *
 * A daemon too old to know the command times out, and the field simply never appears. Silence is
 * the right rendering: the setting genuinely does not exist on that daemon, and an enabled box that
 * saved nothing would be worse than no box. A *transient* failure is not hidden for ever: the read
 * is retried when the local daemon's state moves, which is the one signal that asking again is
 * worth it.
 */
function DefaultNameField({ machineId, mayEdit }: { machineId: string; mayEdit: boolean }) {
  const t = useT();
  const controller = useController();
  const daemon = useLocalDaemonControls();
  /*
    A per-instance id for the label, not a fixed one: the app dialog can render this box's General
    over a machine page that has its own mounted, and two `htmlFor`s naming one id would let a screen
    reader announce the wrong field. Raised by an independent review.
  */
  const fieldId = useId();

  const [value, setValue] = useState("");
  const [hostname, setHostname] = useState("");
  const [version, setVersion] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);
  const [loaded, setLoaded] = useState(false);
  /**
   * Which read or write is the live one -- the one that started last. A read that lands after a
   * daemon restart has re-issued it, or a save that resolves after the component is gone, must not
   * write its answer over the newer state. (The machine id itself cannot move under this component:
   * the parent keys it on `machineId`, so a different machine is a different instance.)
   */
  const generation = useRef(0);
  const daemonState = daemon.status?.state;
  const writeInFlight = useRef(false);

  useEffect(() => {
    const mine = ++generation.current;
    // Cleared first, so a stale value is never on screen while a re-read is in flight -- and so a
    // save cannot go out carrying a token the daemon has since moved past.
    setLoaded(false);
    setVersion(undefined);
    void controller
      .readMachineName(machineId)
      .then((snapshot) => {
        if (generation.current !== mine) return;
        setValue(snapshot.name ?? "");
        setHostname(snapshot.hostname);
        setVersion(snapshot.version);
        setLoaded(true);
      })
      .catch(() => undefined);
    return () => {
      generation.current += 1;
    };
  }, [controller, machineId, daemonState]);

  const save = useCallback(
    async (next: string | null) => {
      if (writeInFlight.current) return;
      writeInFlight.current = true;
      const mine = ++generation.current;
      setBusy(true);
      setError(undefined);
      setSaved(false);
      try {
        const snapshot = await controller.writeMachineName(machineId, next, version);
        if (generation.current !== mine) return;
        setValue(snapshot.name ?? "");
        setHostname(snapshot.hostname);
        // The token from the answer describes the state the answer describes, which is what lets a
        // second edit happen without a second read.
        setVersion(snapshot.version);
        setSaved(true);
      } catch (err: unknown) {
        if (generation.current !== mine) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        writeInFlight.current = false;
        setBusy(false);
      }
    },
    [controller, machineId, version],
  );

  if (!loaded) return null;

  const trimmed = value.trim();
  const locked = !mayEdit || busy;

  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={fieldId} className="text-xs font-medium text-muted-foreground">
        {t("machine.settings.defaultNameLabel")}
      </Label>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          // A cleared box is the clear, spelled as `null` on the wire: the daemon refuses `""`
          // rather than reading it as a reset, so the two intents stay different requests.
          void save(trimmed === "" ? null : trimmed);
        }}
      >
        <Input
          id={fieldId}
          aria-label={t("machine.settings.defaultNameAria")}
          className="max-w-xs"
          // The machine's own fallback, not this window's: on a remote box the reader's hostname
          // would be somebody else's entirely, and the daemon reports its own for that reason.
          placeholder={hostname}
          value={value}
          disabled={locked}
          onChange={(event) => setValue(event.target.value)}
        />
        <Tooltip label={mayEdit ? undefined : t("machine.settings.defaultNameDenied")}>
          <Button
            type="submit"
            variant="outline"
            aria-label={t("machine.settings.defaultNameSaveAria")}
            disabled={locked}
          >
            {t("machine.settings.defaultNameSave")}
          </Button>
        </Tooltip>
      </form>
      <span className="text-xs text-muted-foreground">{t("machine.settings.defaultNameHint")}</span>
      {/* Said on the page, not only in the button's `title` -- the same argument the rename makes. */}
      {mayEdit ? null : (
        <p role="status" className="text-xs text-muted-foreground">
          {t("machine.settings.defaultNameDenied")}
        </p>
      )}
      {error === undefined ? null : (
        <p role="alert" aria-label={t("machine.settings.defaultNameErrorAria")} className="text-xs text-destructive">
          {error}
        </p>
      )}
      {saved && error === undefined ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t("machine.settings.defaultNameSaved")}
        </p>
      ) : null}
    </div>
  );
}
