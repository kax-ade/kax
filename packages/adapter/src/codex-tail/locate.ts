import { basename } from "node:path";
import type { MirrorLocation } from "../claude-tail/locate.js";
import { firstLine } from "../internal/firstLine.js";

const ULID_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** CADRE's own spawned Codex sessions, which are never hidden from the roster.
 *
 * `codex app-server` takes `originator` from the `clientInfo.name` of the initialize request,
 * and the app-server adapter sends `"cadre"` (`codex-app-server/adapter.ts`), so this already
 * holds for every session CADRE starts — measured, not assumed. Stated explicitly so the
 * property survives an adapter that moves to an exec-shaped transport, where the rule below
 * would otherwise swallow it. */
const CADRE_ORIGINATOR = "cadre";

/** Invocation modes that are not a human at a prompt.
 *
 * `codex resume` hides these unless asked with `--include-non-interactive`; `cli` (the TUI)
 * and `vscode` (app-server) are kept. Deliberately a **reject**-list rather than an
 * accept-list: a rollout whose `source` is unrecognised or absent stays visible, so files
 * written before the field existed keep working and a future mode is not silently dropped.
 * `vscode` was itself discovered only by measuring what app-server writes. */
const NON_INTERACTIVE_SOURCES = new Set(["exec", "mcp"]);

/** Derive mirror metadata from a Codex rollout path. The trailing UUID in the
 * filename is the session/thread id (== session_meta.payload.id == resume id);
 * cwd comes from the session_meta first line. */
export async function locateCodex(path: string): Promise<MirrorLocation | null> {
  const m = ULID_RE.exec(basename(path));
  if (!m) return null;
  const sessionId = m[1];
  const first = await firstLine(path);
  if (!first) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first);
  } catch {
    return null;
  }
  // `JSON.parse` succeeds on `null`, `3` and `"x"`, and field access on those throws — which would
  // reject the whole sweep rather than this one file.
  if (typeof parsed !== "object" || parsed === null) return null;
  const rec = parsed as {
    type?: unknown;
    payload?: { cwd?: unknown; originator?: unknown; source?: unknown; thread_source?: unknown };
  };
  if (rec.type !== "session_meta") return null;
  const payload = rec.payload;
  // Unconditional: a subagent thread inherits its parent's originator, so a CADRE session that
  // spawns one produces `originator: "cadre"` on an agent-generated rollout. The exception below
  // is about the *transport* CADRE drives, not about what kind of thread this is.
  if (payload?.thread_source === "subagent") return null;
  if (payload?.originator !== CADRE_ORIGINATOR) {
    if (typeof payload?.source === "string" && NON_INTERACTIVE_SOURCES.has(payload.source)) return null;
  }
  const cwd = payload?.cwd;
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  return { vendor: "codex", sessionId, resumeId: sessionId, cwd };
}

