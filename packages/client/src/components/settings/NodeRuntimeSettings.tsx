/**
 * Settings › Connection › Node runtime: which Node.js the local daemon runs plugin services with.
 *
 * Three things, in the order a reader with a problem needs them: what the daemon *is* using (or
 * that it found nothing, and what it saw at each place it looked), a path field to name one
 * explicitly, and a Download button for the runtime CADRE can install into its own state
 * directory. Nothing downloads without the click -- see `crates/cadred/src/node_runtime.rs`.
 *
 * Renders nothing where there is no local daemon to ask, exactly as `DefaultMachineName` does and
 * for the same reason: the setting belongs to *this box's* daemon, and a web build or a relay-only
 * window has none.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { NodeRuntimeSource } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useLocalDaemonControls } from "../../daemon/context.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import { useMachineManageable } from "../MachinePermissionIcon.js";
import type { MachineNodeSnapshot } from "../../store/controller.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";

const SOURCE_LABEL_KEYS = {
  configured: "settings.connection.nodeSourceConfigured",
  system: "settings.connection.nodeSourceSystem",
  managed: "settings.connection.nodeSourceManaged",
} as const satisfies Record<NodeRuntimeSource, MessageKey>;

/**
 * @param forMachine The machine whose runtime this is about. Absent, this box's -- Settings › This
 *   machine › Node.js, where it needs a local daemon to talk to. Given, that machine's, as its
 *   Machine Settings page mounts it: the daemon over there answers `machine.node.*` under this
 *   viewer's share role, so the controls are offered only to a viewer who may manage the machine.
 * @param standalone Whether this *is* the page rather than one section of one.
 *
 *   It decides what the three "nothing to show" paths below do. As a **section** they render
 *   nothing, which is right: the reader is looking at a page with other content on it, and a
 *   paragraph explaining an absent setting would be noise. As a **page** the same `null` is a rail
 *   entry that opens onto a header and a close button — an apparently broken destination, which is
 *   what an independent review found the moment Node.js stopped being a section (design 2026-09-06
 *   §3).
 *
 *   The alternative was to hide the rail entry, and it is the worse one for `ProvidersSection`'s
 *   reason: an entry present on one machine and absent on the next reads as a bug, where one that
 *   is present and says why says strictly more.
 */
export function NodeRuntimeSettings({
  machineId: forMachine,
  standalone = false,
}: { machineId?: string; standalone?: boolean } = {}) {
  const t = useT();
  const controller = useController();
  const daemon = useLocalDaemonControls();
  const localMachineId = useLocalMachineId();
  const machineId = forMachine ?? localMachineId;
  const remote = forMachine !== undefined && forMachine !== localMachineId;
  const manageable = useMachineManageable(machineId ?? "");

  /**
   * The resolution as the store holds it -- written by every `machine.node.result` the controller
   * hears, including another window's broadcast after *its* install or write. The snapshot below is
   * this window's own (it carries the CAS token the store does not), so when the row moves under it
   * the section reads again rather than showing a runtime that is no longer the daemon's.
   */
  const rowResolution = useSessionState((s) => (machineId ? s.machines.get(machineId)?.nodeRuntime : undefined));
  const [snapshot, setSnapshot] = useState<MachineNodeSnapshot | undefined>(undefined);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState<"save" | "install" | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<"saved" | "downloaded" | undefined>(undefined);
  /** Which read, write or install is the live one -- see `DefaultMachineName` for why it moves. */
  const generation = useRef(0);
  /*
    Re-read when the *local* daemon restarts -- but only for this box's own runtime. A remote
    machine's daemon is not this one, and including its state here made every local status
    transition unmount the section (the effect clears the snapshot first) and ask the remote machine
    again for a value its own daemon had not moved.
  */
  const daemonState = remote ? undefined : daemon.status?.state;

  const adopt = useCallback((next: MachineNodeSnapshot) => {
    setSnapshot(next);
    setPath(next.resolution.configured?.path ?? "");
  }, []);

  useEffect(() => {
    if (machineId === undefined) return;
    const mine = ++generation.current;
    setSnapshot(undefined);
    void controller
      .readMachineNode(machineId)
      .then((next) => {
        if (generation.current !== mine) return;
        adopt(next);
      })
      // A daemon too old to answer times out and the section never appears -- the setting does not
      // exist there. A transient failure is retried on the next daemon state change, as above.
      .catch(() => undefined);
    return () => {
      generation.current += 1;
    };
  }, [controller, machineId, daemonState, adopt]);

  useEffect(() => {
    if (machineId === undefined || snapshot === undefined || rowResolution === undefined) return;
    if (JSON.stringify(rowResolution) === JSON.stringify(snapshot.resolution)) return;
    const mine = ++generation.current;
    void controller
      .readMachineNode(machineId)
      .then((next) => {
        if (generation.current !== mine) return;
        adopt(next);
      })
      .catch(() => undefined);
  }, [controller, machineId, rowResolution, snapshot, adopt]);

  const run = useCallback(
    async (kind: "save" | "install", ask: () => Promise<MachineNodeSnapshot>, done: "saved" | "downloaded") => {
      if (machineId === undefined) return;
      const mine = ++generation.current;
      setBusy(kind);
      setError(undefined);
      setNotice(undefined);
      try {
        const next = await ask();
        if (generation.current !== mine) return;
        adopt(next);
        setNotice(done);
      } catch (err: unknown) {
        if (generation.current !== mine) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generation.current === mine) setBusy(undefined);
      }
    },
    [machineId, adopt],
  );

  /*
    The three paths with nothing to show, and what a *page* says instead of nothing. See the
    `standalone` parameter: the conditions are not duplicated anywhere, which is the whole reason
    this lives here rather than in a wrapper the caller writes.

    They are told apart because they are different facts. "No engine on this box" is durable and
    names a prerequisite; "not answered yet" lasts one round trip and must not be dressed up as a
    refusal — the same distinction the setup checklist draws between a stopped daemon and a probe in
    flight.
  */
  const nothingToShow = (reason: "unavailable" | "checking") =>
    standalone ? (
      <div className="flex flex-col gap-2 text-sm" data-testid="node-runtime-settings">
        <p className="text-xs text-muted-foreground">{t("settings.connection.nodeHint")}</p>
        <p role="status" className="text-xs text-muted-foreground">
          {t(reason === "unavailable" ? "settings.connection.nodeNoEngine" : "settings.connection.nodeChecking")}
        </p>
      </div>
    ) : null;

  // This box's runtime is configured through its local daemon; without one there is nothing to ask.
  // Checked before the snapshot, so a machine that can never answer says so rather than "checking…"
  // for ever.
  if (!remote && !daemon.available) return nothingToShow("unavailable");
  if (machineId === undefined || snapshot === undefined) return nothingToShow("checking");

  const { resolution } = snapshot;
  const trimmed = path.trim();
  const installing = busy === "install" || snapshot.installing;
  // Writes and the install are the machine owner's (the daemon refuses anyone else); on a remote
  // machine the relay's manage verdict is the honest UI for that, and this box is always its own.
  const mayChange = remote ? manageable : true;
  const locked = busy !== undefined || !mayChange;

  return (
    <div className="flex flex-col gap-2" data-testid="node-runtime-settings">
      <Label htmlFor="settings-node-path" className="text-xs font-medium text-muted-foreground">
        {t("settings.connection.node")}
      </Label>
      <span className="text-[10px] text-muted-foreground">{t("settings.connection.nodeHint")}</span>

      {/* What a service will run on, or that nothing will -- one line, then the evidence. */}
      <p role="status" className="text-xs" data-testid="node-runtime-status">
        {resolution.node
          ? t("settings.connection.nodeUsing", {
              source: t(SOURCE_LABEL_KEYS[resolution.node.source]),
              version: resolution.node.version,
              path: resolution.node.path,
            })
          : <span className="text-destructive">{t("settings.connection.nodeNotFound")}</span>}
      </p>
      <ul className="flex flex-col gap-0.5 text-[10px] text-muted-foreground">
        {resolution.configured && resolution.configured.error !== null ? (
          <li className="text-destructive">
            {t("settings.connection.nodeConfiguredBroken", { path: resolution.configured.path, error: resolution.configured.error })}
          </li>
        ) : null}
        {resolution.systemError !== null ? <li>{t("settings.connection.nodeSystemDetail", { detail: resolution.systemError })}</li> : null}
        {resolution.managed && resolution.node?.source !== "managed" ? (
          <li>{t("settings.connection.nodeManagedInstalled", { version: resolution.managed.version, path: resolution.managed.path })}</li>
        ) : null}
      </ul>

      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          // A cleared box is the clear, spelled `null` on the wire -- the daemon refuses `""`.
          void run("save", () => controller.writeMachineNode(machineId, trimmed === "" ? null : trimmed, snapshot.version), "saved");
        }}
      >
        <Input
          id="settings-node-path"
          aria-label={t("settings.connection.nodePathAria")}
          placeholder={t("settings.connection.nodePathPlaceholder")}
          value={path}
          disabled={locked}
          onChange={(event) => setPath(event.target.value)}
        />
        <Button type="submit" variant="outline" aria-label={t("settings.connection.nodePathSaveAria")} disabled={locked}>
          {t("settings.connection.nodePathSave")}
        </Button>
        {resolution.configured ? (
          <Button
            type="button"
            variant="ghost"
            aria-label={t("settings.connection.nodePathClearAria")}
            disabled={locked}
            onClick={() => void run("save", () => controller.writeMachineNode(machineId, null, snapshot.version), "saved")}
          >
            {t("settings.connection.nodePathClear")}
          </Button>
        ) : null}
      </form>

      {/* The download, offered whenever the managed runtime is not what is running: with nothing
          found it is the fix, with a system Node it is a spare. Never offered while one is running. */}
      {resolution.node?.source === "managed" ? null : (
        <div>
          <Button
            type="button"
            variant="outline"
            aria-label={t("settings.connection.nodeDownloadAria")}
            disabled={locked || installing}
            onClick={() => void run("install", () => controller.installMachineNode(machineId), "downloaded")}
          >
            {installing
              ? t("settings.connection.nodeDownloading", { version: resolution.managedVersion })
              : t("settings.connection.nodeDownload", { version: resolution.managedVersion })}
          </Button>
        </div>
      )}

      {error === undefined ? null : (
        <p aria-label={t("settings.connection.nodeErrorAria")} className="text-xs text-destructive">
          {error}
        </p>
      )}
      {notice !== undefined && error === undefined ? (
        <p role="status" className="text-[10px] text-muted-foreground">
          {notice === "saved"
            ? t("settings.connection.nodeSaved")
            : t("settings.connection.nodeDownloaded", { version: resolution.managed?.version ?? resolution.managedVersion })}
        </p>
      ) : null}
    </div>
  );
}
