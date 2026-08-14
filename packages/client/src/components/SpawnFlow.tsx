import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import type { OrgCheckoutInfo, OrgProjectNode, ProjectInfo, SpawnTargetMsg, Vendor } from "@cadre/protocol";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import { PathPicker } from "./PathPicker.js";
import {
  SpawnModeChoice,
  effectiveSpawnInterface,
  spawnModeArgs,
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
    if (!orgProject) return;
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
          <DialogHeader><DialogTitle className="text-sm">Spawn in {project.name}</DialogTitle></DialogHeader>
          <div className="flex flex-col gap-2 text-sm">
            <Label className="text-xs">Vendor</Label>
            <Select value={vendor} onValueChange={(v) => setVendor(v as Vendor)}>
              <SelectTrigger aria-label="vendor"><SelectValue /></SelectTrigger>
              <SelectContent>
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
            <Label className="text-xs">Interface</Label>
            <SpawnModeChoice
              vendor={vendor}
              machine={machine}
              value={effectiveSpawnInterface(vendor, spawnInterface, machine)}
              onChange={setSpawnInterface}
            />
            {hasIsolation ? (
              <>
                <Label className="text-xs">Run in</Label>
                <Select value={runIn} onValueChange={setRunIn}>
                  <SelectTrigger aria-label="run in"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="worktree.new">new {project.vcs.refKind} from {project.defaultRef ?? "default"}</SelectItem>
                    {worktrees.map((w) => (
                      <SelectItem key={w.worktreeId} value={`worktree.existing:${w.worktreeId}`}>
                        {w.ref}{w.isPrimary ? " (primary)" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            ) : null}
            {orgProject ? (
              <Button variant="outline" disabled={busy} onClick={() => setBrowseOpen(true)}>
                Browse new path...
              </Button>
            ) : null}
            {error ? <p className="text-[10px] text-destructive">{error}</p> : null}
            {/*
              The button used to name the size ("Spawn in a terminal at 120 x 36") because the size
              was fixed for the session's life and this was the last chance to notice it. There is no
              size to name any more - the terminal fits the pane it opens in - so it says what it
              opens instead.
            */}
            <Button disabled={busy} onClick={spawnCurrent}>
              {effectiveSpawnInterface(vendor, spawnInterface, machine) === "terminal"
                ? "Spawn in a terminal"
                : "Spawn"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {browseOpen ? (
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
