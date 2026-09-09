/**
 * The MCP servers of a session, read off the same transcript array the board reads.
 *
 * **A fold to the newest event, and nothing more**, as {@link automationOf} is for `loop`: an
 * `mcp_status` event is a *replacement* roster — the protocol says the newest one is the whole
 * state — so there is no delta to apply and no per-server reconciliation to do. Codex reports one
 * server at a time, and its adapter folds those before they reach the log, precisely so that every
 * reader can be this short.
 *
 * Scoped to the whole session rather than the current turn: claude reports the roster once, on the
 * `init` frame before the first turn, and a server that connected then is still *the* server ten
 * turns later.
 */

import type { SessionEventMsg } from "@cadre/protocol";

/** One server, coerced. Every field is untrusted wire data — see {@link mcpStatusOf}. */
export interface McpServerRow {
  name: string;
  /** One of the protocol's five, or whatever a newer daemon said — rendered verbatim if unknown. */
  status: string;
  /** `session` is CADRE's own spawn args; `vendor` is the CLI's ambient config. Absent on a mirror. */
  origin?: string;
  tools?: number;
  /** The vendor's own failure text. Render as text, never as markup. */
  error?: string;
}

export interface McpStatus {
  servers: readonly McpServerRow[];
  /**
   * The seq of the `mcp_status` event this roster was read from.
   *
   * **The only stable way to ask "did a new roster arrive".** Everything else about this object is
   * rebuilt whenever the transcript array changes identity — which a live session does on every
   * token of output — so a reader watching the rows themselves cannot tell a fresh answer from a
   * re-fold of the same one. The refresh control in `McpPanel` waits on exactly that distinction:
   * keyed on the rows, its "checking…" would clear on the next unrelated event.
   */
  seq: number;
}

/** The five states the protocol names, in the order the panel lists them: problems first. */
export const MCP_STATUS_ORDER: readonly string[] = [
  "failed",
  "needs-auth",
  "pending",
  "connected",
  "disabled",
];

/**
 * The session's MCP roster, or `undefined` when nothing has been said about one.
 *
 * `undefined` is not `{ servers: [] }`: the first is a session the vendor has not described (a
 * PTY-mode claude, a daemon from before the event existed), the second is a session the vendor
 * described as having no servers. The strip draws nothing for either, but the panel says different
 * things.
 *
 * One forward pass, keeping the last well-formed roster. A malformed one — no `servers` array — is
 * ignored and the last good one left standing, for the reason the plan board gives: coercing it
 * into a default would render as a state the daemon never reported. Within a well-formed roster a
 * row with no name is dropped on its own, because unlike a plan entry a server row has identity
 * and dropping it costs only that row.
 */
export function mcpStatusOf(events: readonly SessionEventMsg[]): McpStatus | undefined {
  let roster: McpStatus | undefined;

  for (const event of events) {
    if (event.event.kind !== "mcp_status") continue;
    const data = dataOf(event);
    if (!Array.isArray(data.servers)) continue;
    const servers: McpServerRow[] = [];
    for (const raw of data.servers) {
      if (typeof raw !== "object" || raw === null) continue;
      const server = raw as Record<string, unknown>;
      const name = text(server.name, 120);
      if (name === undefined) continue;
      servers.push({
        name,
        status: text(server.status, 40) ?? "pending",
        origin: text(server.origin, 40),
        tools: count(server.tools),
        error: text(server.error, 400),
      });
    }
    roster = { servers, seq: event.seq };
  }

  return roster;
}

/** How many servers are in each state — what the strip above the composer says. */
export interface McpSummary {
  total: number;
  connected: number;
  /** `failed` and `needs-auth` together: both are servers the agent cannot use right now. */
  broken: number;
  pending: number;
}

/**
 * Takes the rows rather than the whole {@link McpStatus}: counting has nothing to do with which
 * event the roster came from, and asking for the seq would make every caller carry one to get a
 * total.
 */
export function summarize(status: Pick<McpStatus, "servers">): McpSummary {
  let connected = 0;
  let broken = 0;
  let pending = 0;
  for (const server of status.servers) {
    if (server.status === "connected") connected += 1;
    else if (server.status === "failed" || server.status === "needs-auth") broken += 1;
    else if (server.status === "pending") pending += 1;
  }
  return { total: status.servers.length, connected, broken, pending };
}

/** Problems first, then by name — the order a person scanning for what is wrong wants. */
export function sortForDisplay(servers: readonly McpServerRow[]): McpServerRow[] {
  const rank = (status: string) => {
    const at = MCP_STATUS_ORDER.indexOf(status);
    return at === -1 ? MCP_STATUS_ORDER.length : at;
  };
  return [...servers].sort(
    (a, b) => rank(a.status) - rank(b.status) || a.name.localeCompare(b.name),
  );
}

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const clean = String(value).replace(/\s+/gu, " ").trim();
  if (clean === "") return undefined;
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function dataOf(event: SessionEventMsg): Record<string, unknown> {
  const data = event.event.data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}
