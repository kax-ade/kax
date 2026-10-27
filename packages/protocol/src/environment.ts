import { z } from "./zod.js";
import { MachineId, RequestId, Vendor } from "./primitives.js";
import { type OpenEnum, openEnum } from "./open-enum.js";

/**
 * # The machine's environment check (#1380)
 *
 * What is wrong with a machine's agent setup that only the machine can see: an MCP server nothing
 * answers on, a key in Codex's `config.toml` that Codex ignores, a `notify` program that is gone, a
 * proxy or base-URL variable naming an address nothing listens on, and Codex catalogue models the
 * configured endpoint does not serve. The client cannot read those files or probe those ports on a
 * remote machine, so the daemon does both and reports **issues**; the client decides how to word
 * them (Home's environment check, `environmentChecks.ts`).
 *
 * Some issues carry a {@link ConfigEdit}: one key in one vendor file that, changed, makes the issue
 * go away. The owner decided (2026-10-22) that CADRE may make that edit, and only like this:
 *
 * - the client shows the file, the key, and the value before and after, and asks;
 * - the daemon writes a timestamped backup beside the file **before** it writes the file;
 * - only that key changes, and comments and formatting are kept (the daemon checks both by parsing
 *   the file before and after and refusing the write if anything else differs);
 * - the answer carries an {@link EnvironmentUndo} that puts the backup back.
 *
 * Every command here is **owner-only over a relay**: the check reads the owner's vendor files and
 * probes the owner's network, and a fix writes to them.
 */

/** What an {@link EnvironmentIssue} is about. Open, so a newer daemon's kind reaches an older client as "a problem". */
export const ENVIRONMENT_ISSUE_KINDS = [
  /** An MCP server whose URL nothing answered a TCP connect on. */
  "mcp-unreachable",
  /** A stdio MCP server whose command is not on this machine. */
  "mcp-command-missing",
  /** A key in Codex's `config.toml` the installed Codex says it ignores. */
  "config-unknown-key",
  /** Codex's `notify` names a program that is not on this machine. */
  "notify-missing",
  /** A proxy or base-URL variable naming an address nothing answered a TCP connect on. */
  "endpoint-unreachable",
  /** Models Codex's catalogue offers that the configured endpoint's `/v1/models` does not list. */
  "model-not-served",
] as const;
export const EnvironmentIssueKind = openEnum(ENVIRONMENT_ISSUE_KINDS);
export type EnvironmentIssueKind = OpenEnum<(typeof ENVIRONMENT_ISSUE_KINDS)[number]>;

/** Which vendor file an edit is in. Open, so a third file a newer daemon edits does not fail a parse. */
export const CONFIG_EDIT_TARGETS = [
  /** `~/.claude.json` — Claude Code's user and per-project `mcpServers`. */
  "claude-json",
  /** `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`). */
  "codex-config",
] as const;
export const ConfigEditTarget = openEnum(CONFIG_EDIT_TARGETS);
export type ConfigEditTarget = OpenEnum<(typeof CONFIG_EDIT_TARGETS)[number]>;

/**
 * What an edit does.
 *
 * - `disable-mcp`: Codex — set `mcp_servers.<name>.enabled = false`; Claude, a project's server —
 *   add its name to that project's `disabledMcpServers` (what Claude's own `/mcp disable` writes);
 *   Claude, a user-scope server — remove its `mcpServers` entry (Claude has no per-user switch).
 * - `remove-key`: delete the key.
 */
export const CONFIG_EDIT_ACTIONS = ["disable-mcp", "remove-key"] as const;
export const ConfigEditAction = openEnum(CONFIG_EDIT_ACTIONS);
export type ConfigEditAction = OpenEnum<(typeof CONFIG_EDIT_ACTIONS)[number]>;

/** A key path inside a vendor file, one segment per table or object level. */
const KeyPath = z.array(z.string().min(1).max(4096)).min(1).max(8);

/** The part of an edit a client sends back to make it. The daemon works the rest out again from the file. */
export const ConfigEditRequest = z.object({
  action: ConfigEditAction,
  target: ConfigEditTarget,
  path: KeyPath,
});
export type ConfigEditRequestMsg = z.infer<typeof ConfigEditRequest>;

/** One proposed edit, with what a person is shown before agreeing to it. */
export const ConfigEdit = ConfigEditRequest.extend({
  /** The file, absolute, on the machine. */
  file: z.string().min(1),
  /** The key that changes, as a person reads it: `mcp_servers.unityMCP.enabled`. */
  key: z.string().min(1),
  /** The value now, in the file's own syntax. Absent: the key is not set. */
  before: z.string().optional(),
  /** The value after. Absent: the key is removed. */
  after: z.string().optional(),
});
export type ConfigEditMsg = z.infer<typeof ConfigEdit>;

/** One thing the daemon found. */
export const EnvironmentIssue = z.object({
  /** Stable across checks while the cause stands: `<kind>:<vendor>:<subject>`. */
  id: z.string().min(1),
  kind: EnvironmentIssueKind,
  /** The agent whose setting this is. Absent: a machine-wide setting, such as a proxy variable in the daemon's environment. */
  vendor: Vendor.optional(),
  /** What the issue is about: a server name, a key, a variable name. */
  subject: z.string(),
  /** The address, command or program the setting names. */
  target: z.string().optional(),
  /** The file the setting is in, absolute. Absent for a process environment variable. */
  file: z.string().optional(),
  /** The daemon's own sentence about what it saw: "connection refused", "not found on PATH". */
  detail: z.string().optional(),
  /** For `model-not-served`: the model ids. */
  models: z.array(z.string()).max(256).optional(),
  /** The one-key edit that resolves it, when there is one. */
  edit: ConfigEdit.optional(),
});
export type EnvironmentIssueMsg = z.infer<typeof EnvironmentIssue>;

/** Run the check. Reads files, runs `codex` for its own view of its config, and probes addresses with a short TCP connect. */
export const MachineEnvironmentCheckCmd = z.object({
  type: z.literal("machine.environment.check"),
  machineId: MachineId,
  requestId: RequestId,
});
export type MachineEnvironmentCheckCmdMsg = z.infer<typeof MachineEnvironmentCheckCmd>;

export const MachineEnvironmentResult = z.object({
  type: z.literal("machine.environment.result"),
  machineId: MachineId,
  requestId: RequestId,
  issues: z.array(EnvironmentIssue).max(512),
});
export type MachineEnvironmentResultMsg = z.infer<typeof MachineEnvironmentResult>;

/**
 * Make one edit the check proposed. The daemon refuses it unless the same check, run again on the
 * file as it is now, still proposes this edit with this `expectedBefore`: the client's copy of the
 * value is what the person agreed to change.
 */
export const MachineEnvironmentFixCmd = z.object({
  type: z.literal("machine.environment.fix"),
  machineId: MachineId,
  requestId: RequestId,
  edit: ConfigEditRequest,
  /** The `before` the person was shown; `null` when it said "not set". */
  expectedBefore: z.string().nullable(),
});
export type MachineEnvironmentFixCmdMsg = z.infer<typeof MachineEnvironmentFixCmd>;

/** What an Undo sends back: everything the daemon needs to put the backup back, and nothing it trusts blindly. */
export const EnvironmentUndo = z.object({
  target: ConfigEditTarget,
  path: KeyPath,
  /** The backup's file name, beside the file. The daemon refuses any name it would not have written. */
  backup: z.string().min(1).max(255),
  /** SHA-256 of the file as the fix wrote it. Unchanged since: the whole backup is restored; changed: only this key. */
  written: z.string().regex(/^[0-9a-f]{64}$/),
});
export type EnvironmentUndoMsg = z.infer<typeof EnvironmentUndo>;

export const MachineEnvironmentUndoCmd = z.object({
  type: z.literal("machine.environment.undo"),
  machineId: MachineId,
  requestId: RequestId,
  undo: EnvironmentUndo,
});
export type MachineEnvironmentUndoCmdMsg = z.infer<typeof MachineEnvironmentUndoCmd>;

/**
 * The answer to a fix or an undo.
 *
 * - After a fix: `backup` is the copy written first, and `undo` puts it back.
 * - After an undo: `restored` says whether the whole file came back (`file`, nothing had touched it
 *   since) or only the key (`key`, the vendor had written other changes since, which are kept).
 */
export const MachineEnvironmentFixResult = z.object({
  type: z.literal("machine.environment.fix.result"),
  machineId: MachineId,
  requestId: RequestId,
  file: z.string().min(1),
  key: z.string().min(1),
  /** The backup's absolute path. */
  backup: z.string().min(1),
  undo: EnvironmentUndo.optional(),
  restored: z.enum(["file", "key"]).optional(),
});
export type MachineEnvironmentFixResultMsg = z.infer<typeof MachineEnvironmentFixResult>;
