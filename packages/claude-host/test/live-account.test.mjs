/**
 * The live case that needs an **authenticated** `claude`, apart from the ones that do not.
 *
 * # Why it has a file of its own
 *
 * `.github/workflows/vendor-drift.yml` runs `live.test.mjs` on a runner with no Anthropic account
 * and fails if any case in it was skipped — a skip is not a pass. This case cannot run there: an
 * approval only exists once the model has asked for a tool, and a session with no account never
 * reaches the model. Left in `live.test.mjs` it would be skipped on every drift run, and the job
 * could then either ignore skips (and stop noticing a gate that broke) or never be green. So it lives
 * here, where nothing scheduled runs it — the same split the deleted `cadre-claude-sdk/tests/live.rs`
 * drew between its credential-free pair and `live_permission_round_trip`.
 *
 * # Running it
 *
 * ```sh
 * CADRE_CLAUDE_PATH=/path/to/claude CADRE_LIVE_TURN=1 npx vitest run test/live-account.test.mjs
 * ```
 *
 * It costs one cheap turn on the account the CLI is signed in to.
 */

import { describe, expect, it } from "vitest";
import { request, result } from "../src/frames.mjs";
import { CLAUDE, nextFrom, withRealClaude } from "./live-support.mjs";

describe("the host against an authenticated claude", () => {
  it("settles a permission through the frame the daemon would send", { timeout: 240_000 }, async (ctx) => {
    // Needs a turn, so it is opt-in: an approval only exists once a tool call has been made.
    if (process.env.CADRE_LIVE_TURN !== "1") {
      return ctx.skip();
    }
    await withRealClaude(ctx, async (host) => {
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      await host.next((h) => h.id === 1, 60_000);
      host.send(request(2, "input", { text: "Run the shell command: echo hello" }));
      await host.next((h) => h.id === 2, 60_000);
      // The CLI blocks on the approval, and the host asks.
      const asked = await host.next((h) => h.method === "permission", 120_000);
      expect(asked.id).toBeDefined();
      expect(asked.params.tool).toBeTypeOf("string");
      /*
        **The boundary is taken before the answer, and the final wait is measured from it.**
        `host.next()` searches the whole retained history, so "any event" was already satisfied by
        the frames the turn emitted *before* it asked for permission — the assertion would have held
        with the answer deleted. Measuring from here means only frames caused by the denial can
        satisfy it. (Raised by an independent review.)
      */
      const before = host.heads.length;
      // Answer the way `cadre-adapter`'s session does: a JSON-RPC response on the same id.
      host.send(result(asked.id, { allow: false }));
      // The turn continues after a denial rather than wedging — the property the Rust crate's
      // `PermissionResult::Deny` semantics rest on.
      const after = await nextFrom(host, before, (h) => h.method === "event", 60_000);
      /*
        And it must be a **result**, not merely some later frame: `result` is the CLI's end-of-turn
        record, which is the one thing that cannot arrive unless the denial was accepted and the
        turn was allowed to finish.
      */
      const terminal = await nextFrom(
        host,
        before,
        (h) => h.params?.message?.type === "result",
        120_000,
      );
      expect(after).toBeDefined();
      expect(terminal.params.message.type).toBe("result");
    });
  });
});
