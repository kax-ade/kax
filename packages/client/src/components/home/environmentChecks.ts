/**
 * **The environment check (#1380): what is wrong with this machine's setup, before a chat fails on it.**
 *
 * # A registry of checks, each a pure function
 *
 * Every check reads the same {@link EnvironmentCheckInput} — the facts Home already holds — and
 * returns zero or more {@link EnvironmentFinding}s. {@link ENVIRONMENT_CHECKS} is the list Home runs.
 * Adding a check (an installed engine such as Godot, idle worktrees to clean up) is one more entry:
 * widen the input with whatever that check needs to read, write the function, append it. Nothing
 * else in the panel changes, because the panel renders findings, not checks.
 *
 * # Nothing new is asked of the machine
 *
 * Every fact here is already on the wire: `daemon.info`'s `unavailable` reasons, each provider's
 * `executable` (path, method, state, version, the identity warning), its `reference` (the vendor's
 * own settings file, and whether it parsed), its `probe` verdict, and `machine.node.read`'s
 * resolution. A check never composes a diagnosis the daemon did not make: where the daemon has a
 * sentence, {@link EnvironmentFinding.detail} carries it verbatim.
 *
 * # Fixes are routes, never installs — with one confirmed exception
 *
 * A {@link CheckFix} is only ever something safe and deterministic: read again, run the provider's
 * test turn again, open the settings page that owns the setting, open the vendor's install page, or
 * copy the vendor's own sign-in command. Nothing here installs or deletes anything on the machine.
 *
 * The exception is `editConfig` (#1380, owner decision 2026-10-22): one key in a vendor's own
 * config file (`~/.claude.json`, `~/.codex/config.toml`), changed by the daemon only after the
 * person has been shown the file, the key and the value before and after and confirmed it, with a
 * backup written beside the file first and an Undo. The daemon proposes the edit
 * (`machine.environment.check`) and re-derives it from the file when asked to make it; this module
 * only carries it to the button. `hideModels` writes nothing on the machine at all: it is the
 * per-machine model hide the Providers page already has (#1373).
 */

import { PROVIDERS, type ConfigEditMsg, type EnvironmentIssueMsg, type MachineProvider, type NodeRuntimeResolutionMsg, type Vendor, type VendorUnavailable } from "@kax/protocol";
import { agentStatus, SETUP_VENDORS } from "./setupSteps.js";
import { PROVIDER_INSTALL_URLS, RECOMMENDED_CLI_VERSIONS, recommendsCliUpdate } from "../machine/providerRecommendations.js";
import { EXPERIMENTAL_VENDORS } from "../machine/sections.js";

/**
 * How much a finding matters.
 *
 * - `error` — something a chat will fail on, or a setting that points at nothing.
 * - `warning` — it works, or may, but not the way it should.
 * - `info` — worth knowing, never a fault (an agent that is not installed, an older CLI).
 */
export type CheckSeverity = "error" | "warning" | "info";

/** The one action a finding offers. See the header: routes and re-reads, never installs. */
export type CheckFix =
  /** Read the machine's state again — for a read that failed or a fact that may have changed. */
  | { kind: "redetect" }
  /** Run this vendor's test turn again, ignoring the cached verdict. */
  | { kind: "retest"; vendor: Vendor }
  /** Open Machine settings › Providers on this vendor, where its program and sign-in are chosen. */
  | { kind: "openProviders"; vendor: Vendor }
  /** Open Machine settings › Node.js, where a runtime is chosen or downloaded. */
  | { kind: "openNode" }
  /** Open the vendor's own install instructions in the browser. */
  | { kind: "openInstall"; vendor: Vendor; url: string }
  /** Copy the vendor's own sign-in command, to run in a terminal. */
  | { kind: "copyCommand"; vendor: Vendor; command: string }
  /** Open the idle-worktree cleanup (#1385). It lists and confirms; nothing is removed from here. */
  | { kind: "reviewIdleWorktrees" }
  /** Open the Plugin Store, where a plugin's settings (its Godot path) are chosen. */
  | { kind: "openPluginStore" }
  /** Change one key in a vendor config file, after a confirmation that shows the edit (#1380). */
  | { kind: "editConfig"; edit: ConfigEditMsg }
  /** Hide these models from KAX's pickers on this machine: the Providers page's hide (#1373). */
  | { kind: "hideModels"; vendor: Vendor; models: readonly string[] };

/**
 * The finding's sentence, as a key under `workspace.home.checks.*` and its parameters. A key rather
 * than text so the registry stays a pure module the locale cannot pin (see `machine/sections.ts`).
 */
export type FindingMessage =
  | "nodeMissing"
  | "nodeConfiguredBroken"
  | "nodeReadFailed"
  | "providersReadFailed"
  | "agentNotInstalled"
  | "noAgentInstalled"
  | "executableNotFound"
  | "executableRejected"
  | "executableShim"
  | "executableIdentity"
  | "signedOut"
  | "settingsUnreadable"
  | "probeFailed"
  | "probeFailedAt"
  | "cliOutdated"
  | "idleWorktrees"
  | "idleWorktreesSized"
  | "godotMissing"
  | "godotSeveral"
  | "environmentReadFailed"
  | "mcpUnreachable"
  | "mcpCommandMissing"
  | "configUnknownKey"
  | "notifyMissing"
  | "endpointUnreachable"
  | "endpointUnreachableIn"
  | "modelsNotServed"
  | "environmentOther";

export interface EnvironmentFinding {
  /** Stable across runs, so a list can be keyed and a test can name one: `<check>:<subject>`. */
  id: string;
  severity: CheckSeverity;
  message: FindingMessage;
  /** Interpolation values for {@link message}. `vendor` is always the product label, never the id. */
  params?: Record<string, string>;
  /**
   * The daemon's or the vendor's own words, shown beneath the sentence. **Never composed here** —
   * the same rule `setupSteps.ts` keeps for `AgentStatus.reason`.
   */
  detail?: string;
  fix?: CheckFix;
}

/**
 * Everything a check may read. `undefined` always means "not answered yet", and a check must stay
 * silent on it: a round trip in flight is not evidence of a fault.
 */
export interface EnvironmentCheckInput {
  /** The local machine's roster row (`daemon.info`'s `capabilities` and `unavailable`). */
  machine: { capabilities?: readonly Vendor[]; unavailable?: readonly VendorUnavailable[] } | undefined;
  /** `machine.providers.read`'s rows. */
  providers: readonly MachineProvider[] | undefined;
  /** `machine.node.read`'s resolution. */
  node: NodeRuntimeResolutionMsg | undefined;
  /** Why the Node read failed, when it did. */
  nodeError?: string;
  /** Why the providers read failed, when it did. */
  providersError?: string;
  /** This machine's idle worktrees (#1385): how many, and their size when every one was measured. */
  idleWorktrees?: { count: number; size?: string };
  /** The Godot the enabled Godot plugins would run (#1384). See {@link godotCheck}. */
  godot?: GodotCheckInput;
  /** What the machine's own environment check found (`machine.environment.check`, #1380). */
  environment?: readonly EnvironmentIssueMsg[];
  /** Why that check failed, when it did. Absent on a daemon that predates it: nothing is said then. */
  environmentError?: string;
  /** The model identities already hidden for each vendor on this machine (`hiddenModels`, #1373). */
  hiddenModels?: Partial<Record<Vendor, readonly string[]>>;
  /** A model id as the hide list files it. Injected so this module stays free of the identity rules. */
  modelIdentity?: (vendor: Vendor, id: string) => string;
}

export interface GodotCheckInput {
  /** The names of the enabled plugins that declare a `godotPath` setting and have none set. */
  plugins: readonly string[];
  /** Whether every one of them has a path set, so none is left to the search. */
  configured: boolean;
  /** The daemon's search: every Godot installed on the machine, in the order it would use them. */
  detected: readonly string[];
}

export interface EnvironmentCheck {
  /** Prefix of every finding id this check produces. */
  id: string;
  run(input: EnvironmentCheckInput): readonly EnvironmentFinding[];
}

const label = (vendor: Vendor): string => PROVIDERS[vendor].label;

/** A read that failed is said, with a re-read — never left looking like "all clear". */
const readsCheck: EnvironmentCheck = {
  id: "reads",
  run({ nodeError, providersError }) {
    const out: EnvironmentFinding[] = [];
    if (nodeError !== undefined) {
      out.push({ id: "reads:node", severity: "warning", message: "nodeReadFailed", detail: nodeError, fix: { kind: "redetect" } });
    }
    if (providersError !== undefined) {
      out.push({ id: "reads:providers", severity: "warning", message: "providersReadFailed", detail: providersError, fix: { kind: "redetect" } });
    }
    return out;
  },
};

/**
 * **Node.js**: the Claude host and every plugin service run on it, and KAX does not ship one.
 *
 * A configured path that no longer runs is reported on its own even when a fallback was found,
 * because it is a setting that points at nothing (#1380 item 4) and the fallback may be a different
 * major than the one the owner chose.
 */
const nodeCheck: EnvironmentCheck = {
  id: "node",
  run({ node }) {
    if (node === undefined) return [];
    const out: EnvironmentFinding[] = [];
    if (node.configured?.error != null) {
      out.push({
        id: "node:configured",
        severity: node.node === null ? "error" : "warning",
        message: "nodeConfiguredBroken",
        params: { path: node.configured.path },
        detail: node.configured.error,
        fix: { kind: "openNode" },
      });
    }
    if (node.node === null && node.configured?.error == null) {
      out.push({
        id: "node:missing",
        severity: "error",
        message: "nodeMissing",
        params: { major: String(node.minimumMajor) },
        ...(node.systemError === null ? {} : { detail: node.systemError }),
        fix: { kind: "openNode" },
      });
    }
    return out;
  },
};

/** Does this path name a Windows batch shim — npm's `claude.cmd`, `codex.cmd`? */
export function isBatchShim(path: string | undefined): boolean {
  return path !== undefined && /\.(cmd|bat)$/i.test(path.trim());
}

/**
 * **Which program each agent launches** (#1380 item 1, and item 4 for a chosen path that is gone).
 *
 * - a path the owner chose, or a `KAX_*_PATH` variable, that resolves to nothing is an `error`:
 *   it is a setting pointing at a file that does not exist;
 * - a program the OS refuses to run is an `error`;
 * - a vendor simply not installed is an absence, not a fault, and is **not reported** — a machine
 *   that only ever wanted Claude must not carry a permanent "Codex is not installed" (the reasoning
 *   `agentsToWarnAbout` gives). The exception is a machine on which **no** agent can run: that is an
 *   `error`, followed by an install link per alpha agent (never the experimental Gemini);
 * - an npm `.cmd` shim is a `warning`: KAX can launch through it (#1367), but a native executable
 *   is what the vendor recommends and skips a `cmd.exe` and Node hop on every start;
 * - the daemon's identity doubt ("is this really Claude Code?") is a `warning`, carried verbatim.
 *
 * Reads `executable` where the daemon sends it and falls back to the roster's `unavailable` reason
 * where it does not (an older daemon, or a providers read still in flight).
 */
const executableCheck: EnvironmentCheck = {
  id: "executable",
  run({ machine, providers }) {
    if (machine === undefined) return [];
    const out: EnvironmentFinding[] = [];
    const absent: EnvironmentFinding[] = [];
    for (const vendor of SETUP_VENDORS) {
      const provider = providers?.find((row) => row.vendor === vendor);
      const executable = provider?.executable;
      const unavailable = machine.unavailable?.find((entry) => entry.vendor === vendor);
      const params = { vendor: label(vendor) };
      const missing = executable === undefined
        ? unavailable !== undefined
        : executable.state === undefined ? executable.path === undefined : executable.state === "missing";
      if (missing) {
        const detail = executable?.detail ?? unavailable?.reason;
        const chosen = executable?.method === "path" || executable?.method === "env";
        if (chosen) {
          out.push({
            id: `executable:${vendor}`,
            severity: "error",
            message: "executableNotFound",
            params: { ...params, path: executable?.method === "path" ? executable.configuredPath ?? "" : executable?.envValue ?? executable?.envVar ?? "" },
            ...(detail === undefined ? {} : { detail }),
            fix: { kind: "openProviders", vendor },
          });
        } else {
          absent.push({
            id: `executable:${vendor}`,
            severity: "info",
            message: "agentNotInstalled",
            params,
            ...(detail === undefined ? {} : { detail }),
            fix: { kind: "openInstall", vendor, url: PROVIDER_INSTALL_URLS[vendor] },
          });
        }
        continue;
      }
      if (executable === undefined) continue;
      if (executable.state === "rejected") {
        out.push({
          id: `executable:${vendor}`,
          severity: "error",
          message: "executableRejected",
          params: { ...params, path: executable.path ?? "" },
          ...(executable.detail === undefined ? {} : { detail: executable.detail }),
          fix: { kind: "openProviders", vendor },
        });
        continue;
      }
      if (isBatchShim(executable.path)) {
        out.push({
          id: `executable:${vendor}:shim`,
          severity: "warning",
          message: "executableShim",
          params: { ...params, path: executable.path ?? "" },
          fix: { kind: "openProviders", vendor },
        });
      }
      if (executable.warning !== undefined) {
        out.push({
          id: `executable:${vendor}:identity`,
          severity: "warning",
          message: "executableIdentity",
          params: { ...params, path: executable.path ?? "" },
          detail: executable.warning,
          fix: { kind: "openProviders", vendor },
        });
      }
    }
    /*
      Every supported agent missing, on a machine whose roster has answered, is the one absence that
      is a fault. It is said once, as an error, ahead of the per-vendor install links.
    */
    /*
      Judged on the per-vendor evidence above rather than on the roster's `capabilities`, so a
      roster row older than the providers read cannot contradict it, and a vendor that is *installed
      but refused* (reported above as such) never counts as "not installed".
    */
    const alpha = SETUP_VENDORS.filter((vendor) => !EXPERIMENTAL_VENDORS.has(vendor));
    const alphaAbsent = absent.filter((finding) => finding.fix?.kind === "openInstall" && alpha.includes(finding.fix.vendor));
    if (alpha.length === 0 || alphaAbsent.length < alpha.length) return out;
    return [{ id: "executable:none", severity: "error", message: "noAgentInstalled" }, ...out, ...alphaAbsent];
  },
};

/**
 * **Settings files and sign-in**: a vendor's own settings file that does not parse (#1380 item 4),
 * and an installed vendor with nothing signed in.
 *
 * The parse failure comes from `reference.detail`, which the daemon sets **only** when the file is
 * there and unreadable — an absent file has no detail.
 *
 * **The sign-in finding is a note, not a warning**, because an empty `reference` does not prove
 * that nothing is signed in: Codex on its default provider keeps its login in `auth.json`, which
 * the reference does not describe, and an API key in the CLI's own environment is invisible to
 * KAX altogether. So it says what KAX could *not see*, is suppressed by any credential KAX
 * *can* see (a settings file or the active profile holding a token), and leaves "this does not
 * work" to the probe, which is the only thing that can say it.
 */
const credentialCheck: EnvironmentCheck = {
  id: "credential",
  run({ machine, providers }) {
    if (providers === undefined) return [];
    const out: EnvironmentFinding[] = [];
    for (const vendor of SETUP_VENDORS) {
      const provider = providers.find((row) => row.vendor === vendor);
      const reference = provider?.reference;
      if (reference?.detail !== undefined) {
        out.push({
          id: `credential:${vendor}:file`,
          severity: "error",
          message: "settingsUnreadable",
          params: { vendor: label(vendor), path: reference.path ?? "" },
          detail: reference.detail,
          fix: { kind: "openProviders", vendor },
        });
        continue;
      }
      const activeProfile = provider?.profiles.find((profile) => profile.id === provider.activeProfileId);
      const seesToken = provider?.settingsFile?.hasToken === true
        || (provider?.mode === "profile" && activeProfile?.hasToken === true);
      if (!seesToken && agentStatus(vendor, machine, providers).state === "no-credential") {
        out.push({
          id: `credential:${vendor}`,
          severity: "info",
          message: "signedOut",
          params: { vendor: label(vendor), command: PROVIDERS[vendor].loginCommand },
          fix: { kind: "copyCommand", vendor, command: PROVIDERS[vendor].loginCommand },
        });
      }
    }
    return out;
  },
};

/**
 * **A test turn that failed** — the one finding that proves the route itself is broken, which is
 * where an `ANTHROPIC_BASE_URL` naming an address nothing answers on lands (#1380 item 5). The
 * vendor's own error is the detail, and the endpoint the settings file names is said beside it when
 * the daemon reported one.
 */
const probeCheck: EnvironmentCheck = {
  id: "probe",
  run({ providers }) {
    if (providers === undefined) return [];
    const out: EnvironmentFinding[] = [];
    for (const vendor of SETUP_VENDORS) {
      const provider = providers.find((row) => row.vendor === vendor);
      if (provider?.probe?.state !== "fail") continue;
      // The endpoint is named only when the route that failed is the one that file supplies:
      // a `cli` turn ran against the CLI's own endpoint, which this field does not describe.
      const endpoint = provider.probe.route === "settings-file" ? provider.settingsFile?.baseUrl : undefined;
      out.push({
        id: `probe:${vendor}`,
        severity: "error",
        message: endpoint === undefined ? "probeFailed" : "probeFailedAt",
        params: { vendor: label(vendor), ...(endpoint === undefined ? {} : { endpoint }) },
        ...(provider.probe.error === undefined ? {} : { detail: provider.probe.error }),
        fix: { kind: "retest", vendor },
      });
    }
    return out;
  },
};

/** **An agent older than the build KAX was tested against.** Information; Providers can update it. */
const cliVersionCheck: EnvironmentCheck = {
  id: "cli-version",
  run({ providers }) {
    if (providers === undefined) return [];
    const out: EnvironmentFinding[] = [];
    for (const vendor of SETUP_VENDORS) {
      const executable = providers.find((row) => row.vendor === vendor)?.executable;
      if (executable?.path === undefined || !recommendsCliUpdate(vendor, executable.version)) continue;
      out.push({
        id: `cli-version:${vendor}`,
        severity: "info",
        message: "cliOutdated",
        params: { vendor: label(vendor), version: executable.version ?? "", recommended: RECOMMENDED_CLI_VERSIONS[vendor] },
        fix: { kind: "openProviders", vendor },
      });
    }
    return out;
  },
};

/** **Idle worktrees** (#1385): disk a cleanup can give back. Information, with a route to the cleanup. */
const idleWorktreesCheck: EnvironmentCheck = {
  id: "idle-worktrees",
  run({ idleWorktrees }) {
    if (idleWorktrees === undefined || idleWorktrees.count === 0) return [];
    const count = String(idleWorktrees.count);
    const params: Record<string, string> = idleWorktrees.size === undefined ? { count } : { count, size: idleWorktrees.size };
    return [{
      id: "idle-worktrees",
      severity: "info",
      message: idleWorktrees.size === undefined ? "idleWorktrees" : "idleWorktreesSized",
      params,
      fix: { kind: "reviewIdleWorktrees" },
    }];
  },
};

/**
 * **Godot, for the plugins that run it** (#1384). Silent while no enabled plugin needs it, or one has
 * a path set. Otherwise the daemon's own search decides: nothing found is a `warning` (those plugins
 * will fail), several found is a note naming the one in use, so a person who meant another knows to
 * choose it. Exactly one found needs nothing said: it is used without being asked for.
 */
const godotCheck: EnvironmentCheck = {
  id: "godot",
  run({ godot }) {
    if (godot === undefined || godot.plugins.length === 0 || godot.configured) return [];
    const plugins = godot.plugins.join(", ");
    if (godot.detected.length === 0) {
      return [{ id: "godot:missing", severity: "warning", message: "godotMissing", params: { plugins }, fix: { kind: "openPluginStore" } }];
    }
    if (godot.detected.length > 1) {
      return [{
        id: "godot:several",
        severity: "info",
        message: "godotSeveral",
        params: { plugins, count: String(godot.detected.length), path: godot.detected[0]! },
        detail: godot.detected.join("\n"),
        fix: { kind: "openPluginStore" },
      }];
    }
    return [];
  },
};

const ISSUE_MESSAGES: Record<string, FindingMessage> = {
  "mcp-unreachable": "mcpUnreachable",
  "mcp-command-missing": "mcpCommandMissing",
  "config-unknown-key": "configUnknownKey",
  "notify-missing": "notifyMissing",
  "endpoint-unreachable": "endpointUnreachable",
  "model-not-served": "modelsNotServed",
};

const ISSUE_SEVERITY: Record<string, CheckSeverity> = {
  // A proxy or base URL nothing answers on fails every request routed through it.
  "endpoint-unreachable": "error",
};

/**
 * **What the machine found about itself** (#1380 items 2–5): MCP servers nothing answers on, keys
 * Codex ignores, a `notify` that is gone, proxy and base-URL variables naming dead addresses, and
 * Codex catalogue models the endpoint does not serve.
 *
 * The daemon's sentence is the detail, as everywhere else here. The fix is the daemon's proposed
 * edit where it made one; the models finding hides them from KAX's own pickers instead (see
 * `hideModels`), and is silent once every one of them is hidden. A variable in the daemon's own
 * environment has no file to edit, so its fix is to check again once the proxy is up.
 */
const machineEnvironmentCheck: EnvironmentCheck = {
  id: "environment",
  run({ environment, environmentError, hiddenModels, modelIdentity }) {
    if (environmentError !== undefined) {
      return [environmentReadFailure(environmentError)];
    }
    if (environment === undefined) return [];
    const out: EnvironmentFinding[] = [];
    for (const issue of environment) {
      const vendor = issue.vendor === undefined ? undefined : label(issue.vendor);
      const params: Record<string, string> = {
        subject: issue.subject,
        ...(vendor === undefined ? {} : { vendor }),
        ...(issue.target === undefined ? {} : { target: issue.target }),
        ...(issue.file === undefined ? {} : { file: issue.file }),
      };
      let message = ISSUE_MESSAGES[issue.kind] ?? "environmentOther";
      let fix: CheckFix | undefined = issue.edit === undefined ? undefined : { kind: "editConfig", edit: issue.edit };
      if (issue.kind === "model-not-served") {
        const ownVendor = issue.vendor ?? "codex";
        const identity = modelIdentity ?? ((_: Vendor, id: string) => id);
        const hidden = new Set(hiddenModels?.[ownVendor] ?? []);
        const shown = (issue.models ?? []).filter((id) => !hidden.has(identity(ownVendor, id)));
        if (shown.length === 0) continue;
        params.count = String(shown.length);
        fix = { kind: "hideModels", vendor: ownVendor, models: shown };
        out.push({
          id: `environment:${issue.id}`,
          severity: "warning",
          message,
          params,
          detail: shown.join(", "),
          fix,
        });
        continue;
      }
      if (issue.kind === "endpoint-unreachable") {
        if (issue.file !== undefined) message = "endpointUnreachableIn";
        fix = issue.file !== undefined && issue.vendor !== undefined
          ? { kind: "openProviders", vendor: issue.vendor }
          : { kind: "redetect" };
      }
      out.push({
        id: `environment:${issue.id}`,
        severity: ISSUE_SEVERITY[issue.kind] ?? "warning",
        message,
        params,
        ...(issue.detail === undefined ? {} : { detail: issue.detail }),
        ...(fix === undefined ? {} : { fix }),
      });
    }
    return out;
  },
};

/**
 * The checks Home runs, in the order their findings are listed within one severity. **Append a
 * check here** to extend the environment check; see the header.
 */
export const ENVIRONMENT_CHECKS: readonly EnvironmentCheck[] = [
  readsCheck,
  nodeCheck,
  executableCheck,
  credentialCheck,
  probeCheck,
  cliVersionCheck,
  idleWorktreesCheck,
  godotCheck,
  machineEnvironmentCheck,
];

const RANK: Record<CheckSeverity, number> = { error: 0, warning: 1, info: 2 };

/** Run every check and list the findings, errors first, registry order within a severity. */
export function runEnvironmentChecks(
  input: EnvironmentCheckInput,
  checks: readonly EnvironmentCheck[] = ENVIRONMENT_CHECKS,
): EnvironmentFinding[] {
  const findings = checks.flatMap((check) => check.run(input));
  return findings
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) => RANK[a.finding.severity] - RANK[b.finding.severity] || a.index - b.index)
    .map(({ finding }) => finding);
}

/** Is anything here worth interrupting for? Info alone is not. */
export function hasProblems(findings: readonly EnvironmentFinding[]): boolean {
  return findings.some((finding) => finding.severity !== "info");
}

/**
 * **Is the daemon still finding something out**, so a re-read shortly will say more?
 *
 * An executable whose `--version` has not been read yet (`checking`) or a test turn in flight
 * (`probing`). Both are transient by the daemon's own description, and a page that read once and
 * stopped would show a clean bill for a machine whose rejection or failure arrives a second later.
 */
export function stillSettling(providers: readonly MachineProvider[] | undefined): boolean {
  return providers?.some((row) => row.executable?.state === "checking" || row.probe?.state === "probing") ?? false;
}

/**
 * Whether a failed check is worth saying. A daemon that predates `machine.environment.check` answers
 * nothing and the request times out, or there was no connection to send it on: neither is a fault
 * of this machine's setup, and the rest of the panel already says when the machine is unreachable.
 */
export function reportableEnvironmentError(message: string): boolean {
  return !/ timeout$/.test(message) && !/was not sent/.test(message);
}

export function environmentReadFailure(detail: string): EnvironmentFinding {
  return { id: "environment:read", severity: "warning", message: "environmentReadFailed", detail, fix: { kind: "redetect" } };
}
