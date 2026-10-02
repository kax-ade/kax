#!/usr/bin/env node
/**
 * The Claude host: `cadred`'s child process, driving the Agent SDK over `cadre_plugin_ipc` frames.
 *
 * # What this process is, and what it is not
 *
 * It is **the SDK's process**. It owns one `query()` and relays what the SDK produces, verbatim,
 * as frames. It is not a second adapter: it knows nothing about CADRE's normalized event log, its
 * session model, or which tool call means what. Everything above the pipe is the Rust side's, which
 * is what keeps `normalize_claude(&Value)` unchanged and the daemon unaware that Claude now arrives
 * through Node.
 *
 * It is also **not** a resolver. It never searches for `claude`; the path arrives on `host/start`
 * and is passed straight to `pathToClaudeCodeExecutable`. The SDK has no `PATH` fallback (its own
 * error message says so), and CADRE's Rust resolver already owns "which claude" — `CADRE_CLAUDE_PATH`,
 * the PATH walk, and the npm-shim refusal. Two answers to that question is how the packaged engine
 * broke before.
 *
 * # stdin is the protocol and stdout is the protocol
 *
 * Nothing else may be written to stdout — a stray `console.log` corrupts the frame stream. All
 * diagnostics go to stderr, which the supervision layer captures and surfaces.
 */

import process from "node:process";
import { FrameReader, OP, EVENT, writeFrame } from "./frames.mjs";
import { Session } from "./session.mjs";

/** stderr only. stdout carries frames; a stray write there corrupts the stream. */
function log(fields) {
  process.stderr.write(`[claude-host] ${JSON.stringify(fields)}\n`);
}

function reply(id, body) {
  writeFrame(process.stdout, { id, ...body });
}

function fail(id, reason) {
  writeFrame(process.stdout, { id, ok: false, reason });
}

async function main() {
  const reader = new FrameReader();
  let session;
  /*
    The session emits frames from its own callbacks, which is where the permission requests come
    from — they are not replies to anything, so they carry no request id.
  */
  const emit = (frame) => writeFrame(process.stdout, frame);

  const handle = async ({ head }) => {
    const { id, op } = head ?? {};
    switch (op) {
      case OP.START: {
        if (session !== undefined) {
          fail(id, "this host drives one session; it has already been started");
          return;
        }
        try {
          session = new Session(emit);
          await session.start({
            executable: head.executable,
            cwd: head.cwd,
            env: head.env,
            model: head.model,
            permissionMode: head.permissionMode,
            resume: head.resume,
            forkSession: head.forkSession,
            resumeSessionAt: head.resumeSessionAt,
            settings: head.settings,
          });
          reply(id, { ok: true });
        } catch (err) {
          /*
            A refusal, reported — never a silent nothing. The common case is a `claude` that will
            not run, and naming it here is what lets the daemon say why rather than showing a pane
            that never fills.
          */
          session = undefined;
          fail(id, String(err?.message ?? err));
        }
        return;
      }
      case OP.INPUT: {
        if (session === undefined) return fail(id, "no session has been started");
        try {
          reply(id, { ok: true, ...session.input(head.text) });
        } catch (err) {
          fail(id, String(err?.message ?? err));
        }
        return;
      }
      case OP.ANSWER: {
        if (session === undefined) return fail(id, "no session has been started");
        const outcome = session.answer(head.requestId, {
          allow: head.allow,
          scope: head.scope,
          message: head.message,
          suggestions: head.suggestions,
        });
        if (outcome.settled) reply(id, { ok: true });
        else fail(id, outcome.reason);
        return;
      }
      case OP.CONTROL: {
        if (session === undefined) return fail(id, "no session has been started");
        try {
          const outcome = await session.control(head.control, head.value);
          reply(id, outcome);
        } catch (err) {
          fail(id, String(err?.message ?? err));
        }
        return;
      }
      case OP.CLOSE: {
        await session?.close();
        reply(id, { ok: true });
        // The last thing this process does. `cadred` treats exit as the end either way, so a close
        // that reported success and then stayed alive would be a process to reap by hand.
        process.exit(0);
      }
      default:
        /*
          An op this build does not know is refused **by name** rather than ignored. A silent no-op
          would look to the Rust side like a request that never completed.
        */
        fail(id, `unsupported op: ${String(op)}`);
    }
  };

  process.stdin.on("data", (chunk) => {
    let frames;
    try {
      frames = reader.push(chunk);
    } catch (err) {
      /*
        A frame that breaks a ceiling ends the connection. Ignoring it would mean reading the stream
        out of sync from that point on — every later frame would be parsed from the wrong offset.
      */
      process.stderr.write(`[claude-host] framing error: ${String(err?.message ?? err)}\n`);
      process.exit(2);
    }
    for (const frame of frames) {
      // Sequential by construction: `handle` is async, so a second frame cannot overtake the first.
      void handle(frame).catch((err) => {
        log({ op: "handler", error: String(err?.message ?? err) });
      });
    }
  });

  process.stdin.on("end", () => {
    // The daemon closed the pipe. Nothing here has a session worth keeping alive without a parent.
    void session?.close().finally(() => process.exit(0));
  });

  // Ready. The Rust side spawns and waits, so saying so is what turns "the process started" into
  // "the protocol is live".
  writeFrame(process.stdout, { op: "host/ready" });
}

main().catch((err) => {
  process.stderr.write(`[claude-host] fatal: ${String(err?.stack ?? err)}\n`);
  process.exit(1);
});

export { EVENT };
