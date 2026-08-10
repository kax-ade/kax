export { formatEvent } from "./format.js";
export { createAdapterRegistry, createSessionHost, createSessionHostHandle, createVcsRegistry } from "./host.js";
export type { SessionHostOptions, SessionHostHandle } from "./host.js";
export { startDaemon, type DaemonHandle } from "./daemon.js";
export { runSession, type PermissionPolicy, type RunSessionOptions } from "./session-client.js";
// The wrapper launch (§3.4). Exported for the same reason `runSession` is: a host that puts its own
// terminal on a session — a future `cadre attach --tty`, a headless harness — should drive it through
// this implementation rather than reimplement the spawn/attach/lease/detach sequence.
//
// **`runWrapped` takes ownership of the transport it is given and closes it when it returns**, so a
// caller that multiplexes one connection across other work cannot share it here. Making that
// optional is deferred until something actually needs it; guessing at the shape now would ship an
// untested branch.
export {
  EXIT_DAEMON_GONE,
  describeOutcome,
  runWrapped,
  type RunWrappedOptions,
  type WrapperOutcome,
  type WrapperTerminal,
} from "./run.js";
export { parseCliArgs, main, type ParsedCommand, type CliIo, type DaemonVerb } from "./cli.js";
// The daemon-control library (bundled-daemon design §7.9). Exported so the Tauri boundary (B8) and
// any future host drive the lifecycle through this one implementation rather than a second one.
export {
  canStopDaemon,
  daemonStatus,
  followDaemonLogs,
  readDaemonLogs,
  resolveTarget,
  restartDaemon,
  startDaemonDetached,
  stopDaemon,
  type DaemonOrigin,
  type DaemonStatus,
  type LogsResult,
  type StartResult,
  type StopGate,
  type StopResult,
} from "./daemon-control/control.js";
// OS-login auto-start (§11). Exported alongside the control library so the Tauri boundary (B8) and
// the GUI drive registration through this implementation rather than a second one.
export {
  LOGIN_STARTED_BY,
  autostartState,
  defaultAutostartHost,
  disableAutostart,
  enableAutostart,
  type AutostartHost,
  type AutostartState,
} from "./daemon-control/autostart.js";
export {
  autostartIdentifier,
  autostartMechanism,
  launchAgentPlist,
  systemdUnit,
  windowsTaskXml,
  type AutostartArtifactSpec,
  type AutostartMechanism,
  type AutostartSupervision,
} from "./daemon-control/autostart-artifacts.js";
export {
  MIN_NODE_MAJOR,
  resolveEngineCommand,
  resolveEngineEntry,
  resolveNode,
  type EngineCommand,
  type ResolvedNode,
} from "./daemon-control/engine.js";
export {
  DaemonControlError,
  DaemonStartError,
  describeFailure,
  hintFor,
  type DaemonErrorKind,
  type PortConflict,
} from "./daemon-control/errors.js";
export {
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_URL,
  parseDaemonUrl,
  probeDaemon,
  type ProbeResult,
} from "./daemon-control/probe.js";
