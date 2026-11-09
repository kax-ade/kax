/**
 * A stand-in `claude` that records how it was launched, then answers the SDK's handshake.
 *
 * # Why a process and not an injected `query`
 *
 * `session.test.mjs` injects `query` and reads the options object, which proves what the host
 * *hands* the SDK. It cannot prove what the SDK *does* with it — and the two have differed: the
 * SDK's `env` option replaces `process.env` rather than extending it, which no options-object
 * assertion can see. This is what the SDK spawns when `pathToClaudeCodeExecutable` names it (a
 * `.mjs` path is run with `node`), so its argv and environment are the real ones.
 *
 * # What it records
 *
 * Its argv and the environment variables the tests ask about, written synchronously to the file
 * named by `CADRE_FAKE_CLAUDE_RECORD` **before** it reads a byte — so the record exists by the time
 * the SDK's handshake can have completed.
 *
 * # What it answers
 *
 * `control_request/initialize` with a one-model list, which is enough for `initializationResult()`
 * to resolve and the host's `start` to reply. Every other control request is acknowledged with an
 * empty success. It never emits a message and never runs a turn.
 *
 * # What it asks, when told to
 *
 * With `CADRE_FAKE_CLAUDE_ASK` set to a JSON `can_use_tool` request body, it sends that request once
 * the handshake is answered — the CLI asking for a permission — and writes the SDK's answer to the
 * file named by `CADRE_FAKE_CLAUDE_ANSWER`. That is the far end of the approval path: what the CLI
 * itself would receive, after the daemon's reply has crossed the host and the SDK.
 *
 * # What it refuses, when told to
 *
 * With `CADRE_FAKE_CLAUDE_REJECT` set to a control subtype, that subtype is answered the way a CLI
 * too old to know it does: a `control_response` of `subtype: "error"` whose `error` carries the
 * vendor's wording. That is the far end of the mid-session model-change path, and the only way to
 * reach it offline — a build that has the subtype cannot be made to forget it.
 */

import { renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const RECORDED_ENV = ["CLAUDE_CODE_ENTRYPOINT", "CADRE_FAKE_CLAUDE_MARKER", "PATH"];

/**
 * Write whole or not at all. The tests poll for these files from another process, and
 * `writeFileSync` creates the file before it fills it, so a reader could see it empty and fail in
 * `JSON.parse`. A rename is atomic on one filesystem. (Raised by an independent review.)
 */
function publish(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

const record = process.env.CADRE_FAKE_CLAUDE_RECORD;
if (record !== undefined && record !== "") {
  publish(
    record,
    JSON.stringify({
      argv: process.argv.slice(2),
      env: Object.fromEntries(RECORDED_ENV.map((key) => [key, process.env[key] ?? null])),
    }),
  );
}

const reply = (requestId, response) =>
  process.stdout.write(
    `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response } })}\n`,
  );

const ASK_ID = "fake-claude-ask-1";
const ask = process.env.CADRE_FAKE_CLAUDE_ASK;
const answerPath = process.env.CADRE_FAKE_CLAUDE_ANSWER;
/** A control subtype to answer as an unknown one. See the header. */
const reject = process.env.CADRE_FAKE_CLAUDE_REJECT ?? "";
/**
 * The rejection's text, when it should *not* be the vendor's "unsupported" wording — a control that
 * failed for some other reason, which must stay an error rather than being classified as a refusal.
 */
const rejectWith = process.env.CADRE_FAKE_CLAUDE_REJECT_WITH ?? "";

/**
 * The vendor's own wording for a subtype the build does not know, matched on the prefix by
 * `src/session.mjs`. Reproduced here rather than imported: this file is a stand-in for a `claude`
 * binary, and a real one would not import CADRE's source.
 */
const errorReply = (requestId, error) =>
  process.stdout.write(
    `${JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: requestId, error } })}\n`,
  );

createInterface({ input: process.stdin }).on("line", (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  if (frame?.type === "user" && process.env.CADRE_FAKE_CLAUDE_INPUT) {
    publish(process.env.CADRE_FAKE_CLAUDE_INPUT, JSON.stringify(frame));
    process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", result: "capture received", user_message_uuid: frame.uuid })}\n`);
    return;
  }
  if (frame?.type === "control_response" && frame.response?.request_id === ASK_ID) {
    if (answerPath !== undefined && answerPath !== "") publish(answerPath, JSON.stringify(frame.response));
    return;
  }
  if (frame?.type !== "control_request") return;
  if (frame.request?.subtype === "initialize") {
    reply(frame.request_id, {
      commands: [],
      models: [{ value: "fake-model", displayName: "Fake", description: "a stand-in" }],
      account: { tokenSource: "none" },
    });
    if (ask !== undefined && ask !== "") {
      process.stdout.write(
        `${JSON.stringify({ type: "control_request", request_id: ASK_ID, request: { subtype: "can_use_tool", ...JSON.parse(ask) } })}\n`,
      );
    }
    return;
  }
  if (reject !== "" && frame.request?.subtype === reject) {
    errorReply(
      frame.request_id,
      rejectWith !== "" ? rejectWith : `Unsupported control request subtype: ${frame.request.subtype}`,
    );
    return;
  }
  reply(frame.request_id, {});
});
