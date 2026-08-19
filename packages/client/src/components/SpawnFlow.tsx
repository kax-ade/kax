import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import type { OrgCheckoutInfo, OrgProjectNode, ProjectInfo, SpawnTargetMsg, Vendor } from "@cadre/protocol";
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
  project,
  checkout,
  orgProject,
  onClose,
}: {
  project: ProjectInfo;
  checkout?: OrgCheckoutInfo;
  orgProject?: OrgProjectNode;
  onClose: () => void;
}) {
  const t = useT();
  const controller = useController();
  const worktrees = useSessionState(useShallow((s) => s.worktrees.get(project.projectId) ?? []));
  const hasIsolation = project.vcs.capabilities.isolation !== "none";
  /**
   * The machine this spawn is aimed at, and what it says it can execute.
   *
   * The same id every branch below sends the spawn to, so the control cannot offer a mode the target
   * has not advertised. `undefined` when that machine is not in the roster - which `SpawnModeChoice`
   * reads as "not advertised" and answers from its constant, never as "runs nothing".
   *
   * The **row**, not its `adapters`: a refusal has to say which of three reasons it is, and the two
   * that separate a missing CLI from a missing `node-pty` live in `capabilities` and `unavailable`.
   * Selecting one field was how the control came to blame a native module for an uninstalled CLI.
   */
  const targetMachineId = checkout?.machineId ?? project.machineId;
  const machine = useSessionState(useShallow((s) => s.machines.get(targetMachineId)));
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
  const canSpawn = !busy && availability.available;
  /**
   * Whether the Interface note above has already said *why*, so the note at the button does not say
   * it again.
   *
   * True whenever `SpawnModeChoice` draws its `cli-missing` arm, which is where the daemon's whole
   * sentence goes. The first screenshot of this fix printed those five lines twice inside one small
   * dialog, which reads as a bug in the app rather than a fact about the machine.
   *
   * **It used to be false for `codex` and is now true for every vendor**, and that followed the
   * `terminalAvailability` precedence rather than being decided here: `cli-missing` was reachable only
   * for a terminal-capable vendor, so `codex`'s interface note was the vendor sentence about terminals
   * and said nothing about whether the machine had the CLI - and the reader who got there by switching
   * the select needed the full reason at the button. With D9 gating `pty` for everyone, the vendor arm
   * stopped diagnosing machines at all and `cli-missing` was ungated, so both vendors now say it in
   * the same place. Derived from the same call the note is drawn from, which is what keeps the two in
   * step through a change like that one.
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

  function daemonProjectId(): string {
    return checkout?.daemonProjectId ?? project.projectId;
  }

  function buildTarget(): SpawnTargetMsg {
    const projectId = daemonProjectId();
    if (!hasIsolation) return { kind: "project", projectId };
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

  function spawnCurrent() {
    if (checkout) {
      controller.spawnTo(
        buildTarget(),
        vendor,
        { checkoutId: checkout.checkoutId, orgProjectId: checkout.projectId, ...modeArgs() },
        checkout.machineId,
      );
    } else {
      // Attribute the session to the project's machine so it groups under the right machine
      // instead of falling into MachineOverview's "Unknown machine" bucket (§4.2.3).
      controller.spawnTo(buildTarget(), vendor, { ...modeArgs() }, project.machineId);
    }
    onClose();
  }

  async function addCheckoutAndSpawn(path: string) {
    /*
      Re-asked here, not only on the button that opens the picker. Between the click and the Select
      the roster can move - a machine going offline and coming back, a `daemon.info.result` landing
      on a row that had said nothing yet - and this path *writes* before it spawns: a daemon project
      and a checkout, neither of which is undone by the refusal that follows. The picker is unmounted
      on the same condition below, so this is the guard for the frame in between.
    */
    if (!orgProject || !availability.available) {
      setBrowseOpen(false);
      return;
    }
    const machineId = targetMachineId;
    setBusy(true);
    setError(undefined);
    try {
      const daemonProject = await controller.addDaemonProject(machineId, path);
      const nextCheckout = await controller.createCheckout(orgProject.projectId, {
        machineId,
        path,
        daemonProjectId: daemonProject.projectId,
      });
      controller.spawnTo(
        { kind: "project", projectId: daemonProject.projectId },
        vendor,
        { checkoutId: nextCheckout.checkoutId, orgProjectId: orgProject.projectId, ...modeArgs() },
        machineId,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setBrowseOpen(false);
    }
  }

  return (
    <>
      <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
        <DialogContent showCloseButton={false} className="max-w-sm">
          <DialogHeader><DialogTitle className="text-sm">{t("spawn.spawnFlow.title", { name: project.name })}</DialogTitle></DialogHeader>
          <div className="flex flex-col gap-2 text-sm">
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
            {hasIsolation ? (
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
            {orgProject ? (
              /*
                Disabled by the same answer, because this button spawns too - it registers a daemon
                project and a checkout on the way, and then calls `spawnTo` with the vendor the
                select above is showing. Left enabled it would be the same refusal, reached after
                two writes that cannot be taken back.
              */
              <Button
                variant="outline"
                disabled={!canSpawn}
                {...(describedBy === undefined ? {} : { "aria-describedby": describedBy })}
                onClick={() => setBrowseOpen(true)}
              >
                {t("spawn.spawnFlow.browseNewPath")}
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
              onClick={spawnCurrent}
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
        button that is disabled by then. The picker outlives the click that opened it, and the Select
        inside it registers a daemon project and a checkout before it spawns - so a roster update
        arriving while it is open (a machine reconnecting, a `daemon.info.result` landing on a row
        that had said nothing) would otherwise leave a live path to two writes and a refusal. The
        note explaining it is already on the dialog behind this.
      */}
      {browseOpen && availability.available ? (
        <PathPicker
          machineId={targetMachineId}
          select="directory"
          initialPath={checkout?.path ?? project.path}
          onSelect={(path) => void addCheckoutAndSpawn(path)}
          onCancel={() => setBrowseOpen(false)}
        />
      ) : null}
    </>
  );
}
