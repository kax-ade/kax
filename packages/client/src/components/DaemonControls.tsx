/**
 * The daemon capability the bundled-daemon spec adds to the app (10.1), in the two places a user
 * meets it:
 *
 * - {@link DaemonActions} renders into `DaemonUnavailable`'s reserved `actions` seam (local-mode-ux
 *   4.6.3). That component owns layout and copy for the *connection* failure and changes not at
 *   all; capability lives here, in the caller.
 * - {@link LocalDaemonSettings} is the surface for a daemon that is *up* - origin, versions, Stop,
 *   Restart - which the error panel by construction never shows.
 *
 * Neither writes copy for a failure. `message` and `hint` come from the engine and are rendered
 * verbatim (10.1: this app never parses them). What is decided here is only what may be *offered*:
 * Start only for "nothing is listening" (7.7), Stop only for a daemon this session started (D3),
 * and Restart under that same stop rule - it is a stop plus a start, so it inherits its gate.
 */

import type { ReactElement, ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { DAEMON_NODE_VERSION_NONE } from "@cadre/protocol";
import { useLocalDaemonControls } from "../daemon/context.js";
import { t, useT } from "../i18n/index.js";
import {
  canOfferStart,
  canOfferRestart,
  canOfferStop,
  daemonOriginNote,
  engineBuildSkew,
  protocolSkew,
  skewNote,
} from "../daemon/status.js";
import { APP_BUILD, type BuildStamp } from "../platform/buildVersion.js";
import type { LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonStatus } from "../platform/localDaemon.js";
import { Button } from "./ui/button.js";
import { Label } from "./ui/label.js";
import { Switch } from "./ui/switch.js";

function isStarting(daemon: LocalDaemonControls): boolean {
  return daemon.busy === "start" || daemon.busy === "restart" || daemon.status?.state === "starting";
}

function StartButton({ daemon, size }: { daemon: LocalDaemonControls; size?: "sm" }): ReactElement {
  const tr = useT();
  const starting = isStarting(daemon);
  return (
    <Button
      type="button"
      aria-label={tr("connection.daemonControls.startAria")}
      aria-busy={starting}
      disabled={starting}
      onClick={daemon.start}
      {...(size === undefined ? {} : { size })}
    >
      {starting ? <Loader2 className="animate-spin" aria-hidden /> : null}
      {starting ? tr("connection.daemonControls.starting") : tr("connection.daemonControls.start")}
    </Button>
  );
}

function StopButton({ daemon, size }: { daemon: LocalDaemonControls; size?: "sm" }): ReactElement {
  const tr = useT();
  return (
    <Button
      type="button"
      variant="outline"
      aria-label={tr("connection.daemonControls.stopAria")}
      aria-busy={daemon.busy === "stop"}
      disabled={daemon.busy !== null}
      onClick={daemon.stop}
      {...(size === undefined ? {} : { size })}
    >
      {daemon.busy === "stop" ? tr("connection.daemonControls.stopping") : tr("connection.daemonControls.stop")}
    </Button>
  );
}

function RestartButton({ daemon, size }: { daemon: LocalDaemonControls; size?: "sm" }): ReactElement {
  const tr = useT();
  return (
    <Button
      type="button"
      variant="outline"
      aria-label={tr("connection.daemonControls.restartAria")}
      aria-busy={daemon.busy === "restart"}
      disabled={daemon.busy !== null}
      onClick={daemon.restart}
      {...(size === undefined ? {} : { size })}
    >
      {daemon.busy === "restart" ? tr("connection.daemonControls.restarting") : tr("connection.daemonControls.restart")}
    </Button>
  );
}

/** 8.3: the tail inline, plus the affordances for the whole file. Never a stack trace (8.4). */
function LogTail({ lines }: { lines: string[] }): ReactElement {
  const tr = useT();
  return (
    // The height is load-bearing: 8px of top padding plus nine whole 16px (`leading-4`) lines, so a
    // tail longer than the box scrolls without ever ending on a half-clipped line.
    <pre
      aria-label={tr("connection.daemonControls.logTailAria")}
      className="mt-2 max-h-[152px] overflow-auto whitespace-pre-wrap break-all rounded-md bg-accent px-3 py-2 font-mono text-xs leading-4 text-muted-foreground"
    >
      {lines.join("\n")}
    </pre>
  );
}

function FailureDetails({ error, lines }: { error: NonNullable<DaemonStatus["error"]>; lines: string[] | null }): ReactElement {
  const tr = useT();
  return (
    <div aria-label={tr("connection.daemonControls.failureAria")} className="w-full">
      <p className="break-words text-sm text-destructive">{error.message}</p>
      {error.hint !== undefined && error.hint.length > 0 ? (
        <p className="mt-1 text-xs text-muted-foreground">{error.hint}</p>
      ) : null}
      {lines !== null && lines.length > 0 ? <LogTail lines={lines} /> : null}
    </div>
  );
}

function Note({ label, children, tone = "muted" }: { label: string; children: ReactNode; tone?: "muted" | "warning" }): ReactElement {
  return (
    <p
      aria-label={label}
      className={`w-full text-xs ${tone === "warning" ? "text-foreground" : "text-muted-foreground"}`}
    >
      {children}
    </p>
  );
}

/**
 * The `actions` seam of `DaemonUnavailable`. Rendered inside that panel's button row, so the
 * controls sit beside Retry and any explanatory block takes a full-width line under it.
 *
 * `onOpenSettings` is 7.7's "change the daemon URL/port" action: the only sanctioned answer to a
 * port held by something that is not a CADRE daemon, alongside Retry. Starting is never offered
 * there.
 */
export function DaemonActions({ onOpenSettings }: { onOpenSettings?: () => void } = {}): ReactElement | null {
  const tr = useT();
  const daemon = useLocalDaemonControls();
  if (!daemon.available) return null;

  const status = daemon.status;
  const failure = status?.state === "failed" ? status.error : undefined;
  const tail = daemon.logLines ?? failure?.logTail ?? null;
  const canReveal = status?.info?.logFile !== undefined || daemon.paths !== null;
  const origin = daemonOriginNote(status);
  const skew = protocolSkew(status);

  return (
    <>
      {canOfferStart(status) || isStarting(daemon) ? <StartButton daemon={daemon} /> : null}
      {canOfferStop(status) ? <StopButton daemon={daemon} /> : null}
      {/* Wherever Stop is, and under the same D3 rule: a restart is a stop the app is allowed to
          make followed by a start. It used to need a version skew as well, which made the button
          reachable only from a mismatched daemon - skew is *one* reason to restart, not the only
          one (a wedged daemon, a changed setting), so the ordinary case had no control at all. */}
      {canOfferRestart(status) ? <RestartButton daemon={daemon} /> : null}
      {failure?.kind === "port-in-use" && onOpenSettings !== undefined ? (
        <Button type="button" variant="outline" aria-label={tr("connection.daemonControls.changePortAria")} onClick={onOpenSettings}>
          {tr("connection.daemonControls.changePort")}
        </Button>
      ) : null}
      {failure !== undefined && canReveal ? (
        <Button type="button" variant="outline" aria-label={tr("connection.daemonControls.openLogFolderAria")} onClick={daemon.revealLog}>
          {tr("connection.daemonControls.openLogFolder")}
        </Button>
      ) : null}
      {/* Only where a log exists to read: a start that never reached the engine wrote none. */}
      {failure?.logTail !== undefined && daemon.logLines === null ? (
        <Button type="button" variant="outline" aria-label={tr("connection.daemonControls.showFullLogAria")} onClick={daemon.loadLogs}>
          {tr("connection.daemonControls.showFullLog")}
        </Button>
      ) : null}

      {status === null ? (
        <Note label={tr("connection.daemonControls.probeAria")}>{tr("connection.daemonControls.probing")}</Note>
      ) : null}
      {failure !== undefined ? <FailureDetails error={failure} lines={tail} /> : null}
      {origin !== null ? <Note label={tr("connection.daemonControls.originAria")} tone="warning">{origin}</Note> : null}
      {skew !== undefined ? (
        <Note label={tr("connection.daemonControls.skewAria")} tone="warning">{skewNote(skew)}</Note>
      ) : null}
      {daemon.actionError !== null ? (
        <p role="alert" aria-label={tr("connection.daemonControls.actionErrorAria")} className="w-full text-xs text-destructive">{daemon.actionError}</p>
      ) : null}
    </>
  );
}

/**
 * What to say under the mirror switch, given what the file says and what the daemon is doing.
 *
 * Pure and exported for the same reason `relayOnlyStatus` is: every case here is about a
 * *disagreement between a setting and a process*, and that is the part worth testing directly.
 *
 * The rule it exists to hold: `mirror.enabled` is read once, when a daemon boots, so a click changes
 * a file and nothing else. Saying "mirroring is off" the moment the switch moves would be a claim
 * about a running process that is still watching `~/.claude/projects`. Every sentence below is
 * scoped to a daemon - this one, or the next one - and the pending pair name the remedy.
 */
export function mirrorStatus(
  enabled: boolean,
  pending: boolean,
  running: boolean,
  /**
   * Whether this app session started the daemon that is running - the engine's `canStop`, which is
   * the only thing that still answers that question now that Stop is offered for any daemon.
   *
   * It is what separates a sentence about a *process* from a sentence about a *file*. For a daemon
   * this app started, the value it booted with is known: this app started it, with no `--no-mirror`
   * on argv, from this same file. For any other daemon it is not - `cadre up --no-mirror` beats the
   * file and nothing in `daemon.info` reports which won - so the copy drops to what is known.
   */
  ours: boolean,
): { message: string; pending: boolean } {
  // Nothing running comes first, and before `pending`: "Restart it to apply" with no daemon to
  // restart is an instruction the reader cannot follow, whatever else is true.
  if (!running) {
    return {
      message: enabled
        ? t("connection.daemonControls.mirrorNextOn")
        : t("connection.daemonControls.mirrorNextOff"),
      pending,
    };
  }
  if (!ours) {
    // Two whole sentences rather than one with an interpolated "on"/"off": the word the switch is
    // saved as is the subject of the sentence, and a language that inflects around it cannot be
    // served by a hole punched in the middle of an English one.
    return {
      message: enabled
        ? t("connection.daemonControls.mirrorForeignOn")
        : t("connection.daemonControls.mirrorForeignOff"),
      pending,
    };
  }
  if (pending) {
    return {
      message: enabled
        ? t("connection.daemonControls.mirrorPendingOn")
        : t("connection.daemonControls.mirrorPendingOff"),
      pending: true,
    };
  }
  return {
    message: enabled
      ? t("connection.daemonControls.mirrorLiveOn")
      : t("connection.daemonControls.mirrorLiveOff"),
    pending: false,
  };
}

/**
 * Mirroring, in the one place it can honestly be offered: beside the daemon it takes effect on, and
 * above the Restart button that applies it.
 *
 * Renders nothing until the setting has been read - `null` means "not read yet", and a switch drawn
 * off over an unknown value is worse than no switch.
 */
function MirrorSwitch({ daemon }: { daemon: LocalDaemonControls }): ReactElement | null {
  const tr = useT();
  const setting = daemon.mirror;
  if (setting === null) return null;
  const status = mirrorStatus(
    setting.enabled,
    daemon.mirrorPending,
    daemon.status?.state === "running",
    // **Authorship, not stop rights.** These parted company when the app became free to stop any
    // daemon: `canOfferStop` now answers "is one running", and this argument asks the different
    // question of whether *this session* started it - the only case where the value it booted with is
    // known. Passing the new `canOfferStop` here would have claimed knowledge of a foreign daemon's
    // mirror setting, which is exactly what the parameter's own doc says cannot be claimed.
    daemon.status?.canStop === true,
  );
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Switch
          id="daemon-mirror"
          checked={setting.enabled}
          onCheckedChange={(checked) => daemon.setMirror(checked)}
          aria-label={tr("connection.daemonControls.mirrorAria")}
        />
        <Label htmlFor="daemon-mirror" className="text-xs text-muted-foreground">
          {tr("connection.daemonControls.mirrorLabel")}
        </Label>
      </div>
      <p
        role="status"
        aria-label={tr("connection.daemonControls.mirrorStatusAria")}
        className={`text-xs ${status.pending ? "text-warn" : "text-muted-foreground"}`}
      >
        {status.message}
      </p>
    </div>
  );
}

/** The state is the headline; process and storage facts are listed underneath. */
function stateLine(status: DaemonStatus | null): string {
  if (status === null) return t("connection.daemonControls.stateChecking");
  return t(`connection.daemonControls.stateLabels.${status.state}`);
}

/**
 * `cadred 0.1.0 · protocol 0.1.0 · node v22.14.0 - claude, codex` - what the daemon is, from the
 * daemon.
 *
 * Two things this is careful about, both of which it used to get wrong:
 *
 * - **`cadreVersion` is the daemon's own version**, so it is labelled `cadred`. There is no second
 *   field carrying it and none is needed; a `cadred` segment beside a `cadre` one would print the
 *   same number twice and imply they can differ.
 * - **`nodeVersion` is the Node the daemon spawns Node-based *adapters* with**, never the daemon's
 *   runtime. `cadred` spawns `claude`/`codex` directly and reports `DAEMON_NODE_VERSION_NONE`, so
 *   the segment is dropped rather than rendered as `node none`. It used to arrive as
 *   `none (rust cadred 0.0.0)` - the daemon's version smuggled into the Node field - which is the
 *   defect this replaces.
 *
 * `status.info` is a cast over `cadre daemon status --json`, never a validated message, so the
 * Node segment is written for what can actually turn up rather than for the declared type: a
 * value that is not a string at all (an older or foreign engine omitting the field) is the same
 * "no Node to name" case, and the sentinel is matched by *prefix* because a daemon started before
 * this fix is still answering `none (rust cadred <version>)` and this app adopts running daemons.
 * No Node version begins with `none`.
 */
function versionsLine(info: NonNullable<DaemonStatus["info"]>): string {
  const node: unknown = info.nodeVersion;
  const spawnsNode = typeof node === "string" && node !== "" && !node.startsWith(DAEMON_NODE_VERSION_NONE);
  const segments = [`cadred ${info.cadreVersion}`, `protocol ${info.protocolVersion}`];
  if (spawnsNode) {
    segments.push(`node ${node}`);
  }
  // #451, and the correction to the two segments in front of it: both are the static `0.1.0` that
  // has never been bumped, so this line described *every build ever made* identically. The revision
  // is the part that can tell two engines apart. Omitted, never `build undefined`, for an engine
  // that names none - one older than the field, or a release built from a source tarball.
  const build: unknown = info.build;
  if (typeof build === "object" && build !== null && typeof (build as { commit?: unknown }).commit === "string") {
    segments.push(`build ${(build as { commit: string }).commit}`);
  }
  const vendors = info.capabilities.length > 0 ? ` - ${info.capabilities.join(", ")}` : "";
  return `${segments.join(" · ")}${vendors}`;
}

/**
 * The Connection-settings block for the daemon on this machine. This is where a *running* daemon is
 * managed, because `DaemonUnavailable` only exists while the connection is broken - an adopted
 * `cadre up` is a healthy, connected state and still needs to explain that the app will not stop it.
 */
export function LocalDaemonSettings({
  /** Injectable for the same reason `StaleEngineNotice`'s is: a test must not depend on HEAD. */
  appBuild = APP_BUILD,
  connectionControl,
}: { appBuild?: BuildStamp | null; connectionControl?: ReactNode } = {}): ReactElement | null {
  const tr = useT();
  const daemon = useLocalDaemonControls();
  if (!daemon.available) return connectionControl ? <div className="flex justify-end">{connectionControl}</div> : null;

  const status = daemon.status;
  const info = status?.state === "running" ? status.info : undefined;
  const failure = status?.state === "failed" ? status.error : undefined;
  const origin = daemonOriginNote(status);
  const skew = protocolSkew(status);
  // #451. The same fact `StaleEngineNotice` puts in the sidebar, repeated here on purpose: that one
  // is for the reader who is not looking for it, this one is for the reader who came to this page
  // to manage the engine. **Not dismissible** — it is a fact about the very thing this section
  // describes, and the Restart button that answers it is a few pixels below.
  const buildSkew = engineBuildSkew(status, appBuild);
  const stoppable = canOfferStop(status);

  return (
    <section aria-label={tr("connection.daemonControls.sectionAria")} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{tr("connection.daemonControls.sectionTitle")}</span>
        {daemon.paths?.isDev === true ? (
          <span className="font-mono text-2xs text-muted-foreground">{tr("connection.daemonControls.devEngine")}</span>
        ) : null}
      </div>

      <span aria-label={tr("connection.daemonControls.stateAria")} className="text-sm font-medium">{stateLine(status)}</span>

      {info !== undefined ? (
        <span aria-label={tr("connection.daemonControls.versionsAria")} className="text-2xs text-muted-foreground">
          {versionsLine(info)}
        </span>
      ) : null}
      {info ? <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-t border-divider pt-3 text-xs">
        <dt className="text-muted-foreground">{tr("settings.quickSetup.process")}</dt><dd className="font-mono">{info.pid}</dd>
        <dt className="text-muted-foreground">{tr("connection.daemonControls.portLabel")}</dt><dd className="font-mono">{info.port}</dd>
        <dt className="text-muted-foreground">{tr("settings.quickSetup.startedBy")}</dt><dd>{info.startedBy}</dd>
        <dt className="text-muted-foreground">{tr("settings.quickSetup.stateDirectory")}</dt><dd className="break-all font-mono text-xs">{info.stateDir}</dd>
        <dt className="text-muted-foreground">{tr("settings.quickSetup.logFile")}</dt><dd className="break-all font-mono text-xs">{info.logFile}</dd>
      </dl> : null}

      {origin !== null ? <Note label={tr("connection.daemonControls.originAria")} tone="warning">{origin}</Note> : null}
      {skew !== undefined ? (
        <Note label={tr("connection.daemonControls.skewAria")} tone="warning">{skewNote(skew)}</Note>
      ) : null}
      {buildSkew !== undefined ? (
        <Note label={tr("connection.staleEngine.settingsAria")} tone="warning">
          {tr("connection.staleEngine.settingsNote", {
            engineCommit: buildSkew.engineCommit,
            engineDate: buildSkew.engineCommittedAt.slice(0, 10),
            appCommit: buildSkew.appCommit,
          })}
        </Note>
      ) : null}
      {failure !== undefined ? <FailureDetails error={failure} lines={daemon.logLines ?? failure.logTail ?? null} /> : null}
      {daemon.actionError !== null ? (
        <p role="alert" aria-label={tr("connection.daemonControls.actionErrorAria")} className="w-full text-xs text-destructive">{daemon.actionError}</p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2" data-testid="daemon-actions">
        {canOfferStart(status) || isStarting(daemon) ? <StartButton daemon={daemon} size="sm" /> : null}
        {stoppable ? <StopButton daemon={daemon} size="sm" /> : null}
        {stoppable ? <RestartButton daemon={daemon} size="sm" /> : null}
        {info !== undefined || daemon.paths !== null ? (
          <Button type="button" variant="outline" size="sm" aria-label={tr("connection.daemonControls.openLogFolderAria")} onClick={daemon.revealLog}>
            {tr("connection.daemonControls.openLogFolder")}
          </Button>
        ) : null}
        {connectionControl ? <span className="ml-auto">{connectionControl}</span> : null}
      </div>
      <MirrorSwitch daemon={daemon} />
    </section>
  );
}
