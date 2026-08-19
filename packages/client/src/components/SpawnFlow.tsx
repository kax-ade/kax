import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import type { OrgProjectNode, SpawnTargetMsg, Vendor } from "@cadre/protocol";
import type { SpawnPathOption } from "./session-list.js";
import { normalizePath } from "./machine-overview.js";
import { useMachineOwnership } from "./use-machine-ownership.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import { PathPicker } from "./PathPicker.js";
import { useT } from "../i18n/index.js";
import {
  SPAWN_UNAVAILABLE_NOTE_ID,
  SpawnModeChoice,
  UNSUPPORTED_NOTE_ID,
  VendorUnavailableNote,
  effectiveSpawnInterface,
  spawnModeArgs,
  terminalAvailability,
  vendorAvailability,
  type SpawnInterface,
} from "./SpawnModeChoice.js";

/**
 * ## Why there is no Permissions control here
 *
 * There was one: a select offering `prompt` / `allow`, sent as `args.permissionMode` on the two
 * checkout branches below. **Neither value exists.** `permissionMode` is passed through the daemon
 * untouched (`bindingFrom` keeps every key it does not own in `rest`) and spread into the Claude
 * SDK's `query` options, which turns it into `--permission-mode <value>` on the CLI's command line -
 * and that flag takes `default | acceptEdits | bypassPermissions | plan | dontAsk | auto`.
 *
 * So this did not silently fail to apply, which is what it looked like. Measured through the SDK the
 * adapter actually uses:
 *
 * ```
 * Claude Code process exited with code 1. stderr: error: option '--permission-mode <mode>'
 * argument 'prompt' is invalid. Allowed choices are acceptEdits, auto, bypassPermissions,
 * default, dontAsk, plan.
 * ```
 *
 * That killed a `claude` chat spawn into a relay checkout at startup - and only into a checkout,
 * because the local branch never sent the key, which is why nobody noticed. A `codex` spawn was
 * unharmed for the *other* reason this control was broken: nothing on that path ever reads the key.
 *
 * Removed rather than translated, because no honest translation exists across the three paths a
 * spawn from this dialog can take:
 *
 * - `claude` + `sdk`: what a reader means by `prompt` is what already happens, and neither the label
 *   nor the value was ever load-bearing. `ClaudeSession` sets `permissionMode: "default"` and hands
 *   the SDK a `canUseTool` callback, which is the Allow / Deny bar CADRE routes, escalates and shows
 *   to other viewers. Sending nothing leaves exactly that in place.
 * - `claude` + `pty`: `PtyArgs` reads `sessionId`, `resume`, `forkSession`, `transcriptPath`, the
 *   executable path, `cliArgs` and `rawUnknownLines`. `permissionMode` is not among them and maps to
 *   no CLI flag, so any value is dropped and the CLI's own configuration decides.
 * - `codex`: `CodexAppServerSession.init` sends `approvalPolicy: "on-request"` literally, on both the
 *   start and the resume path. Nothing a caller sends can move it.
 *
 * The one remaining value, `allow`, would have to become `bypassPermissions` - which the SDK
 * documents as requiring `allowDangerouslySkipPermissions: true` beside it, and which takes CADRE's
 * approval routing out of a session that other people may be watching. That is a product decision
 * with a spec (§8) behind it, not a select nobody can see the consequences of.
 *
 * None of this says the CLI's real permission modes are unusable - `acceptEdits` and `plan` are
 * perfectly deliverable. It says these two labels were not among them, and that a control offering
 * the real ones has to answer for `pty` and `codex` first.
 */
export function SpawnFlow({
  machineId,
  entryName,
  paths,
  orgProject,
  onClose,
  fetchImpl,
}: {
  /** The machine this spawn is aimed at - the row whose `+` was clicked. */
  machineId: string;
  /** What the project is called, for the title. Not a path: the path is chosen below. */
  entryName: string;
  /** Where a session could be started on that machine. May be empty for a virtual project. */
  paths: SpawnPathOption[];
  /** The org project, when this is a relay one. What makes a *new* path registrable. */
  orgProject?: OrgProjectNode;
  onClose: () => void;
  /** Test seam for the ownership probe; nothing else in the dialog makes a request. */
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const controller = useController();
  const [vendor, setVendor] = useState<Vendor>("claude");
  /**
   * Whether this session is born with a terminal (§7.1) - the choice `SpawnArgs.mode` accepted all
   * along and that no spawn surface offered, so every session was born `sdk` and reaching a terminal
   * cost a T1 restart. `chat` by default; `SpawnModeChoice` holds the reason.
   */
  const [spawnInterface, setSpawnInterface] = useState<SpawnInterface>("chat");
  const [runIn, setRunIn] = useState("worktree.new");
  const [browseOpen, setBrowseOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  /**
   * A path the picker returned that nothing has registered yet.
   *
   * Held beside `paths` rather than acted on immediately: the picker used to spawn the moment a
   * directory was chosen, so the vendor and the interface the dialog happened to be showing were sent
   * without the reader ever confirming them. It now becomes the selected option, and the writes
   * happen on Spawn with everything else on screen agreed to.
   */
  const [pending, setPending] = useState<SpawnPathOption | undefined>();
  const [selected, setSelected] = useState<string | undefined>(() => paths[0]?.path);

  const options = pending ? [...paths, pending] : paths;
  const chosen = options.find((option) => option.path === selected) ?? options[0];
  /**
   * Whether spawning would **register** the chosen path rather than use one already on record.
   *
   * A path with neither a daemon project nor a checkout is a path nothing knows about, which only the
   * picker produces; a published checkout whose machine never registered the directory has a
   * `checkout` and is not this. The distinction is what the ownership gate is about - adding a
   * directory to somebody else's machine - so it is asked here and re-asked at the write, not
   * inferred from a button being disabled at the time it was clicked.
   */
  const creatingPath = chosen !== undefined && chosen.project === undefined && chosen.checkout === undefined;
  /** The daemon's own record for the chosen path, when there is one. What carries vcs capabilities. */
  const project = chosen?.project;
  const worktrees = useSessionState(useShallow((s) => s.worktrees.get(project?.projectId ?? "") ?? []));
  const hasIsolation = project !== undefined && project.vcs.capabilities.isolation !== "none";
  /**
   * What the target machine says it can execute.
   *
   * The **row**, not its `adapters`: a refusal has to say which of three reasons it is, and the two
   * that separate a missing CLI from a missing `node-pty` live in `capabilities` and `unavailable`.
   * Selecting one field was how the control came to blame a native module for an uninstalled CLI.
   * `undefined` when that machine is not in the roster - which `SpawnModeChoice` reads as "not
   * advertised" and answers from its constant, never as "runs nothing".
   */
  const machine = useSessionState(useShallow((s) => s.machines.get(machineId)));
  const machineLabel = machine?.name ?? machineId;
  /**
   * Whether a path that does not exist yet can be created here.
   *
   * Two conditions, and both are decisions rather than conveniences. A **relay** project is the only
   * kind whose paths are chosen per session - a local project *is* a registered directory - and a
   * path may only be added on a machine this user **owns**, asked of the relay rather than assumed
   * from whichever machine this GUI happens to run on. On anybody else's machine the select above is
   * the whole offer.
   */
  const ownership = useMachineOwnership(machineId, orgProject !== undefined, fetchImpl);
  const canCreatePath = orgProject !== undefined && ownership === "own";
  /**
   * Whether the target machine can launch the **selected** vendor at all - the question every button
   * below sends a spawn without asking.
   *
   * `SpawnModeChoice` has asked it since #49, which is why the Terminal radio disables itself and a
   * note above states the reason in the daemon's own words. Spawn did not: it was gated on `busy`
   * alone, so the dialog said "This machine cannot run Claude at all - not in a terminal, and not in
   * a chat" and left the button that sends exactly that spawn enabled. Clicking it produced a
   * daemon refusal, which is the same answer several seconds later and with none of the words.
   *
   * Asked per vendor rather than per machine, because the vendor select above can move: a machine
   * with Codex and no Claude Code is a perfectly ordinary machine, and it is the *pair* that is
   * refused. The vendor select is deliberately left showing both - see the note on the button.
   */
  const availability = vendorAvailability(machine, vendor);
  const canSpawn = !busy && availability.available && chosen !== undefined && (!creatingPath || canCreatePath);
  /**
   * Whether the Interface note above has already said *why*, so the note at the button does not say
   * it again.
   *
   * True whenever `SpawnModeChoice` draws its `cli-missing` arm, which is where the daemon's whole
   * sentence goes. The first screenshot of this fix printed those five lines twice inside one small
   * dialog, which reads as a bug in the app rather than a fact about the machine.
   */
  const reasonShownAbove = terminalAvailability(machine, vendor).reason === "cli-missing";
  /**
   * What a disabled button is described by - **both** notes when the cause is in the other one.
   *
   * `aria-describedby` takes a list, and this is the case that needs one: the note at the button
   * carries the consequence and the note under Interface carries the daemon's sentence, so a reader
   * who follows only the button would hear that the spawn would be refused and nothing about the
   * install that would fix it. A sighted reader gets both by looking up; this is how a screen reader
   * gets the same, without the two paragraphs a single note would have to repeat.
   */
  const describedBy = availability.available
    ? undefined
    : reasonShownAbove
      ? `${SPAWN_UNAVAILABLE_NOTE_ID} ${UNSUPPORTED_NOTE_ID}`
      : SPAWN_UNAVAILABLE_NOTE_ID;

  function buildTarget(projectId: string): SpawnTargetMsg {
    if (!hasIsolation || !project) return { kind: "project", projectId };
    if (runIn === "worktree.new") {
      return project.defaultRef
        ? { kind: "worktree.new", projectId, base: project.defaultRef }
        : { kind: "worktree.new", projectId };
    }
    const [, worktreeId = ""] = runIn.split(":");
    return { kind: "worktree.existing", worktreeId };
  }

  /**
   * The mode half of `args`, spread into every branch below.
   *
   * `{}` for a chat session, so the two spawns that sent no mode before this control existed send
   * none now either - the default path is byte-identical. Derived at call time rather than held in
   * state: the vendor and the interface are two independent selects, and `spawnModeArgs` is what
   * reconciles a `terminal` choice with a vendor that has no PTY adapter.
   */
  function modeArgs(): Record<string, unknown> {
    return spawnModeArgs(vendor, spawnInterface, machine);
  }

  /**
   * One route to a session, for all three states the Path control can be in.
   *
   * A path the daemon already holds spawns **synchronously**, exactly as it always did: nothing is
   * awaited before `spawnTo`, so nothing can move in between. The other two register what is missing
   * first - a checkout whose machine never registered the directory needs a daemon project, and a
   * path the picker just returned needs that and the org checkout record. These were two functions
   * and had begun to diverge; the writes are the same writes in the same order, so this is one.
   *
   * `availability.available` is re-asked here rather than trusted from the button. Between the click
   * and this line the roster can move - a machine going offline and coming back, a
   * `daemon.info.result` landing on a row that had said nothing yet - and this route *writes* before
   * it spawns: a daemon project and a checkout, neither of which is undone by the refusal that would
   * follow.
   */
  async function spawn() {
    if (!chosen || !availability.available) return;
    // Re-asked for the same reason `availability` is: the picker outlives the click that opened it,
    // and the answer this button rests on can move while it is open - a context switched, an
    // ownership probe resolving to somebody else's machine. Registering a directory is the one write
    // here that ownership gates, so it is refused at the write rather than only at the control.
    if (creatingPath && !canCreatePath) return;
    const orgProjectId = orgProject?.projectId ?? chosen.checkout?.projectId;
    // `?? undefined`: a checkout's `daemonProjectId` is nullable on the wire, and `null` here would
    // read as "already registered" and skip the write that registers it.
    let projectId = chosen.project?.projectId ?? chosen.checkout?.daemonProjectId ?? undefined;
    let checkoutId = chosen.checkout?.checkoutId;
    const args = () => ({
      ...(checkoutId !== undefined && orgProjectId !== undefined ? { checkoutId, orgProjectId } : {}),
      ...modeArgs(),
    });

    if (projectId !== undefined && (checkoutId !== undefined || orgProject === undefined)) {
      // Attribute the session to the target machine so it groups under the right machine instead of
      // falling into MachineOverview's "Unknown machine" bucket (§4.2.3).
      controller.spawnTo(buildTarget(projectId), vendor, args(), machineId);
      onClose();
      return;
    }

    setBusy(true);
    setError(undefined);
    try {
      if (projectId === undefined) {
        projectId = (await controller.addDaemonProject(machineId, chosen.path)).projectId;
      }
      if (orgProject && checkoutId === undefined) {
        checkoutId = (
          await controller.createCheckout(orgProject.projectId, {
            machineId,
            path: chosen.path,
            daemonProjectId: projectId,
          })
        ).checkoutId;
      }
      controller.spawnTo(buildTarget(projectId), vendor, args(), machineId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  /*
    The Path control is drawn for every relay project, even with a single option, because *which*
    directory a session runs in is the thing this dialog exists to decide there - the project is a
    name, and the path belongs to the session. A local project is one registered directory and has
    nothing to choose, so it renders exactly as it did before.
  */
  const showPaths = orgProject !== undefined || options.length > 1;

  return (
    <>
      <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
        <DialogContent showCloseButton={false} className="max-w-sm">
          <DialogHeader><DialogTitle className="text-sm">Spawn in {entryName}</DialogTitle></DialogHeader>
          <div className="flex flex-col gap-2 text-sm">
            {showPaths ? (
              <>
                <Label className="text-xs">{t("spawn.spawnFlow.pathOnMachine", { machine: machineLabel })}</Label>
                <Select value={chosen?.path ?? ""} onValueChange={setSelected} disabled={options.length === 0}>
                  <SelectTrigger aria-label={t("spawn.spawnFlow.pathAria")}><SelectValue placeholder={t("spawn.spawnFlow.pathPlaceholder")} /></SelectTrigger>
                  <SelectContent>
                    {options.map((option) => (
                      <SelectItem key={option.path} value={option.path}>{option.path}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            ) : null}
            {/*
              Stated rather than left to an absent control, for the reason the vendor select gives
              below: a reader who cannot start a session here needs to know which of the two reasons
              it is. "Nothing is checked out on this machine" is theirs to fix on a machine they own,
              and the owner's to fix on any other.
            */}
            {options.length === 0 ? (
              <p className="text-[10px] text-muted-foreground">
                {canCreatePath
                  ? `Nothing is checked out on ${machineLabel} yet - choose a directory with "New path" below.`
                  : ownership === "pending"
                    ? `Checking whether ${machineLabel} is yours...`
                    : `${entryName} is not checked out on ${machineLabel}, and only that machine's owner can add a path there.`}
              </p>
            ) : null}
            <Label className="text-xs">{t("spawn.spawnFlow.vendorLabel")}</Label>
            <Select value={vendor} onValueChange={(v) => setVendor(v as Vendor)}>
              <SelectTrigger aria-label={t("spawn.spawnFlow.vendorAria")}><SelectValue /></SelectTrigger>
              <SelectContent>
                {/* The `Vendor` ids as they travel on the wire - proper nouns, and the value the
                    spawn is sent with. Neither is translated. */}
                <SelectItem value="claude">claude</SelectItem>
                <SelectItem value="codex">codex</SelectItem>
              </SelectContent>
            </Select>
            {/*
              Directly under Vendor because it qualifies it: the choice is only offered for a vendor
              that has a PTY adapter. What each interface costs - including that a terminal runs on
              the CLI's own approval configuration rather than CADRE's - is stated by
              `SpawnModeChoice`, where the choice is made and the only place a reader would look.
            */}
            <Label className="text-xs">{t("spawn.spawnFlow.interfaceLabel")}</Label>
            <SpawnModeChoice
              vendor={vendor}
              machine={machine}
              value={effectiveSpawnInterface(vendor, spawnInterface, machine)}
              onChange={setSpawnInterface}
            />
            {/*
              Offered only for a path whose daemon project is in hand: `capabilities` come from that
              record, so a checkout the machine has not reported cannot be asked whether it can hold a
              worktree. That spawn registers the directory and runs in it directly.
            */}
            {hasIsolation && project ? (
              <>
                <Label className="text-xs">{t("spawn.spawnFlow.runInLabel")}</Label>
                <Select value={runIn} onValueChange={setRunIn}>
                  <SelectTrigger aria-label={t("spawn.spawnFlow.runInAria")}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="worktree.new">
                      {t("spawn.spawnFlow.newWorktree", {
                        refKind: project.vcs.refKind,
                        base: project.defaultRef ?? t("spawn.spawnFlow.defaultRef"),
                      })}
                    </SelectItem>
                    {/*
                      Two renderings rather than a key with an optional tail: a worktree that is not
                      primary shows its ref and nothing else, so there is no sentence to translate.
                    */}
                    {worktrees.map((w) => (
                      <SelectItem key={w.worktreeId} value={`worktree.existing:${w.worktreeId}`}>
                        {w.isPrimary ? t("spawn.spawnFlow.worktreePrimary", { ref: w.ref }) : w.ref}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            ) : null}
            {canCreatePath ? (
              /*
                Disabled by the same answer as Spawn, because it leads to the same writes: what this
                picker returns registers a daemon project and a checkout when Spawn is pressed, and a
                machine that cannot run the selected vendor would refuse afterwards.
              */
              <Button
                variant="outline"
                disabled={busy || !availability.available}
                {...(describedBy === undefined ? {} : { "aria-describedby": describedBy })}
                onClick={() => setBrowseOpen(true)}
              >
                {t("spawn.spawnFlow.newPath")}
              </Button>
            ) : null}
            {error ? <p className="text-[10px] text-destructive">{error}</p> : null}
            {/*
              The reason the button below is dead, next to the button rather than only three rows up.

              Rendered here even when the interface note already says it - which it does for `claude`
              on a machine with no CLI, and *not* for `codex`, whose interface note is the vendor
              sentence about terminals and says nothing about whether this machine can run it. So the
              case with no other explanation on screen is exactly the one a reader hits after
              switching vendor, and a note that appeared only for the other vendor would be missing
              precisely where it was needed.
            */}
            {availability.available ? null : (
              <VendorUnavailableNote
                vendor={vendor}
                machineName={machine?.name}
                detail={availability.detail}
                reasonShownAbove={reasonShownAbove}
              />
            )}
            {/*
              The button used to name the size ("Spawn in a terminal at 120 x 36") because the size
              was fixed for the session's life and this was the last chance to notice it. There is no
              size to name any more - the terminal fits the pane it opens in - so it says what it
              opens instead.

              **The vendor select above still offers both vendors, deliberately.** Filtering it to
              `capabilities` would answer "why can I not spawn Codex here?" by removing Codex, and a
              control that is simply absent for a reason nobody states is indistinguishable from one
              that is broken - the same argument `SpawnModeChoice` makes for keeping the Terminal
              radio visible and disabled. It would also mis-fire on silence: `capabilities` is `[]`
              for a daemon older than the probe and for the local row until `daemon.info.result`
              lands, so a filtered select would briefly offer nothing at all on a perfectly healthy
              machine. Offered, refused, and explained beats vanished.
            */}
            <Button
              disabled={!canSpawn}
              {...(describedBy === undefined ? {} : { "aria-describedby": describedBy })}
              onClick={() => void spawn()}
            >
              {effectiveSpawnInterface(vendor, spawnInterface, machine) === "terminal"
                ? t("spawn.spawnFlow.spawnTerminalCta")
                : t("spawn.spawnFlow.spawnCta")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {/*
        Unmounted the moment the target stops being able to run the vendor, not merely opened from a
        button that is disabled by then. The picker outlives the click that opened it and what it
        returns leads to two writes, so a roster update arriving while it is open (a machine
        reconnecting, a `daemon.info.result` landing on a row that had said nothing) would otherwise
        leave a live route to them. The note explaining it is already on the dialog behind this.
      */}
      {browseOpen && canCreatePath && availability.available ? (
        <PathPicker
          machineId={machineId}
          select="directory"
          initialPath={chosen?.path}
          onSelect={(path) => {
            /*
              A directory the select already lists is *selected*, not added a second time. Browsing to
              a path that is already checked out here is an ordinary way to arrive at it, and pending
              it anyway put two items with the same value in the select - so the option the reader
              then picked was the registered one while the dialog believed it was holding a new path.
            */
            const held = paths.find((option) => normalizePath(option.path) === normalizePath(path));
            setPending(held ? undefined : { path });
            setSelected(held?.path ?? path);
            setBrowseOpen(false);
          }}
          onCancel={() => setBrowseOpen(false)}
        />
      ) : null}
    </>
  );
}
