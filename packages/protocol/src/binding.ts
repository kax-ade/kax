import { z } from "zod";
import { ConversationId, Vendor } from "./primitives.js";

/**
 * How a conversation is being executed (design §3).
 *
 * - `sdk`    — the vendor's Agent SDK as a subprocess. Token-granular events, `canUseTool`
 *              approval interception, in-place model switching. The default.
 * - `pty`    — the real vendor CLI under a daemon-owned PTY (P2). Turn-granular events.
 * - `mirror` — a human's own CLI, tailed read-only. A staging state, never a destination.
 * - `acp`    — an Agent Client Protocol subprocess (§6). Not implemented.
 */
export const SessionMode = z.enum(["sdk", "pty", "mirror", "acp"]);
export type SessionMode = z.infer<typeof SessionMode>;

/**
 * One MCP server, per conversation.
 *
 * Deliberately shaped like the vendors' own config (`type`/`command`/`args`/`env` for stdio,
 * `type`/`url`/`headers` for the network transports) so it can be handed to the SDK's `mcpServers`
 * option or written to a `--mcp-config` file with no translation. `stdio` carries no `type` in the
 * vendors' own files, so it is optional here for the same reason.
 */
export const McpServerConfig = z.union([
  z.object({
    type: z.literal("stdio").optional(),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
  }),
  z.object({
    type: z.enum(["sse", "http"]),
    url: z.string().min(1),
    headers: z.record(z.string()).optional(),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerConfig>;

/**
 * One axis of a terminal size.
 *
 * Bounded rather than merely positive: these numbers are handed to a real PTY, where a
 * multi-thousand-column terminal is an allocation the daemon makes on a client's word. 1000x1000 is
 * far past any display and still cheap.
 */
const TerminalAxis = z.number().int().positive().max(1000);

/**
 * The typed subset of `session.spawn`'s `args`.
 *
 * `args` stays an open record — adapters take vendor-specific keys (`resume`, `forkSession`,
 * `resumeThreadId`, `pathToClaudeCodeExecutable`) and the daemon must keep forwarding whatever it
 * does not recognise. What this schema adds is that the four keys the binding is *made of* now have
 * a declared shape, so a malformed `env` is rejected at the protocol boundary instead of reaching a
 * subprocess spawn as `undefined`.
 */
export const SpawnArgs = z
  .object({
    adapterId: z.string().min(1).optional(),
    /** Vendor-neutral model identifier. Each adapter maps it to its own option. */
    model: z.string().min(1).optional(),
    /**
     * Extra environment for the agent process, merged *over* the daemon's own. This is how an
     * endpoint override reaches the vendor; see {@link endpointEnv}.
     */
    env: z.record(z.string()).optional(),
    /** Per-conversation MCP servers, by name. */
    mcpServers: z.record(McpServerConfig).optional(),
    /** Base URL for the vendor's API — the "GPT behind Claude" lever (§11). */
    endpoint: z.string().min(1).optional(),
    mode: SessionMode.optional(),
    /** Terminal size for a `pty` binding (§7.3). Ignored in every other mode. */
    cols: TerminalAxis.optional(),
    rows: TerminalAxis.optional(),
  })
  .passthrough();
export type SpawnArgs = z.infer<typeof SpawnArgs>;

/**
 * The ephemeral half of the split (design §2): how a conversation is *currently* executed.
 *
 * At most one is live per conversation (invariant I1). `vendor` is here rather than on the
 * conversation precisely because a T2 transplant changes it while the conversation continues.
 */
export const BindingSpec = z.object({
  vendor: Vendor,
  mode: SessionMode,
  model: z.string().min(1).optional(),
  endpoint: z.string().min(1).optional(),
  /** MCP server names, sorted. The configs live in the spawn args; this is the identity. */
  mcp: z.array(z.string()).optional(),
  /**
   * Terminal size, present only for a `pty` binding (§7.3).
   *
   * On the binding rather than on a view because the size is fixed when PTY mode is entered and
   * every viewer letterboxes against it. The alternatives — smallest-common, or lease-holder-wins —
   * make each viewer's screen depend on who else is watching and reflow N screens when one pane
   * moves. The consequence, which is the point, is that changing the size is a *rebind*: see
   * {@link rebindTier}.
   */
  cols: TerminalAxis.optional(),
  rows: TerminalAxis.optional(),
});
export type BindingSpec = z.infer<typeof BindingSpec>;

/**
 * Rebind cost tiers (design §4.1), cheapest first.
 *
 * - `T0` in-place    — model only, via `Query.setModel()`. No restart, nothing lost.
 * - `T1` native resume — mode, endpoint, MCP set. **Restarts the agent process** and resumes it
 *                        natively; the vendor preserves its own state, so nothing is lost.
 * - `T2` transplant  — vendor change by transcoding the log into the target's native transcript.
 *                      Loses tool-call ids and prompt cache. Not implemented (P3).
 * - `T3` prose handover — narrative summary as the first user turn. Loses turn structure. Not
 *                      implemented (P3).
 */
export const RebindTier = z.enum(["T0", "T1", "T2", "T3"]);
export type RebindTier = z.infer<typeof RebindTier>;

const TIER_ORDER: Record<RebindTier, number> = { T0: 0, T1: 1, T2: 2, T3: 3 };

/** True when `tier` costs at least as much as `limit`. */
export function tierExceeds(tier: RebindTier, limit: RebindTier): boolean {
  return TIER_ORDER[tier] > TIER_ORDER[limit];
}

/** The more expensive of two tiers. */
export function maxTier(a: RebindTier, b: RebindTier): RebindTier {
  return TIER_ORDER[a] >= TIER_ORDER[b] ? a : b;
}

/** The fields a rebind may change. Absent means "leave as it is". */
export const RebindTarget = z.object({
  vendor: Vendor.optional(),
  mode: SessionMode.optional(),
  model: z.string().min(1).optional(),
  endpoint: z.string().min(1).optional(),
  mcpServers: z.record(McpServerConfig).optional(),
  /** Terminal size for the resulting binding (§7.3). Only meaningful when it ends up in `pty`. */
  cols: TerminalAxis.optional(),
  rows: TerminalAxis.optional(),
});
export type RebindTarget = z.infer<typeof RebindTarget>;

/**
 * The tier a change costs, given whether the live binding can change model in place.
 *
 * `canSetModelInPlace` is not cosmetic: the portability ledger (§1.2) records that T0 **degrades to
 * T1** wherever the in-place mechanism is unavailable — an adapter with no `setModel`, or a future
 * Rust daemon with no stdin control protocol. Computing the tier without it would report `T0` for
 * an operation that in fact restarts the process, which is exactly the silent toggle §4.2 forbids.
 *
 * Pure, exported, and shared by client and daemon so both name the same cost for the same request.
 */
export function rebindTier(
  from: BindingSpec,
  to: RebindTarget,
  canSetModelInPlace: boolean,
  /**
   * The MCP servers the live binding is actually running, when the caller has them.
   *
   * `BindingSpec.mcp` carries only *names*, so name comparison alone reports "unchanged" for a
   * server whose command or credentials were rewritten — a change that plainly needs a restart.
   * When the configs are available they are compared instead; when they are not, a target that
   * names any MCP servers is charged T1 rather than assumed equal, because the expensive answer is
   * the safe one for a rule about not restarting silently.
   */
  fromServers?: Record<string, McpServerConfig>,
): RebindTier | null {
  let tier: RebindTier | null = null;
  const bump = (next: RebindTier): void => {
    tier = tier === null ? next : maxTier(tier, next);
  };
  if (to.vendor !== undefined && to.vendor !== from.vendor) bump("T2");
  if (to.mode !== undefined && to.mode !== from.mode) bump("T1");
  if (to.endpoint !== undefined && to.endpoint !== from.endpoint) bump("T1");
  if (to.mcpServers !== undefined && !sameMcp(from.mcp, to.mcpServers, fromServers)) bump("T1");
  if (to.model !== undefined && to.model !== from.model) bump(canSetModelInPlace ? "T0" : "T1");
  // §7.3: the terminal size belongs to the binding, so changing it is a rebind and costs a restart.
  // This is what "viewers letterbox rather than resize" means when stated as a rule the daemon can
  // enforce: a viewer cannot resize anyone's screen, and a *deliberate* size change is priced like
  // every other binding change instead of being a free side effect of dragging a pane.
  //
  // Charged only when the resulting binding is a PTY. An `sdk` binding has no terminal, and
  // restarting an agent because a client volunteered its pane size would be a restart for nothing.
  if ((to.mode ?? from.mode) === "pty" && sizeChanged(from, to)) bump("T1");
  return tier;
}

function sizeChanged(from: BindingSpec, to: RebindTarget): boolean {
  if (to.cols !== undefined && to.cols !== from.cols) return true;
  return to.rows !== undefined && to.rows !== from.rows;
}

/** Sorted, deduplicated MCP server names — the `mcp` half of a {@link BindingSpec}. */
export function mcpNames(servers: Record<string, McpServerConfig> | undefined): string[] | undefined {
  if (servers === undefined) return undefined;
  return [...new Set(Object.keys(servers))].sort();
}

function sameMcp(
  names: string[] | undefined,
  target: Record<string, McpServerConfig>,
  fromServers?: Record<string, McpServerConfig>,
): boolean {
  if (fromServers !== undefined) return canonicalMcp(fromServers) === canonicalMcp(target);
  const left = names ?? [];
  const right = [...new Set(Object.keys(target))].sort();
  if (left.length !== right.length || !left.every((name, i) => name === right[i])) return false;
  // Same names, but nothing to compare the configs against: a rewritten command would be invisible.
  // Declare "changed" so the caller is asked to accept a restart it may not need, rather than
  // performing one it did not.
  return left.length === 0;
}

/** Order-independent serialization of an MCP map, so config equality is comparable as a string. */
function canonicalMcp(servers: Record<string, McpServerConfig>): string {
  return JSON.stringify(
    Object.keys(servers).sort().map((name) => [name, sortKeys(servers[name])] as const),
  );
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return out;
}

/**
 * The environment variable a vendor reads for its API base URL.
 *
 * There is no vendor-neutral mechanism for this — Anthropic's CLI reads `ANTHROPIC_BASE_URL` and
 * Codex reads `OPENAI_BASE_URL` — so `endpoint` is a first-class binding field that materialises
 * into `env` at spawn time rather than something callers are expected to spell per vendor.
 */
export function endpointEnv(vendor: Vendor, endpoint: string): Record<string, string> {
  return vendor === "claude" ? { ANTHROPIC_BASE_URL: endpoint } : { OPENAI_BASE_URL: endpoint };
}

/**
 * An endpoint with its credentials removed, for anything that leaves the daemon.
 *
 * An endpoint is a URL a user typed, and URLs carry secrets in two places: `user:pass@` userinfo and
 * signed query parameters. The binding is flattened onto `SessionSummary`, which is broadcast to
 * every viewer of a shared machine, and into `binding_changed`, which is archived — so the value
 * that reaches those must not be the one handed to the subprocess. The full endpoint stays in the
 * daemon's own env for the agent.
 *
 * A value with no `scheme://` is returned unchanged: it is not CADRE's to reinterpret, and mangling
 * it would make the summary describe something that is not running.
 *
 * Done with string surgery rather than `URL` on purpose — this package declares `lib: ES2022` and
 * is consumed by the browser client as well as the daemon, so it must not depend on a host global.
 */
export function redactEndpoint(endpoint: string): string {
  const schemeEnd = endpoint.indexOf("://");
  if (schemeEnd < 0) return endpoint;
  const authorityStart = schemeEnd + 3;
  const authorityEnd = firstIndexOf(endpoint, ["/", "?", "#"], authorityStart);
  const authority = endpoint.slice(authorityStart, authorityEnd);
  // Userinfo runs to the LAST `@` — a password may legitimately contain one.
  const at = authority.lastIndexOf("@");
  const host = at < 0 ? authority : authority.slice(at + 1);
  // Everything from `?` on: signed URLs carry their credential in the query, and a fragment is
  // never needed to identify an endpoint.
  const tail = endpoint.slice(authorityEnd);
  const query = firstIndexOf(tail, ["?", "#"], 0);
  return `${endpoint.slice(0, authorityStart)}${host}${tail.slice(0, query)}`;
}

function firstIndexOf(value: string, needles: string[], from: number): number {
  let best = value.length;
  for (const needle of needles) {
    const at = value.indexOf(needle, from);
    if (at >= 0 && at < best) best = at;
  }
  return best;
}

/**
 * Emitted into the normalized event log when a binding changes (§4.2).
 *
 * In the log rather than only on the wire because the rule is that a rebind is never silent: it has
 * to survive archival and replay-on-attach, so a reader of an old conversation can still see that
 * the process restarted here, and later (T2/T3) what the switch cost.
 */
export const BindingChangedData = z.object({
  conversationId: ConversationId,
  tier: RebindTier,
  from: BindingSpec,
  to: BindingSpec,
  /** True when the agent process was torn down and restarted (every tier above T0). */
  restarted: z.boolean(),
  /** What the tier gave up. Empty for T0/T1, which the vendor's own resume makes lossless. */
  lost: z.array(z.string()).default([]),
});
export type BindingChangedData = z.infer<typeof BindingChangedData>;
