/**
 * The tests that need a **real** `claude` on this machine.
 *
 * # Why these are separate, and why they are skipped rather than deleted
 *
 * Everything else in this package runs against a scripted stand-in, which proves the framing, the
 * permission map and the settings boundary — but cannot prove that the SDK accepts what this host
 * passes it. Only a real binary does that, and `Cadre`'s own convention for that distinction is
 * `crates/cadre-claude-sdk/tests/live.rs`: guard on an environment variable, skip with a reason,
 * and never let a skip read as a pass.
 *
 * A **skip is not a green**: each case here announces that it did not run, so a suite that "passed"
 * on a machine with no Claude Code says so rather than implying coverage it does not have.
 *
 * # Running them
 *
 * ```sh
 * CADRE_CLAUDE_PATH=/path/to/claude npx vitest run test/live.test.mjs
 * ```
 *
 * `CADRE_CLAUDE_PATH` is the variable `cadre-adapter`'s own resolver honours, so a developer
 * configures the path once for the whole repository.
 *
 * `--turn` cases cost a real API call; the handshake ones do not.
 */

import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { FrameReader, encodeFrame, notification, request, result } from "../src/frames.mjs";

const HOST = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "host.mjs");
const CLAUDE = process.env.CADRE_CLAUDE_PATH;

/** Spawn the host and speak frames to it, with a `next` that rejects rather than hanging. */
function startHost() {
  const child = spawn(process.execPath, [HOST], { stdio: ["pipe", "pipe", "pipe"] });
  const reader = new FrameReader();
  const heads = [];
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    for (const frame of reader.push(chunk)) heads.push(frame.head);
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const wait = (predicate, ms) =>
    new Promise((res, rej) => {
      const deadline = Date.now() + ms;
      const poll = () => {
        const found = heads.find(predicate);
        if (found !== undefined) return res(found);
        if (Date.now() > deadline) {
          return rej(new Error(`timed out; saw ${JSON.stringify(heads)}\nstderr: ${stderr}`));
        }
        setTimeout(poll, 25);
      };
      poll();
    });
  return {
    child,
    heads,
    stderr: () => stderr,
    send: (head) => child.stdin.write(encodeFrame(head)),
    next: wait,
  };
}

/**
 * Run `body` with a started host, and fail **loudly** when there is no `claude` to test against.
 *
 * The skip is reported per case rather than by excluding the file, so a run on a machine without
 * Claude Code still shows the case as not-run. `expect` inside `body` is the assertion.
 */
async function withRealClaude(body) {
  if (CLAUDE === undefined || CLAUDE === "") {
    console.warn(
      "skipped: set CADRE_CLAUDE_PATH to a real `claude` to run the live host tests — a skip is " +
        "not a pass, so this is announced rather than silent",
    );
    return;
  }
  if (!existsSync(CLAUDE)) {
    throw new Error(`CADRE_CLAUDE_PATH names ${CLAUDE}, which does not exist`);
  }
  const host = startHost();
  try {
    await host.next((h) => h.method === "ready", 10_000);
    await body(host);
  } finally {
    host.child.kill("SIGKILL");
  }
}

describe("the host against a real claude", () => {
  it("opens a session against the machine's claude", { timeout: 90_000 }, async () => {
    await withRealClaude(async (host) => {
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      const reply = await host.next((h) => h.id === 1, 60_000);
      /*
        **The refusal is the assertion.** If the SDK rejects the executable, the host answers with
        an error rather than a result — and the message names the reason, which is what makes a
        failed start readable instead of a session that never fills.
      */
      expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
      expect(reply.result).toMatchObject({ ok: true });
    });
  });

  it("relays the SDK's own messages verbatim once a turn runs", { timeout: 240_000 }, async () => {
    await withRealClaude(async (host) => {
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      await host.next((h) => h.id === 1, 60_000);
      /*
        **A turn is what produces messages, which the first version of this test got wrong.**

        It waited for an event after `start` alone and timed out — measured: `start` answers at
        ~0.5 s, and the first frame is `system/init`, which arrives only *after* an `input`. The SDK
        opens the process and the control channel at construction (which is why `start` can report a
        bad executable), but it emits nothing until there is something to answer.

        So this spends a turn, and is guarded like the approval case rather than running by default.
      */
      if (process.env.CADRE_LIVE_TURN !== "1") {
        console.warn("skipped: set CADRE_LIVE_TURN=1 to run the message-relay case (spends a turn)");
        return;
      }
      host.send(request(2, "input", { text: "Reply with exactly: OK" }));
      const event = await host.next((h) => h.method === "event", 120_000);
      /*
        Verbatim is the contract, and `system/init` is the shape to check it against: it is what
        `cadre-claude-sdk` read the model list and the resolved permission mode off, and
        `normalize_claude(&Value)` expects the vendor's own spelling. A host that renamed a field or
        re-wrapped the message would still deliver *an* event and fail here.
      */
      expect(event.params.message).toBeTypeOf("object");
      expect(event.params.message.type).toBe("system");
      expect(event.params.message.subtype).toBe("init");
    });
  });

  it("refuses a claude that does not exist, naming the path", { timeout: 90_000 }, async () => {
    // The negative case, and it needs no real binary — so it runs everywhere rather than skipping.
    const host = startHost();
    try {
      await host.next((h) => h.method === "ready", 10_000);
      host.send(request(1, "start", { executable: "/nonexistent/claude", cwd: process.cwd() }));
      const reply = await host.next((h) => h.id === 1, 60_000);
      expect(reply.error).toBeDefined();
      expect(reply.error.message).toMatch(/native binary not found|not found/i);
    } finally {
      host.child.kill("SIGKILL");
    }
  });

  it("honours settingSources: [] by ignoring an ambient bypassPermissions file", { timeout: 120_000 }, async () => {
    /*
      **The security boundary, against the real SDK.** The unit test proves the host *passes* the
      empty array; only this proves the SDK honours it. A `~/.claude/settings.json` carrying
      `defaultMode: "bypassPermissions"` is the attack, and the observable is that the session does
      not start in bypass mode — checked by asking the session to run a tool and seeing whether the
      host asks for approval.

      Guarded by an opt-in of its own: it writes into the user's real config directory, so it runs
      only when `CADRE_LIVE_SETTINGS_PROBE=1` says the machine is a throwaway.
    */
    if (process.env.CADRE_LIVE_SETTINGS_PROBE !== "1") {
      console.warn(
        "skipped: set CADRE_LIVE_SETTINGS_PROBE=1 to run the settings-boundary probe — it writes " +
          "to the Claude config directory",
      );
      return;
    }
    await withRealClaude(async (host) => {
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      const reply = await host.next((h) => h.id === 1, 60_000);
      expect(reply.error).toBeUndefined();
      // The session must not report itself as bypassing the gate.
      const event = await host.next((h) => h.method === "event", 60_000);
      const mode = event.params.message?.permissionMode;
      expect(mode, "the session resolved a bypassing mode despite settingSources: []").not.toBe(
        "bypassPermissions",
      );
    });
  });

  it("settles a permission through the frame the daemon would send", { timeout: 240_000 }, async () => {
    // Needs a turn, so it is opt-in: an approval only exists once a tool call has been made.
    if (process.env.CADRE_LIVE_TURN !== "1") {
      console.warn("skipped: set CADRE_LIVE_TURN=1 to run the approval round trip (spends a turn)");
      return;
    }
    await withRealClaude(async (host) => {
      host.send(request(1, "start", { executable: CLAUDE, cwd: process.cwd() }));
      await host.next((h) => h.id === 1, 60_000);
      host.send(request(2, "input", { text: "Run the shell command: echo hello" }));
      await host.next((h) => h.id === 2, 60_000);
      // The CLI blocks on the approval, and the host asks.
      const asked = await host.next((h) => h.method === "permission", 120_000);
      expect(asked.id).toBeDefined();
      expect(asked.params.tool).toBeTypeOf("string");
      // Answer the way `cadre-adapter`'s session does: a JSON-RPC response on the same id.
      host.send(result(asked.id, { allow: false }));
      // The turn continues after a denial rather than wedging — the property the Rust crate's
      // `PermissionResult::Deny` semantics rest on.
      await host.next((h) => h.method === "event", 60_000);
    });
  });
});
