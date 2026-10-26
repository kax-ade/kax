#!/usr/bin/env node
/**
 * The Claude host: `cadred`'s child process, driving the Agent SDK over `cadre_plugin_ipc` frames.
 *
 * # What this process is, and what it is not
 *
 * It is **the SDK's process**. It owns one `query()` and relays what the SDK produces, verbatim, as
 * frames. It is not a second adapter: it knows nothing about CADRE's normalized event log, its
 * session model, or which tool call means what. Everything above the pipe is the Rust side's, which
 * is what keeps `normalize_claude(&Value)` unchanged and the daemon unaware that Claude now arrives
 * through Node.
 *
 * It is also **not** a resolver. It never searches for `claude`; the path arrives on `start` and
 * goes straight to `pathToClaudeCodeExecutable`. The SDK has no `PATH` fallback (its own error
 * message says so), and CADRE's Rust resolver already owns "which claude" — `CADRE_CLAUDE_PATH`,
 * the PATH walk, and the npm-shim refusal. Two answers to that question is how the packaged engine
 * broke before.
 *
 * # JSON-RPC, so the Rust side can reuse its correlator
 *
 * The three shapes are the three `crates/cadre-adapter/src/jsonrpc/` already handles: a request
 * (`start`/`input`/`control`/`close`, answered on their id), a notification (`event`/`closed`,
 * answered by nobody), and a **server request** (`permission`, which the daemon answers). Modelling
 * the permission as a plain request is what lets an approval arrive minutes later from another
 * machine without a timer anywhere: the id is held by the correlator, not by this process.
 *
 * # stdin is the protocol and stdout is the protocol
 *
 * Nothing else may be written to stdout — a stray `console.log` corrupts the frame stream. All
 * diagnostics go to stderr, which the supervision layer captures and surfaces.
 */

import process from "node:process";
import { FrameReader, METHOD, error, notification, result, writeFrame } from "./frames.mjs";
import { Session } from "./session.mjs";

/** stderr only. stdout carries frames; a stray write there corrupts the stream. */
function log(fields) {
  process.stderr.write(`[claude-host] ${JSON.stringify(fields)}\n`);
}

/*
  `result` and `error` in `frames.mjs` *build* a reply; these *send* one. Keeping the two apart is
  what lets the builder be a pure function, and the first cut of this file got it wrong in the one
  way that is invisible: it called the builders and discarded them, so the host answered nothing and
  a caller waited for ever on a request that had already been handled.
*/
const reply = (id, value) => writeFrame(process.stdout, result(id, value));
const refuse = (id, message) => writeFrame(process.stdout, error(id, message));

async function main() {
  const reader = new FrameReader();
  let session;
  /*
    The session emits notifications from its own callbacks — which is where the permission requests
    come from. They are requests, so they carry an id the daemon answers.
  */
  const emit = (frame) => writeFrame(process.stdout, frame);

  const handle = async (head) => {
    const { id, method, params = {} } = head ?? {};
    switch (method) {
      case METHOD.START: {
        if (session !== undefined) {
          refuse(id, "this host drives one session; it has already been started");
          return;
        }
        try {
          session = new Session(emit);
          /*
            The handshake's own result goes back with the reply, because the model list lives in it.
            The Rust side files that list against the executable it resolved, and it has to be the
            *same* spawn's answer rather than a second one: a `claude` that upgraded itself between
            two calls would have the old build's list filed under the new build's identity, where it
            reads as current for ever.
          */
          const init = await session.start({
            executable: params.executable,
            cwd: params.cwd,
            env: params.env,
            model: params.model,
            permissionMode: params.permissionMode,
            resume: params.resume,
            forkSession: params.forkSession,
            resumeSessionAt: params.resumeSessionAt,
            settings: params.settings,
            /*
              **Forwarded, and the omission cost a whole fix.** The Rust side merges the ambient and
              session MCP layers and puts the result here; this line was missing, so the value was
              dropped one layer below the code that produced it. The Rust fix looked complete because
              its test exercised the merge *helper* — which was correct — while the forwarding path
              was not. An end-to-end assertion is the only thing that catches the second half.
            */
            mcpServers: params.mcpServers,
            // Forwarded for the same reason, and pinned by the same kind of test: `host.test.mjs`
            // reads it back off the argv of the process the SDK spawned.
            extraArgs: params.extraArgs,
            // The MCP server whose calls CADRE's daemon gates itself; see `Session#onPermission`.
            daemonToolServer: params.daemonToolServer,
            // The read-only tools of a server the daemon injected; see `Session#onPermission`.
            autoAllowedTools: params.autoAllowedTools,
            // Plugin skills, a directory the daemon wrote; see `Session#start`.
            skillsDir: params.skillsDir,
          });
          /*
            `permissionMode` is the mode the session was **launched** in, which is not always the
            one asked for: a bypass the CLI would refuse as root starts as `default`. The Rust side
            reads it to know whether the vendor or CADRE's own gate is answering (#1417).
          */
          reply(id, { ok: true, init, permissionMode: session.permissionMode ?? null });
        } catch (err) {
          /*
            A refusal, reported — never a silent nothing. The common case is a `claude` that will
            not run, and naming it here is what lets the daemon say why rather than showing a pane
            that never fills.
          */
          session = undefined;
          refuse(id, String(err?.message ?? err));
        }
        return;
      }
      case METHOD.INPUT: {
        if (session === undefined) return refuse(id, "no session has been started");
        try {
          reply(id, { ok: true, ...session.input(params.text, params.uuid) });
        } catch (err) {
          refuse(id, String(err?.message ?? err));
        }
        return;
      }
      case METHOD.CONTROL: {
        if (session === undefined) return refuse(id, "no session has been started");
        try {
          reply(id, await session.control(params.control, params.value));
        } catch (err) {
          refuse(id, String(err?.message ?? err));
        }
        return;
      }
      case METHOD.CLOSE: {
        await session?.close();
        reply(id, { ok: true });
        // The last thing this process does. `cadred` treats exit as the end either way, so a close
        // that reported success and then stayed alive would be a process to reap by hand.
        process.exit(0);
        break;
      }
      default:
        /*
          An unknown method is refused **by name** rather than ignored. A silent no-op would look to
          the Rust side like a request that never completed.
        */
        refuse(id, `unsupported method: ${String(method)}`);
    }
  };

  /**
   * Answer a permission the session asked about.
   *
   * The daemon sends this as a JSON-RPC **response** on the id the host used — the same shape
   * `JsonRpcClient` correlates on the other side. `error` means the daemon could not decide (a
   * withdrawal, a session that ended), which settles the promise as `null`: the SDK's own "no
   * decision", so the CLI falls back to its configured mode rather than the model waiting forever.
   */
  const answer = (head) => {
    if (session === undefined) return;
    const { id, result: value, error: failure } = head;
    if (failure !== undefined) {
      log({ op: "permission", id, refused: failure?.message });
      session.answer(id, { allow: false, message: failure?.message ?? "the decision could not be made" });
      return;
    }
    session.answer(id, {
      allow: value?.allow === true,
      scope: value?.scope,
      message: value?.message,
      /*
        **An answered question's replacement input.** The Rust side builds it — question text mapped
        to the chosen labels, which is the shape the CLI's `AskUserQuestion` requires — and without
        this line the SDK would receive a bare `{behavior: "allow"}` and the model would see the
        question answered with nothing.
      */
      updatedInput: value?.updatedInput,
    });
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
      const head = frame.head ?? {};
      // A reply to a request *we* sent is an answer, not a new request. `method` is what tells them
      // apart — the same rule `JsonRpcMessage::from_value` applies on the Rust side.
      if (head.method === undefined && head.id !== undefined) {
        answer(head);
        continue;
      }
      // Sequential by construction: `handle` is async, so a second frame cannot overtake the first.
      void handle(head).catch((err) => {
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
  writeFrame(process.stdout, notification("ready"));
}

main().catch((err) => {
  process.stderr.write(`[claude-host] fatal: ${String(err?.stack ?? err)}\n`);
  process.exit(1);
});
