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
import {
  canOfferStart,
  canOfferStop,
  daemonOriginNote,
  protocolSkew,
  skewNote,
} from "../daemon/status.js";
import type { LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonStatus } from "../platform/localDaemon.js";
import { Button } from "./ui/button.js";
import { Label } from "./ui/label.js";
import { Switch } from "./ui/switch.js";

function isStarting(daemon: LocalDaemonControls): boolean {
  return daemon.busy === "start" || daemon.busy === "restart" || daemon.status?.state === "starting";
}

function StartButton({ daemon, size }: { daemon: LocalDaemonControls; size?: "sm" }): ReactElement {
  const starting = isStarting(daemon);
  return (
    <Button
      type="button"
      aria-label="start daemon"
      aria-busy={starting}
      disabled={starting}
      onClick={daemon.start}
      {...(size === undefined ? {} : { size })}
    >
      {starting ? <Loader2 className="animate-spin" aria-hidden /> : null}
      {starting ? "Starting..." : "Start daemon"}
    </Button>
  );
}

function StopButton({ daemon, size }: { daemon: LocalDaemonControls; size?: "sm" }): ReactElement {
  return (
    <Button
      type="button"
      variant="outline"
      aria-label="stop daemon"
      aria-busy={daemon.busy === "stop"}
      disabled={daemon.busy !== null}
      onClick={daemon.stop}
      {...(size === undefined ? {} : { size })}
    >
      {daemon.busy === "stop" ? "Stopping..." : "Stop daemon"}
    </Button>
  );
}

function RestartButton({ daemon, size }: { daemon: LocalDaemonControls; size?: "sm" }): ReactElement {
  return (
    <Button
      type="button"
      variant="outline"
      aria-label="restart daemon"
      aria-busy={daemon.busy === "restart"}
      disabled={daemon.busy !== null}
      onClick={daemon.restart}
      {...(size === undefined ? {} : { size })}
    >
      {daemon.busy === "restart" ? "Restarting..." : "Restart daemon"}
    </Button>
  );
}

/** 8.3: the tail inline, plus the affordances for the whole file. Never a stack trace (8.4). */
function LogTail({ lines }: { lines: string[] }): ReactElement {
  return (
    // The height is load-bearing: 8px of top padding plus nine whole 16px (`leading-4`) lines, so a
    // tail longer than the box scrolls without ever ending on a half-clipped line.
    <pre
      aria-label="daemon log tail"
      className="mt-2 max-h-[152px] overflow-auto whitespace-pre-wrap break-all rounded-md bg-accent px-3 py-2 font-mono text-[11px] leading-4 text-muted-foreground"
    >
      {lines.join("\n")}
    </pre>
  );
}

function FailureDetails({ error, lines }: { error: NonNullable<DaemonStatus["error"]>; lines: string[] | null }): ReactElement {
  return (
    <div aria-label="daemon failure" className="w-full">
      <p className="text-sm text-foreground">{error.message}</p>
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
      {canOfferStop(status) ? <RestartButton daemon={daemon} /> : null}
      {failure?.kind === "port-in-use" && onOpenSettings !== undefined ? (
        <Button type="button" variant="outline" aria-label="change daemon port" onClick={onOpenSettings}>
          Change port
        </Button>
      ) : null}
      {failure !== undefined && canReveal ? (
        <Button type="button" variant="outline" aria-label="open daemon log folder" onClick={daemon.revealLog}>
          Open log folder
        </Button>
      ) : null}
      {/* Only where a log exists to read: a start that never reached the engine wrote none. */}
      {failure?.logTail !== undefined && daemon.logLines === null ? (
        <Button type="button" variant="outline" aria-label="show full daemon log" onClick={daemon.loadLogs}>
          Show full log
        </Button>
      ) : null}

      {status === null ? <Note label="daemon probe">Checking for a local daemon...</Note> : null}
      {failure !== undefined ? <FailureDetails error={failure} lines={tail} /> : null}
      {origin !== null ? <Note label="daemon origin" tone="warning">{origin}</Note> : null}
      {skew !== undefined ? (
        <Note label="daemon protocol skew" tone="warning">{skewNote(skew, canOfferStop(status))}</Note>
      ) : null}
      {daemon.actionError !== null ? (
        <Note label="daemon action error" tone="warning">{daemon.actionError}</Note>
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
   * Whether this app session started the daemon that is running - `canOfferStop`, the same gate
   * that decides whether Stop and Restart may be offered at all.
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
        ? "On. The next daemon will show conversations you start in your own terminal, read-only."
        : "Off. The next daemon will show only sessions CADRE started.",
      pending,
    };
  }
  if (!ours) {
    return {
      message: `Saved as ${enabled ? "on" : "off"}. A daemon started outside this app keeps whatever it was started with until it is restarted.`,
      pending,
    };
  }
  if (pending) {
    return {
      message: enabled
        ? "Saved. This daemon is not mirroring - it started before the change. Restart it to apply."
        : "Saved. This daemon is still mirroring; the rows it adopted go when it stops. Restart it to apply.",
      pending: true,
    };
  }
  return {
    message: enabled
      ? "On. Conversations you start in your own terminal appear here, read-only."
      : "Off. Only sessions CADRE started appear here.",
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
  const setting = daemon.mirror;
  if (setting === null) return null;
  const status = mirrorStatus(
    setting.enabled,
    daemon.mirrorPending,
    daemon.status?.state === "running",
    canOfferStop(daemon.status),
  );
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Switch
          id="daemon-mirror"
          checked={setting.enabled}
          onCheckedChange={(checked) => daemon.setMirror(checked)}
          aria-label="mirror sessions started outside CADRE"
        />
        <Label htmlFor="daemon-mirror" className="text-xs text-muted-foreground">
          Mirror sessions started outside CADRE
        </Label>
      </div>
      <p
        role="status"
        aria-label="mirror status"
        className={`text-[11px] ${status.pending ? "text-warn" : "text-muted-foreground"}`}
      >
        {status.message}
      </p>
    </div>
  );
}

/** `stopped  ws://...` / `running  ws://...  pid 61176, port 7878` - facts only, all from the engine. */
function stateLine(status: DaemonStatus | null): string {
  if (status === null) return "checking...";
  if (status.state === "running") {
    const info = status.info;
    return info === undefined
      ? `running  ${status.url}`
      : `running  ${status.url}  pid ${info.pid}, port ${info.port}`;
  }
  if (status.state === "starting") return `starting  ${status.url}`;
  if (status.state === "stopped") return `stopped  ${status.url}  (nothing is listening)`;
  return `failed  ${status.url}`;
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
  const vendors = info.capabilities.length > 0 ? ` - ${info.capabilities.join(", ")}` : "";
  return `${segments.join(" · ")}${vendors}`;
}

/**
 * The Connection-settings block for the daemon on this machine. This is where a *running* daemon is
 * managed, because `DaemonUnavailable` only exists while the connection is broken - an adopted
 * `cadre up` is a healthy, connected state and still needs to explain that the app will not stop it.
 */
export function LocalDaemonSettings(): ReactElement | null {
  const daemon = useLocalDaemonControls();
  if (!daemon.available) return null;

  const status = daemon.status;
  const info = status?.state === "running" ? status.info : undefined;
  const failure = status?.state === "failed" ? status.error : undefined;
  const origin = daemonOriginNote(status);
  const skew = protocolSkew(status);
  const stoppable = canOfferStop(status);

  return (
    <section aria-label="local daemon" className="flex flex-col gap-2 rounded-md bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">Local daemon</span>
        {daemon.paths?.isDev === true ? (
          <span className="font-mono text-[10px] text-muted-foreground">dev engine</span>
        ) : null}
      </div>

      <span aria-label="daemon state" className="font-mono text-xs text-foreground">{stateLine(status)}</span>

      {info !== undefined ? (
        <span aria-label="daemon versions" className="text-[11px] text-muted-foreground">
          {versionsLine(info)}
        </span>
      ) : null}

      {origin !== null ? <Note label="daemon origin" tone="warning">{origin}</Note> : null}
      {skew !== undefined ? (
        <Note label="daemon protocol skew" tone="warning">{skewNote(skew, stoppable)}</Note>
      ) : null}
      {failure !== undefined ? <FailureDetails error={failure} lines={daemon.logLines ?? failure.logTail ?? null} /> : null}
      {daemon.actionError !== null ? (
        <Note label="daemon action error" tone="warning">{daemon.actionError}</Note>
      ) : null}

      {/* Directly above the button row, because "restart it to apply" is only a useful sentence
          when the button that does it is the next thing the eye reaches. */}
      <MirrorSwitch daemon={daemon} />

      <div className="flex flex-wrap gap-2">
        {canOfferStart(status) || isStarting(daemon) ? <StartButton daemon={daemon} size="sm" /> : null}
        {stoppable ? <StopButton daemon={daemon} size="sm" /> : null}
        {/* See `DaemonActions`: gated by the stop rule alone. This is the surface a user opens to
            manage the daemon, so it is the one where a restart has to be reachable without a
            version mismatch to unlock it. */}
        {stoppable ? <RestartButton daemon={daemon} size="sm" /> : null}
        {info !== undefined || daemon.paths !== null ? (
          <Button type="button" variant="outline" size="sm" aria-label="open daemon log folder" onClick={daemon.revealLog}>
            Open log folder
          </Button>
        ) : null}
      </div>
    </section>
  );
}
