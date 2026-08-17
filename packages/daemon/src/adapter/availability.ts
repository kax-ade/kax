import { createAvailabilityProbe, type AdapterAvailability } from "./internal/availability.js";
import {
  defaultClaudeExecutableDeps,
  resolveClaudeExecutable,
  type ClaudeExecutableDeps,
} from "./claude/executable.js";
import { resolveCodexAppServerCommand } from "./codex-app-server/executable.js";
import { defaultCodexPathDeps, type CodexPathDeps } from "./codex-sdk/executable.js";

/**
 * Can this machine launch each vendor's CLI — one probe per **executable**, not per adapter.
 *
 * Availability is a property of the program, and several adapters drive the same one: the Claude SDK
 * adapter and the PTY adapter both need `claude`, and both Codex adapters need `codex`. Sharing a
 * probe per executable is therefore both the honest model and the cheap one — one `PATH` walk and one
 * memo for a vendor however many adapters are registered for it.
 */

/**
 * The `claude` probe, over injectable deps so "this machine has no Claude Code" is a test rather than
 * a machine.
 *
 * Exactly the resolution the deleted `ClaudeAdapter.start()` performed, and that
 * `crates/cadre-adapter` performs today — `CADRE_CLAUDE_PATH`, then `claude` on `PATH` excluding
 * batch shims, then `@anthropic-ai/claude-agent-sdk`'s bundled platform binary — so
 * an "available" here means the same spawn would have found something, and an "unavailable" carries
 * the message that spawn would have failed with.
 */
export function claudeAvailabilityProbe(
  deps: ClaudeExecutableDeps = defaultClaudeExecutableDeps(),
): () => AdapterAvailability {
  return createAvailabilityProbe({ resolve: () => resolveClaudeExecutable(deps) });
}

/**
 * The `codex` probe: `CADRE_CODEX_PATH`, then `codex` on `PATH` excluding batch shims.
 *
 * **This is `codex-app-server`'s resolution, and that choice is deliberate.** `codex-app-server` is
 * the adapter an unpinned `session.spawn --vendor codex` uses (`DEFAULT_ADAPTER_BY_VENDOR`), so it is
 * what "can this machine run codex?" has to mean. Its own last resort — a bare `codex` spawn, letting
 * the OS resolve what this walk deliberately will not (relative `PATH` entries, Windows app-execution
 * aliases) — is reported as unavailable *with the prepared reason*, because a bare spawn on a machine
 * where the walk found nothing is overwhelmingly an `ENOENT` and the alternative is to claim an
 * install that is not there.
 *
 * **The accepted limitation.** The non-default `codex-sdk` adapter can additionally fall back to the
 * binary vendored inside `@openai/codex` — which resolves in a workspace install and not in the
 * packaged engine — and this probe cannot see it. Seeing it would mean either an `await import` of the
 * SDK (this probe is called from synchronous advertisement paths, and a daemon deliberately does not
 * load the SDK until the first spawn) or a second copy of the SDK's platform-package table to drift
 * against ours. So on a machine with no `codex` on `PATH` but a workspace-installed SDK, `codex` is
 * reported unavailable while `--adapter codex-sdk` would still start: the default path's answer,
 * which is the one the status line is asked about.
 */
export function codexAvailabilityProbe(
  deps: CodexPathDeps = defaultCodexPathDeps(),
): () => AdapterAvailability {
  return createAvailabilityProbe({
    resolve: () => {
      const resolved = resolveCodexAppServerCommand(deps);
      // `lookupFailure` is exactly this message, prepared at resolution time precisely because the
      // bare-spawn last resort cannot fail at resolution.
      if (resolved.lookupFailure !== null) throw new Error(resolved.lookupFailure);
      return resolved.command;
    },
  });
}

/** The process-wide `claude` probe, shared by every adapter that spawns it. */
export const claudeAvailability = claudeAvailabilityProbe();

/** The process-wide `codex` probe, shared by every adapter that spawns it. */
export const codexAvailability = codexAvailabilityProbe();
