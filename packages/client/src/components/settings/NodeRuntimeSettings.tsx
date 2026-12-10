/**
 * Settings › Connection › Node runtime: which Node.js the local daemon runs plugin services with.
 *
 * The provider executable format: source choices, a custom path editor when selected,
 * and the resolved runtime above. Nothing downloads without the click -- see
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
import { BrowsePath } from "../BrowsePath.js";
import { Button } from "../ui/button.js";
import { SECTION_LABEL } from "../ui/typography.js";
import { ConfigurationChoice } from "./ConfigurationChoice.js";
import { ExecutablePathEditor } from "./ExecutablePathEditor.js";
import { ItemGroup } from "../ui/item.js";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";
import { bundledAction, nodeSourceStates, samePath, selectedNodeSource, type NodeSource } from "./nodeSource.js";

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
  const [readError, setReadError] = useState<string | undefined>(undefined);
  const [readAttempt, setReadAttempt] = useState(0);
  const [notice, setNotice] = useState<"downloaded" | undefined>(undefined);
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
      reader had typed. Otherwise the field starts with the detected system path when selected.
    */
    const configured = next.resolution.configured;
    const custom = configured !== null && selectedNodeSource(next.resolution, pathStyle) === "custom";
    setPath(custom ? configured.path : next.resolution.system?.path ?? "");
  }, [pathStyle]);

  useEffect(() => {
    if (machineId === undefined) return;
    const mine = ++generation.current;
    setSnapshot(undefined);
    setReadError(undefined);
    void controller
      .readMachineNode(machineId)
      .then((next) => {
        if (generation.current !== mine) return;
        setReadError(undefined);
        adopt(next);
      })
      .catch((err: unknown) => {
        if (generation.current !== mine) return;
        setReadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      generation.current += 1;
    };
  }, [controller, machineId, daemonState, adopt, readAttempt]);

  useEffect(() => {
    // The mutation's result settles the draft and carries the fresh CAS token. Its broadcast
    // must not supersede that result with a reread while the mutation is still in flight.
    if (busy !== undefined) return;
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
  }, [controller, machineId, rowResolution, snapshot, adopt, busy]);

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
        setNotice(done === "downloaded" ? "downloaded" : undefined);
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
  if (machineId !== undefined && snapshot === undefined && readError !== undefined) {
    return (
      <div className="flex flex-col items-start gap-2 text-sm" data-testid="node-runtime-settings">
        {standalone ? <p className="text-xs text-muted-foreground">{t("settings.connection.nodeHint")}</p> : null}
        <p role="alert" className="text-xs text-destructive">
          {t("settings.connection.nodeReadFailed", { message: readError })}
        </p>
        <Button type="button" size="xs" variant="outline" onClick={() => setReadAttempt((n) => n + 1)}>
          {t("settings.connection.nodeRetry")}
        </Button>
      </div>
    );
  }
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
  const configuredMatches = resolution.configured !== null && samePath(trimmed, resolution.configured.path, pathStyle);
  const knownPath = [resolution.node, resolution.system, resolution.managed]
    .find((node) => node !== null && samePath(trimmed, node.path, pathStyle));
  const node = selected === "custom"
    ? configuredMatches
      ? resolution.configured?.version ? { path: trimmed, version: resolution.configured.version, source: "configured" as const } : null
      : knownPath ? { ...knownPath, source: "configured" as const } : null
    : selected === "bundled" ? resolution.managed : resolution.node;
  const uncheckedPath = selected === "custom" && !configuredMatches && !knownPath && error === undefined;
  const nodeTooOld = Number(node?.version.split(".")[0]) < resolution.minimumMajor;
  const bundled = bundledAction(resolution);
  const runtimeStatus = uncheckedPath ? t("settings.quickSetup.runtimeUnchecked") : node
    ? t("settings.connection.nodeUsing", { source: t(SOURCE_LABEL_KEYS[node.source]), version: node.version, path: node.path })
    : t(selected === "custom" ? "settings.quickSetup.runtimeUnavailable" : "settings.connection.nodeNotFound");
  const diagnostics = error !== undefined ? [error]
    : notice !== undefined ? [t("settings.connection.nodeDownloaded", { version: resolution.managed?.version ?? resolution.managedVersion })]
    : [
      ...(nodeTooOld ? [t("settings.quickSetup.runtimeTooOld", { current: node?.version ?? "", minimum: resolution.minimumMajor })] : []),
      ...states.flatMap((state) => state.reason && (state.source !== "custom" || configuredMatches) ? [state.reason] : []),
    ];
  if (diagnostics.length === 0 && !node && !uncheckedPath) diagnostics.push(runtimeStatus);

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
      setPath(resolution.system?.path ?? "");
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
      {/* Why every control below is disabled, for a reader who may look at this machine but not
          manage it -- the same sentence the machine's other owner-only settings give. */}
      {!mayChange ? (
        <p id={deniedId} className="text-xs text-muted-foreground">
          {t("settings.connection.nodeManageDenied")}
        </p>
      ) : null}

      {/* Reserve the same space for diagnostics so errors and downloads cannot shift the choices. */}
      <div role="status" aria-label={runtimeStatus} className="flex min-w-0 flex-col gap-2 text-xs" data-testid="node-runtime-status">
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 leading-4 [&>dt]:h-4 [&>dd]:h-4 [&>dd]:truncate">
          <dt className="text-muted-foreground">{t("settings.quickSetup.runtimeStatus")}</dt><dd>{t(uncheckedPath ? "settings.quickSetup.runtimeUnchecked" : node ? "settings.quickSetup.available" : "settings.quickSetup.runtimeUnavailable")}</dd>
          <dt className="text-muted-foreground">{t("settings.quickSetup.version")}</dt><dd className="font-mono">{node?.version ?? "—"}</dd>
          <dt className="text-muted-foreground">{t("settings.quickSetup.executable")}</dt><dd className="break-all font-mono">{(selected === "custom" ? trimmed : node?.path) || "—"}</dd>
        </dl>
        <div className="h-8 min-w-0" data-testid="node-runtime-diagnostics">
          <Tooltip label={diagnostics.join(" ") || undefined} anchorClassName="block min-w-0">
            <p role={error !== undefined ? "alert" : undefined} aria-label={error !== undefined ? t("settings.connection.nodeErrorAria") : undefined}
              className={`line-clamp-2 break-words leading-4 ${notice !== undefined && error === undefined ? "text-muted-foreground" : nodeTooOld ? "text-warn" : "text-destructive"}`}>
              {diagnostics.map((message, i) => <span key={i}>{message}{i < diagnostics.length - 1 ? " " : ""}</span>)}
            </p>
          </Tooltip>
        </div>
      </div>

      <section className="flex min-w-0 flex-col gap-2">
        <h4 className={SECTION_LABEL}>{t("machine.providers.executable.heading")}</h4>
        {/*
          The three sources, as a radiogroup — the shape `ProvidersSection` gives its three auth modes,
          and for its reasons: every row is always shown, and one that cannot be chosen is *disabled
          with the reason on it* rather than hidden. A choice present on one machine and absent on the
          next reads as a bug; a row that says why says strictly more.
        */}
        <ItemGroup
          role="radiogroup"
          aria-label={t("settings.connection.nodeSourceAria")}
          aria-describedby={mayChange ? undefined : deniedId}
          className="gap-1"
        >
          {states.map((state) => {
            const here = state.source === selected;
            return (
              <div key={state.source} data-node-source={state.source}>
                <ConfigurationChoice
                    name="node-source"
                    value={state.source}
                    title={t(SOURCE_TITLE_KEYS[state.source])}
                    titleHint={t(SOURCE_HINT_KEYS[state.source])}
                    detail={state.located ? <FilePathTooltip label={state.located.path} anchorClassName="block min-w-0"><span className="block truncate font-mono">{`v${state.located.version} · ${state.located.path}`}</span></FilePathTooltip> : <span className="font-mono">{state.source === "bundled" ? `v${resolution.managedVersion} · —` : "—"}</span>}
                    checked={here}
                    disabled={locked || !state.selectable}
                    onChange={() => {
                      // Selecting Path opens a draft without writing to the machine.
                      if (state.source === "custom") {
                        setPath((current) => current || resolution.system?.path || "");
                        setEditingPath(true);
                        setError(undefined);
                        setNotice(undefined);
                        return;
                      }
                      choose(state.source);
                    }}
                    editor={state.source === "custom" ? (
                      <ExecutablePathEditor
                        version={configuredMatches ? resolution.configured?.version ?? undefined : knownPath?.version}
                        path={path}
                        disabled={locked}
                        pathLabel={t("settings.connection.nodePathAria")}
                        placeholder={t("settings.connection.nodePathPlaceholder")}
                        browseLabel={t("settings.connection.nodeBrowseAria")}
                        browseTitle={t("settings.connection.nodeBrowse")}
                        onChange={(value) => {
                          setPath(value);
                          setEditingPath(true);
                          setError(undefined);
                          setNotice(undefined);
                        }}
                        onCommit={() => {
                          setEditingPath(true);
                          choose("custom");
                        }}
                        onBrowse={() => setBrowsing(true)}
                      />
                    ) : undefined}
                    action={state.source === "bundled" && bundled !== null ? <Button
                      type="button" variant="outline" size="sm"
                      aria-label={t("settings.connection.nodeDownloadAria")}
                      disabled={locked || installing}
                      onClick={() => void run("install", () => controller.installMachineNode(machineId), "downloaded")}
                    >{t(installing ? "settings.connection.nodeDownloadingCompact" : bundled === "update" ? "settings.connection.nodeUpdateCompact" : "settings.connection.nodeDownloadCompact")}</Button> : undefined}
                />
              </div>
            );
          })}
        </ItemGroup>

      </section>

      {browsing && machineId !== undefined ? (
        <BrowsePath
          machineId={machineId}
          select="file"
          {...(trimmed === "" ? {} : { initialPath: trimmed })}
          onSelect={(chosen) => {
            setBrowsing(false);
            /*
              The chosen file lands in the field and **is not saved by itself**. Browsing is picking a
              candidate; pressing Enter commits it, just like a typed path.
            */
            setPath(chosen);
            setEditingPath(true);
            setError(undefined);
            setNotice(undefined);
          }}
          onCancel={() => setBrowsing(false)}
        />
      ) : null}
    </div>
  );
}
