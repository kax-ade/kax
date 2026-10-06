/**
 * Settings › Connection › Node runtime: which Node.js the local daemon runs plugin services with.
 *
 * The provider executable format: source choices, a custom path form opened by its choice,
 * and the resolved runtime underneath. Nothing downloads without the click -- see
 * `crates/cadred/src/node_runtime.rs`.
 *
 * Renders nothing where there is no local daemon to ask, exactly as `DefaultMachineName` does and
 * for the same reason: the setting belongs to *this box's* daemon, and a web build or a relay-only
 * window has none.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { NodeRuntimeSource } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useLocalDaemonControls } from "../../daemon/context.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { useLocalMachineId } from "../../store/localMachine.js";
import { useMachineManageable } from "../MachinePermissionIcon.js";
import type { MachineNodeSnapshot } from "../../store/controller.js";
import { PathPicker } from "../PathPicker.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { EYEBROW, SECTION_LABEL } from "../ui/typography.js";
import { cn } from "../../lib/utils.js";
import { bundledAction, nodeSourceStates, selectedNodeSource, type NodeSource } from "./nodeSource.js";

/** How the "In use" line names where the running Node came from. */
const SOURCE_LABEL_KEYS = {
  configured: "settings.connection.nodeSourceConfigured",
  system: "settings.connection.nodeSourceSystem",
  managed: "settings.connection.nodeSourceManaged",
} as const satisfies Record<NodeRuntimeSource, MessageKey>;

/** The three rows' names and one-line explanations. See `nodeSource.ts` for what each one means. */
const SOURCE_TITLE_KEYS = {
  system: "settings.connection.nodeSystemTitle",
  custom: "settings.connection.nodeCustomTitle",
  bundled: "settings.connection.nodeBundledTitle",
} as const satisfies Record<NodeSource, MessageKey>;

const SOURCE_HINT_KEYS = {
  system: "settings.connection.nodeSystemHint",
  custom: "settings.connection.nodeCustomHint",
  bundled: "settings.connection.nodeBundledHint",
} as const satisfies Record<NodeSource, MessageKey>;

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
  const deniedId = useId();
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
  /** Whether the file explorer is open over this page. */
  const [browsing, setBrowsing] = useState(false);
  /**
   * The source a click has asked for, while its write is still in the air.
   *
   * Only for the *display*: the write carries the value, and `snapshot` remains the truth. Without
   * it the radio re-rendered the previous row as checked until the round trip finished, which on a
   * machine reached over the relay reads as the click having done nothing. Raised by an independent
   * review.
   */
  const [pending, setPending] = useState<NodeSource | undefined>(undefined);
  const [editingPath, setEditingPath] = useState(false);
  /**
   * **This machine's** path rules, for deciding whether a configured path *is* the managed one.
   *
   * Off the roster row rather than the reader's platform, and for `session-list`'s reason: a Windows
   * daemon's `C:\...` and `c:\...` are one file while a Linux daemon's `/a` and `/A` are two, and
   * this page renders for a machine the reader is not sitting at. Absent, `samePath` infers it from
   * the path itself.
   */
  const pathStyle = useSessionState((s) => (machineId === undefined ? undefined : s.machines.get(machineId)?.pathStyle));
  const [busy, setBusy] = useState<"save" | "install" | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<"saved" | "downloaded" | undefined>(undefined);
  /** Which read, write or install is the live one -- see `DefaultMachineName` for why it moves. */
  const generation = useRef(0);
  // A broadcast reread can supersede adoption without superseding mutation cleanup.
  const mutationGeneration = useRef(0);
  /*
    Re-read when the *local* daemon restarts -- but only for this box's own runtime. A remote
    machine's daemon is not this one, and including its state here made every local status
    transition unmount the section (the effect clears the snapshot first) and ask the remote machine
    again for a value its own daemon had not moved.
  */
  const daemonState = remote ? undefined : daemon.status?.state;

  const adopt = useCallback((next: MachineNodeSnapshot) => {
    setSnapshot(next);
    /*
      The Custom box holds a **custom** path, so it is filled from `configured` only when that path
      is one (see `selectedNodeSource`). Under a Bundled selection the configured path is the
      downloaded binary, and prefilling the box with it presented CADRE's own file as something the
      reader had typed — and left a Save that would rewrite the same value.
    */
    const configured = next.resolution.configured;
    const custom = configured !== null && selectedNodeSource(next.resolution, pathStyle) === "custom";
    setPath(custom ? configured.path : "");
  }, [pathStyle]);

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
      if (machineId === undefined) return false;
      const mine = ++generation.current;
      const mutation = ++mutationGeneration.current;
      setBusy(kind);
      setError(undefined);
      setNotice(undefined);
      try {
        const next = await ask();
        if (generation.current !== mine) return false;
        adopt(next);
        setEditingPath(false);
        setNotice(done);
        return true;
      } catch (err: unknown) {
        if (generation.current !== mine) return false;
        setError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        if (mutationGeneration.current === mutation) setBusy(undefined);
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
  /** The row the reader clicked while its write is in the air, else what the machine holds. */
  const storedSource = selectedNodeSource(resolution, pathStyle);
  const selected = pending ?? (editingPath ? "custom" : storedSource);
  const states = nodeSourceStates(resolution, pathStyle);
  const bundled = bundledAction(resolution);
  const runtimeStatus = resolution.node
    ? t("settings.connection.nodeUsing", { source: t(SOURCE_LABEL_KEYS[resolution.node.source]), version: resolution.node.version, path: resolution.node.path })
    : t("settings.connection.nodeNotFound");

  /**
   * Move the machine to a source.
   *
   * Three writes of one field, which is the whole of §D6: there is no mode on the wire, so
   * "choose System" is `null`, "choose Bundled" is the managed binary's own path — clearing could
   * never reach it, because the daemon resolves configured before system before managed — and
   * "choose Custom" is whatever is in the box.
   *
   * Custom with an empty box writes nothing: the daemon refuses `""`, and silently turning that into
   * a *clear* would move the reader to System while the Custom radio stayed filled.
   */
  const choose = (next: NodeSource) => {
    if (locked) return;
    if (next !== "custom" && next === storedSource) {
      setEditingPath(false);
      setPath("");
      setError(undefined);
      setNotice(undefined);
      return;
    }
    /** What to write for this row, or `undefined` when the row cannot be committed from here. */
    const value = (): string | null | undefined => {
      if (next === "system") return null;
      if (next === "bundled") return resolution.managed?.path;
      return trimmed === "" ? undefined : trimmed;
    };
    const path = value();
    if (path === undefined) return;
    /*
      **Show the row the reader clicked, immediately.**

      `selected` is derived from `snapshot`, which does not move until the write and its answer come
      back — so between the click and the response React re-rendered the *previous* row as checked
      while the group sat disabled.

      Cleared on settle rather than on success: `run` adopts the new snapshot when the write lands,
      so clearing is a no-op there, and after a failure it snaps the selection back to what the
      machine actually holds — beside the error `run` has already put on screen.
    */
    setPending(next);
    void run("save", () => controller.writeMachineNode(machineId, path, snapshot.version), "saved")
      .finally(() => setPending(undefined));
  };

  return (
    <div className="flex min-w-0 flex-col gap-4 text-sm" data-testid="node-runtime-settings">
      <div className="flex flex-col">
        <span className="text-xs text-muted-foreground">{t("settings.connection.nodeHint")}</span>
      </div>
      {/* Why every control below is disabled, for a reader who may look at this machine but not
          manage it -- the same sentence the machine's other owner-only settings give. */}
      {!mayChange ? (
        <p id={deniedId} className="text-xs text-muted-foreground">
          {t("settings.connection.nodeManageDenied")}
        </p>
      ) : null}

      <section className="flex min-w-0 flex-col gap-2">
        <h4 className={SECTION_LABEL}>{t("machine.providers.executable.heading")}</h4>
        {/*
          The three sources, as a radiogroup — the shape `ProvidersSection` gives its three auth modes,
          and for its reasons: every row is always shown, and one that cannot be chosen is *disabled
          with the reason on it* rather than hidden. A choice present on one machine and absent on the
          next reads as a bug; a row that says why says strictly more.
        */}
        <div
          role="radiogroup"
          aria-label={t("settings.connection.nodeSourceAria")}
          aria-describedby={mayChange ? undefined : deniedId}
          className="flex flex-col gap-1"
        >
          <p className={EYEBROW}>{t("machine.providers.executable.methodHeading")}</p>
          {states.map((state) => {
            const here = state.source === selected;
            return (
              <div key={state.source} data-node-source={state.source} className="flex flex-col gap-1">
                <label className="flex items-start gap-2 text-xs">
                  <input
                    type="radio"
                    className="mt-0.5"
                    name="node-source"
                    value={state.source}
                    checked={here}
                    disabled={locked || !state.selectable}
                    onChange={() => {
                      // Naming a custom path opens a draft, just like the provider Path method.
                      if (state.source === "custom") return setEditingPath(true);
                      choose(state.source);
                    }}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="font-medium">{t(SOURCE_TITLE_KEYS[state.source])}</span>
                    <span className="text-xs text-muted-foreground">{t(SOURCE_HINT_KEYS[state.source])}</span>
                    {/* What this row would supply, or the machine's own words for why it supplies
                        nothing. Never both, and never a sentence composed here. */}
                    {state.located !== null ? (
                      <span className="break-all text-xs text-muted-foreground">
                        {t("settings.connection.nodeSourceFound", {
                          version: state.located.version,
                          path: state.located.path,
                        })}
                      </span>
                    ) : state.reason !== undefined ? (
                      <span className="break-all text-xs text-destructive">{state.reason}</span>
                    ) : state.source === "bundled" ? (
                      <span className="text-xs text-muted-foreground">
                        {t("settings.connection.nodeBundledAbsent", { version: resolution.managedVersion })}
                      </span>
                    ) : null}
                  </span>
                </label>

                {/* The controls belong to their row rather than to the page, so a reader never has to
                    work out which source a button applies to. */}
                {state.source === "custom" && (storedSource === "custom" || editingPath) ? (
                  <form
                    className="flex flex-wrap items-center gap-2 pl-5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      choose("custom");
                    }}
                  >
                    <Input
                      id="settings-node-path"
                      aria-label={t("settings.connection.nodePathAria")}
                      placeholder={t("settings.connection.nodePathPlaceholder")}
                      value={path}
                      disabled={locked}
                      className="h-8 min-w-0 basis-32 flex-1 font-mono text-xs md:text-xs"
                      onChange={(event) => setPath(event.target.value)}
                    />
                    {/*
                      The file explorer the request asked for. `PathPicker` browses **the machine**
                      over the protocol rather than the host, which is why it is the only route that
                      also works for a machine reached over the relay — and the webview is granted no
                      filesystem permission at all.
                    */}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={t("settings.connection.nodeBrowseAria")}
                      disabled={locked}
                      onClick={() => setBrowsing(true)}
                    >
                      {t("settings.connection.nodeBrowse")}
                    </Button>
                    <Button
                      type="submit"
                      variant="outline"
                      size="sm"
                      aria-label={t("settings.connection.nodePathSaveAria")}
                      disabled={locked || trimmed === "" || (storedSource === "custom" && trimmed === resolution.configured?.path && !editingPath)}
                    >
                      {t("settings.connection.nodePathSave")}
                    </Button>
                  </form>
                ) : null}

                {/* Offered when there is nothing installed, **and** when what is installed is not the
                    version CADRE now ships — see `bundledAction`. Gating it on "nothing installed"
                    alone took away the only route to a newer bundled Node once an older one was on
                    disk, which the old page kept by accident. Raised by an independent review. */}
                {state.source === "bundled" && bundled !== null ? (
                  <div className="pl-5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-auto min-h-8 max-w-full whitespace-normal text-left"
                      aria-label={t("settings.connection.nodeDownloadAria")}
                      disabled={locked || installing}
                      onClick={() => void run("install", () => controller.installMachineNode(machineId), "downloaded")}
                    >
                      {installing
                        ? t("settings.connection.nodeDownloading", { version: resolution.managedVersion })
                        : t(
                            bundled === "update"
                              ? "settings.connection.nodeUpdate"
                              : "settings.connection.nodeDownload",
                            { version: resolution.managedVersion },
                          )}
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {/* The resolved runtime can differ from the selected source after a rejected custom path. */}
        <div
          role="status"
          aria-label={runtimeStatus}
          className={cn("flex min-w-0 flex-col gap-0.5 rounded-md px-3 py-2 text-xs", resolution.node ? "bg-accent" : "bg-destructive/10 text-destructive")}
          data-testid="node-runtime-status"
        >
          {resolution.node ? (
            <>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <span className="min-w-0 flex-1 break-all font-mono" title={resolution.node.path}>{resolution.node.path}</span>
                <span className="shrink-0 text-2xs text-muted-foreground">{t("machine.providers.executable.version", { version: resolution.node.version })}</span>
              </div>
              <p className="text-muted-foreground">{t("settings.connection.nodeResolvedSource", { source: t(SOURCE_LABEL_KEYS[resolution.node.source]) })}</p>
            </>
          ) : runtimeStatus}
        </div>
      </section>

      {error === undefined ? null : (
        <p role="alert" aria-label={t("settings.connection.nodeErrorAria")} className="text-xs text-destructive">
          {error}
        </p>
      )}
      {notice !== undefined && error === undefined ? (
        <p role="status" className="text-xs text-muted-foreground">
          {notice === "saved"
            ? t("settings.connection.nodeSaved")
            : t("settings.connection.nodeDownloaded", { version: resolution.managed?.version ?? resolution.managedVersion })}
        </p>
      ) : null}

      {browsing && machineId !== undefined ? (
        <PathPicker
          machineId={machineId}
          select="file"
          {...(trimmed === "" ? {} : { initialPath: trimmed })}
          onSelect={(chosen) => {
            setBrowsing(false);
            /*
              The chosen file lands in the field and **is not saved by itself**. Browsing is picking a
              candidate; committing it is the Save beside the box — the same separation the field has
              always had for a typed path, and the reason a mis-click cannot change which Node this
              machine runs.
            */
            setPath(chosen);
          }}
          onCancel={() => setBrowsing(false)}
        />
      ) : null}
    </div>
  );
}
