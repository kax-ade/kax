/**
 * The `PreToolUse` hook CADRE installs into a `pty` session, and the shim that runs it.
 *
 * Everything here is a consequence of one measurement report
 * (`docs/superpowers/specs/2026-08-11-pty-approval-hook-spike-findings.md`), so the constraints are
 * recorded beside the code that obeys them rather than left to be rediscovered.
 *
 * ## Why `PreToolUse` and not `PermissionRequest`
 *
 * `PermissionRequest` is shaped exactly like the SDK's `canUseTool` callback and looks like the
 * right event. It is not: measured against `claude 2.1.218` it **does not fire at all under
 * `bypassPermissions`** (spike run `K`), carries **no `tool_use_id`**, renders the CLI's own prompt
 * *concurrently* while the hook waits — so a local human and a remote viewer race for one decision —
 * and **ignores exit 2** (run `M2`), which is the only fail-closed primitive there is.
 * `PreToolUse` fires unconditionally, carries `tool_use_id` (the same id `trackPendingRequest` keys
 * on), shows `⎿ Waiting…` and no prompt while it blocks, and honours `allow`/`deny` against
 * `bypassPermissions` (runs `A`, `B`, `E`, `I`).
 *
 * ## Why a `command` shim and not the `http` hook type
 *
 * The `http` hook type would let cadred be the endpoint with no interpreter start-up per tool call,
 * and it was measured working end to end (run `O`). It is still the wrong choice, because hook
 * failure is **fail-open**: a hook that errors, times out, or cannot reach its endpoint hands the
 * decision back to the session, which under `bypassPermissions` runs the tool (runs `D`, `P2`, `C`).
 * A dead daemon would therefore silently un-gate every tool call — the failure a security control
 * may not have. The one fail-closed primitive is a **`command` hook exiting 2** (run `G`), so the
 * shim is a command hook that exits 2 on connection failure, non-200, malformed reply, missing
 * configuration, or its own deadline.
 *
 * ## Why the shim has no file on disk
 *
 * The spike assumed a shipped `cadre-approve` binary. A file is the weaker answer, three ways:
 *
 * - **It is a code-execution vector.** Whatever writes it decides its path and its permissions, and
 *   a predictable path or a loose mode means another local process can replace the program the CLI
 *   is about to run *as this user*. A per-session generated file is the worst version of that.
 * - **It has to be packaged, and a packaging miss fails open.** `@cadre/adapter` is inlined into
 *   `packages/cli/dist-engine/cadre.js` for the desktop app; an asset that did not get copied beside
 *   it would make the hook exit 127, which is run `D` — the tool runs. A gate that is disabled by a
 *   missing file in exactly one build is worse than no gate, because nothing looks different.
 * - **It differs between dev and prod.** Under vitest this package runs from `src/`, where a `.mjs`
 *   sibling is not where the bundle would put it, so the live tests would exercise a different
 *   delivery path from the one users get.
 *
 * So the program is inlined into the hook command itself: `node -e "eval(Buffer.from('…','base64')
 * .toString('utf8'))"`. Nothing is written, nothing is packaged, and dev, test and packaged builds
 * run byte-identical code.
 *
 * **Base64 rather than the source**, because the command string is handed to a *shell* whose
 * identity is not ours to choose — measured on this machine, Claude Code's hook shell has both
 * `SHELL=…/Git/bin/bash.exe` and `ComSpec=cmd.exe` in scope. The base64 alphabet
 * (`A-Za-z0-9+/=`) contains no character that is special to either `cmd.exe` or POSIX `sh`, so one
 * quoted string is correct in both. Measured end to end against the real CLI: the hook fired, the
 * program ran, and `tool_use_id` came through.
 *
 * ## Why the secret is in the environment and not in the command line
 *
 * Both are readable by another process running as this user; only one is readable by *other* users.
 * A process command line is exposed by `Win32_Process.CommandLine` and by `/proc/pid/cmdline`, while
 * an environment block needs `PROCESS_VM_READ` (Windows) or ownership of `/proc/pid/environ`
 * (Linux). The `--settings` JSON is on the command line by construction, so the token goes in
 * {@link APPROVAL_TOKEN_ENV} instead. See {@link PtyApprovalGate} for what the token can and cannot
 * do — the short version is that it buys the right to *ask* a question, never to answer one.
 */

import { gzipSync } from "node:zlib";

/**
 * The environment the shim reads. Named, exported and asserted in tests, because a rename that
 * missed one side would make every hook exit 2 — a fail-closed break, but a total one.
 */
export const APPROVAL_URL_ENV = "CADRE_APPROVAL_URL";
export const APPROVAL_TOKEN_ENV = "CADRE_APPROVAL_TOKEN";
export const APPROVAL_TIMEOUT_ENV = "CADRE_APPROVAL_TIMEOUT_MS";

/**
 * Which tools a remote human is asked about.
 *
 * **`PreToolUse` fires for every tool call**, including the ones the CLI would have auto-approved
 * (run `C`: a `Bash(echo …)` the CLI runs without prompting still invoked the hook). Gating all of
 * them would put a remote round-trip in front of every `Read` and `Glob` — unusable, and not what
 * an approval is for. The CLI's own rule for "would this have prompted" is not reproducible from a
 * hook payload, so this is a deliberate approximation: everything that writes, executes, or reaches
 * the network, plus every MCP tool, because an MCP tool's name says nothing about what it does.
 *
 * A regex, matched against the tool name by the CLI. Over-asking is the safe direction of error and
 * is the direction this list errs in: a `Bash(ls)` the user had allowlisted still asks.
 *
 * `WebSearch` is here beside `WebFetch` after a review pointed out the inconsistency: the promise
 * this list makes — to the reader of the spawn dialog as well as to whoever reasons about the
 * threat model — is "what writes, executes or reaches the network", and a search query is a string
 * of the agent's choosing leaving the machine. Grouping it with `Read` and `Glob` because it does
 * not touch the filesystem was the wrong axis.
 */
export const DEFAULT_APPROVAL_MATCHER =
  "Bash|Edit|MultiEdit|NotebookEdit|Write|WebFetch|WebSearch|mcp__.*";

/**
 * Three deadlines, ordered, and the ordering is the point (spike §"The design this enables", 4).
 *
 * Claude kills a hook at its configured `timeout` and then **falls through to its normal permission
 * logic**, which under `bypassPermissions` runs the tool. So whoever intends to enforce "nobody
 * answered, refuse" must land before that, or expiry is a race whose losing branch executes the
 * call. Two components each believing they own the deadline is exactly that race.
 *
 * - {@link DEFAULT_APPROVAL_DEADLINE_MS} — the gate answers, with a `deny`, at 600 s.
 * - {@link DEFAULT_SHIM_DEADLINE_MS} — the shim gives up and exits 2 at 700 s, if the gate did not
 *   answer at all (a daemon wedged rather than dead).
 * - {@link DEFAULT_HOOK_TIMEOUT_S} — the CLI kills the hook at 900 s. Reaching this is fail-open and
 *   means both deadlines above failed to fire.
 *
 * 600 s is the CLI's own default hook timeout and comfortably over an hour of a human being away
 * from their desk is *not* what it buys — a request that outlives it is denied, which is the
 * conservative answer. Run `I` measured 700.010 s of real blocking under `"timeout": 900`, so the
 * outer number is inside what was proven rather than extrapolated.
 */
export const DEFAULT_APPROVAL_DEADLINE_MS = 600_000;
export const DEFAULT_SHIM_DEADLINE_MS = 700_000;
export const DEFAULT_HOOK_TIMEOUT_S = 900;

/**
 * How much daylight each deadline must have over the one inside it.
 *
 * Strict ordering alone is not enough, and a review was right about why: `600000 < 600001 < 600002`
 * satisfies `<` and is useless. The outer timers are owned by *other processes* — Claude starts
 * counting before it has launched a node interpreter, and the shim's timer only exists once that
 * interpreter has parsed and run the program — so a margin smaller than process start-up is a
 * margin the outer timer wins, and the outer timer failing first is fail-open. Ten seconds is
 * generously more than a cold `node -e` start on any machine that can run Claude Code at all.
 */
export const MIN_DEADLINE_MARGIN_MS = 10_000;

/**
 * The shim, as source. Runs under `node -e`, so it is CommonJS and has no module of its own.
 *
 * Written as a string rather than a `.ts` module for the reason in the file header: it must reach
 * the CLI as one shell-safe token, and a module would have to be located on disk at runtime. It is
 * not untested for being a string — `approval-hook.test.ts` executes this exact program with the
 * real `node`, against a real listener, and asserts the exit code and the bytes on each path.
 *
 * Every failure exits **2**. That is the whole contract: an exit-2 `PreToolUse` hook blocks the call
 * even under `bypassPermissions` (run `G`), and *anything else* — a throw, a non-zero code that is
 * not 2, no output — hands the decision back to the CLI and the tool runs.
 *
 * `fs.writeSync` rather than `process.stdout.write`: stdout and stderr are pipes here, pipe writes
 * are asynchronous, and `process.exit` does not flush them. A reason that never arrives turns the
 * model's "BLOCKED, because …" into "BLOCKED", and turns this file's tests into flakes.
 *
 * **No backticks and no `${` inside this string.** It is a `String.raw` template, so either one ends
 * the literal or interpolates into it — a syntax error at best, and at worst a program that compiles
 * into something other than what is written here. (Not hypothetical: a review fix added a backticked
 * identifier to a comment in the program and the package stopped compiling.) A test asserts it.
 *
 * **The program carries no comments, and the reasoning for each line lives here instead.** Every
 * byte of this string is gzipped into a command that the CLI prepends *verbatim* to the tool result
 * a model reads whenever the hook exits 2 — so a comment inside the program is a comment inside the
 * error message, forever, at the moment somebody is trying to read it. The five decisions worth
 * recording:
 *
 * 1. **`process.on("uncaughtException" | "unhandledRejection")` routes to exit 2.** Node's default
 *    for an uncaught throw is exit **1**, and 1 is not 2: the CLI reads it as a hook that failed
 *    rather than one that blocked, and falls through to its own permission logic. Every unforeseen
 *    bug therefore has to land on the one code that refuses.
 * 2. **`finish` exits 2 when the write itself failed.** An allow or a deny that hit a closed stdout
 *    would otherwise be `exit 0` with empty output — exactly the shape the CLI reads as "the hook
 *    had nothing to say" and falls through on. A decision that reached nobody is not a decision.
 * 3. **`fs.writeSync`, not `process.stdout.write`.** These are pipes, pipe writes are asynchronous,
 *    and `process.exit` does not flush them. A reason that never arrives turns the model's
 *    "BLOCKED, because …" into "BLOCKED".
 * 4. **The reply is forwarded as received, not re-encoded.** `JSON.stringify` can throw (RangeError,
 *    on a deeply nested value) and that call site sits outside the parse's `try`, so a re-encode is
 *    a route to an uncaught exception and exit 1 — fail-open. The raw bytes were already validated.
 * 5. **`request.setTimeout(limit)` as well as the outer `guard` timer.** The guard covers a stdin
 *    that never ends; the socket timeout covers a gate that accepted the connection and went quiet.
 */
export const APPROVAL_HOOK_PROGRAM = String.raw`
"use strict";
var fs = require("node:fs");
var http = require("node:http");
var endpoint = process.env.CADRE_APPROVAL_URL;
var token = process.env.CADRE_APPROVAL_TOKEN;
var limit = Number(process.env.CADRE_APPROVAL_TIMEOUT_MS);
var settled = false;
function finish(code, text) {
  if (settled) return;
  settled = true;
  var wrote = true;
  try { fs.writeSync(code === 0 ? 1 : 2, text); } catch (e) { wrote = false; }
  process.exit(wrote ? code : 2);
}
function block(why) {
  finish(2, "CADRE refused this tool call: the approval service could not be reached (" + why
    + "). CADRE gates tool calls in this session for a remote reviewer, and a gate it cannot ask is "
    + "a gate that says no. Restore the CADRE daemon and try again.");
}
process.on("uncaughtException", function (e) { block("the approval shim failed: " + (e && e.message)); });
process.on("unhandledRejection", function (e) { block("the approval shim failed: " + String(e)); });
if (!endpoint || !token || !(limit > 0)) block("this session carries no approval endpoint");
var guard = setTimeout(function () { block("no answer within " + limit + "ms"); }, limit);
var body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("error", function (e) { block("the hook payload could not be read: " + e.message); });
process.stdin.on("data", function (chunk) {
  body += chunk;
  if (body.length > 8000000) block("the hook payload is too large to forward");
});
process.stdin.on("end", function () { post(body); });
function post(payload) {
  var request;
  try {
    request = http.request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "x-cadre-approval-token": token
      }
    }, receive);
  } catch (e) { block(e.message); return; }
  request.on("error", function (e) { block(e.message); });
  request.setTimeout(limit, function () { request.destroy(new Error("the approval service went quiet")); });
  request.end(payload);
}
function receive(res) {
  var out = "";
  res.setEncoding("utf8");
  res.on("error", function (e) { block("the reply could not be read: " + e.message); });
  res.on("data", function (chunk) {
    out += chunk;
    if (out.length > 1000000) { res.destroy(); block("the reply is implausibly large"); }
  });
  res.on("end", function () {
    if (res.statusCode !== 200) { block("the approval service answered " + res.statusCode); return; }
    var parsed;
    try { parsed = JSON.parse(out); } catch (e) { block("the reply was not JSON"); return; }
    var decided = parsed && parsed.hookSpecificOutput;
    if (!decided || decided.hookEventName !== "PreToolUse"
      || (decided.permissionDecision !== "allow" && decided.permissionDecision !== "deny")) {
      block("the reply carried no decision");
      return;
    }
    clearTimeout(guard);
    finish(0, out);
  });
}
`;

/**
 * The hook command, quoted for whichever shell the CLI hands it to.
 *
 * `process.execPath` rather than a bare `node`: the interpreter that is *running cadred* is the one
 * guaranteed to exist, and resolving `node` from the child's `PATH` would make the gate depend on a
 * variable an agent can rewrite — a hijack whose success looks exactly like fail-open.
 *
 * Both arguments are wrapped in double quotes, which is correct in `cmd.exe` and in POSIX `sh` for
 * the two strings involved: a Windows executable path (backslashes are literal inside double quotes
 * in `sh`, and there is no `$` or backtick in a node install path) and a base64 blob.
 *
 * **Gzipped before base64, and that is a legibility fix rather than a size one.** Measured against
 * the real CLI: when the hook exits 2, Claude Code puts the *whole command string* into the tool
 * result the model reads — `PreToolUse:Bash hook error: ["…node.exe" -e "…"]: CADRE refused this
 * tool call…`. So every byte of this command is prepended to the one message a human or a model most
 * needs to understand (the gate was unreachable, the call was refused), on exactly the path where
 * something has already gone wrong. Compression takes that preamble from 3604 characters to 1504.
 * The command line is shorter everywhere else too, which matters on Windows' 32 767-character limit
 * and in every process listing that shows it.
 */
export function approvalHookCommand(execPath: string, program = APPROVAL_HOOK_PROGRAM): string {
  const encoded = gzipSync(Buffer.from(program, "utf8"), { level: 9 }).toString("base64");
  return `"${execPath}" -e "eval(require('node:zlib').gunzipSync(Buffer.from('${encoded}','base64')).toString('utf8'))"`;
}

export interface ApprovalHookSettings {
  hooks: {
    PreToolUse: { matcher: string; hooks: { type: "command"; command: string; timeout: number }[] }[];
  };
}

/**
 * The `--settings` payload for one session.
 *
 * Passed **inline**, not as a file (measured working in spike run `H`): a file would have to be
 * written, secured and cleaned up, and a daemon that died would leave it behind. Hook sources merge
 * additively, so a user's own `PreToolUse` hooks keep running alongside this one, and a CADRE `deny`
 * was measured to win over a concurrent user-level `allow` (run `N`).
 */
export function approvalHookSettings(p: {
  execPath: string;
  matcher?: string;
  timeoutSeconds?: number;
  program?: string;
}): ApprovalHookSettings {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: p.matcher ?? DEFAULT_APPROVAL_MATCHER,
          hooks: [
            {
              type: "command",
              command: approvalHookCommand(p.execPath, p.program ?? APPROVAL_HOOK_PROGRAM),
              timeout: p.timeoutSeconds ?? DEFAULT_HOOK_TIMEOUT_S,
            },
          ],
        },
      ],
    },
  };
}
