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
  effectiveSpawnInterfaceFor,
  spawnModeArgs,
  type SpawnInterface,
} from "./SpawnModeChoice.js";
import { DEFAULT_TERMINAL_SIZE, sizeLabel, type TerminalSize } from "./terminalSize.js";

type PermissionMode = "prompt" | "allow";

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
  const [vendor, setVendor] = useState<Vendor>("claude");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("prompt");
  /**
   * Whether this session is born with a terminal (§7.1) - the choice `SpawnArgs.mode` accepted all
   * along and that no spawn surface offered, so every session was born `sdk` and reaching a terminal
   * cost a T1 restart. `chat` by default; `SpawnModeChoice` holds the reason.
   */
  const [spawnInterface, setSpawnInterface] = useState<SpawnInterface>("chat");
  const [terminalSize, setTerminalSize] = useState<TerminalSize>(DEFAULT_TERMINAL_SIZE);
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
    return spawnModeArgs(vendor, spawnInterface, terminalSize);
  }

  function spawnCurrent() {
    if (checkout) {
      controller.spawnTo(
        buildTarget(),
        vendor,
        { permissionMode, checkoutId: checkout.checkoutId, orgProjectId: checkout.projectId, ...modeArgs() },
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
    const machineId = checkout?.machineId ?? project.machineId;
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
        { permissionMode, checkoutId: nextCheckout.checkoutId, orgProjectId: orgProject.projectId, ...modeArgs() },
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
            <Label className="text-xs">Permissions</Label>
            <Select value={permissionMode} onValueChange={(v) => setPermissionMode(v as PermissionMode)}>
              <SelectTrigger aria-label="permissions"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="prompt">prompt</SelectItem>
                <SelectItem value="allow">allow</SelectItem>
              </SelectContent>
            </Select>
            {/*
              Directly under Vendor and Permissions because it qualifies both: the choice is only
              offered for a vendor that has a PTY adapter, and choosing a terminal makes the
              Permissions select above **inert** - `PtyArgs` never reads `permissionMode` and it maps to
              no CLI flag, so the TUI runs on the CLI's own settings. `SpawnModeChoice` says that where
              the choice is made, which is the only place a reader would look.
            */}
            <Label className="text-xs">Interface</Label>
            <SpawnModeChoice
              vendors={[vendor]}
              value={effectiveSpawnInterfaceFor([vendor], spawnInterface)}
              size={terminalSize}
              onChange={setSpawnInterface}
              onSize={setTerminalSize}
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
              The button names the size when a terminal was asked for, the way the rebind dialog's does.
              A single "Spawn" would be the last chance to notice that the pane about to open is a
              120x36 terminal fixed for the session's life, and would be silent about it.
            */}
            <Button disabled={busy} onClick={spawnCurrent}>
              {effectiveSpawnInterface(vendor, spawnInterface) === "terminal"
                ? `Spawn in a terminal at ${sizeLabel(terminalSize)}`
                : "Spawn"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {browseOpen ? (
        <PathPicker
          machineId={checkout?.machineId ?? project.machineId}
          select="directory"
          initialPath={checkout?.path ?? project.path}
          onSelect={(path) => void addCheckoutAndSpawn(path)}
          onCancel={() => setBrowseOpen(false)}
        />
      ) : null}
    </>
  );
}
