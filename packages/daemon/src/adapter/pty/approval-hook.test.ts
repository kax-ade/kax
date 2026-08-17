/**
 * **The shim, executed.** Not a unit test of a string.
 *
 * `APPROVAL_HOOK_PROGRAM` is a JavaScript program that lives in a TypeScript string, so nothing
 * typechecks it and nothing bundles it. What makes that safe is this file: every case below runs the
 * *real* program, through the *real* command string `approvalHookCommand` builds, through a shell,
 * against a real HTTP listener — and asserts the exit code, because the exit code is the entire
 * security contract.
 *
 * **Exit 2 is the only fail-closed answer** (spike run `G`): a `PreToolUse` hook that exits 2 blocks
 * the tool call even under `bypassPermissions`. Anything else — a throw, exit 127, exit 1, a
 * timeout, no output — hands the decision back to the CLI, which under `bypassPermissions` runs the
 * tool (runs `C`, `D`, `P2`). So "the daemon is gone" and "the daemon said no" must produce the same
 * observable result, and the tests that matter here are the failure ones.
 */
import { createServer, type Server } from "node:http";
import { closeSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  APPROVAL_HOOK_PROGRAM, APPROVAL_TIMEOUT_ENV, APPROVAL_TOKEN_ENV, APPROVAL_URL_ENV,
  DEFAULT_APPROVAL_MATCHER, approvalHookCommand, approvalHookSettings,
} from "./approval-hook.js";
import { APPROVAL_PATH, APPROVAL_TOKEN_HEADER } from "./approval-gate.js";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run the hook exactly as Claude Code does: one command string, handed to a shell, payload on stdin.
 *
 * `shell: true` is the point rather than a convenience — the command has to survive whatever quoting
 * the platform's shell applies, and that is the property the base64 encoding exists for.
 */
function runHook(env: Record<string, string>, stdin: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(approvalHookCommand(process.execPath), {
      shell: true,
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

const PAYLOAD = JSON.stringify({
  session_id: "s-1",
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "rm -rf /" },
  tool_use_id: "toolu_01",
});

let server: Server | undefined;

/** A listener that answers every POST with `reply`, and records what it was sent. */
async function listen(reply: (body: string, headers: Record<string, unknown>) => { status: number; body: string })
  : Promise<{ url: string; seen: { body: string; token: unknown; contentType: unknown }[] }> {
  const seen: { body: string; token: unknown; contentType: unknown }[] = [];
  const created = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => { body += c; });
    req.on("end", () => {
      seen.push({
        body,
        token: req.headers[APPROVAL_TOKEN_HEADER],
        contentType: req.headers["content-type"],
      });
      const answer = reply(body, req.headers as Record<string, unknown>);
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body);
    });
  });
  server = created;
  await new Promise<void>((resolve) => created.listen(0, "127.0.0.1", resolve));
  const address = created.address();
  const port = address !== null && typeof address === "object" ? address.port : 0;
  return { url: `http://127.0.0.1:${port}${APPROVAL_PATH}`, seen };
}

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running !== undefined) await new Promise<void>((resolve) => { running.close(() => resolve()); });
});

const allow = JSON.stringify({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
});

describe("the PreToolUse shim", () => {
  it("forwards the payload with its token and returns the decision on stdout", async () => {
    const { url, seen } = await listen(() => ({ status: 200, body: allow }));
    const run = await runHook(
      { [APPROVAL_URL_ENV]: url, [APPROVAL_TOKEN_ENV]: "tok-1", [APPROVAL_TIMEOUT_ENV]: "10000" },
      PAYLOAD,
    );
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(JSON.parse(allow));
    // The payload arrives byte-for-byte: the gate re-reads `tool_use_id` out of it, so a shim that
    // reshaped it would break correlation silently.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.body).toBe(PAYLOAD);
    expect(seen[0]!.token).toBe("tok-1");
    expect(seen[0]!.contentType).toBe("application/json");
  });

  it("carries a deny and its reason through unchanged, and still exits 0", async () => {
    // Exit 0: the *hook* succeeded. The denial is in the JSON, which is what the CLI reads and what
    // reaches the model verbatim (run `B`). Exiting 2 here would work too but would replace CADRE's
    // reason with a hook-error line.
    const denied = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "CADRE: Alice (u-1) denied this tool call in CADRE",
      },
    });
    const { url } = await listen(() => ({ status: 200, body: denied }));
    const run = await runHook(
      { [APPROVAL_URL_ENV]: url, [APPROVAL_TOKEN_ENV]: "t", [APPROVAL_TIMEOUT_ENV]: "10000" },
      PAYLOAD,
    );
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toBe(denied);
  });

  /**
   * **The security property.** The daemon is not there; the tool must not run.
   *
   * Measured in the spike as the failure this shim exists to convert: an `http` hook against a dead
   * endpoint produced `connect ECONNREFUSED` and then `Wrote 1 line to spike-p2.txt` (run `P2`).
   */
  it("exits 2 when the daemon is gone", async () => {
    // A port nothing is listening on. Bound and released, so it is free and almost certainly unused.
    const { url } = await listen(() => ({ status: 200, body: allow }));
    const dead = server;
    server = undefined;
    await new Promise<void>((resolve) => { dead!.close(() => resolve()); });
    const run = await runHook(
      { [APPROVAL_URL_ENV]: url, [APPROVAL_TOKEN_ENV]: "t", [APPROVAL_TIMEOUT_ENV]: "10000" },
      PAYLOAD,
    );
    expect(run.code).toBe(2);
    expect(run.stdout).toBe("");
    // The reason reaches the model, so it has to say what happened and what to do about it.
    expect(run.stderr).toMatch(/CADRE refused this tool call/);
    expect(run.stderr).toMatch(/ECONNREFUSED|connect/i);
  });

  it("exits 2 on a non-200 answer", async () => {
    const { url } = await listen(() => ({ status: 403, body: JSON.stringify({ error: "no" }) }));
    const run = await runHook(
      { [APPROVAL_URL_ENV]: url, [APPROVAL_TOKEN_ENV]: "t", [APPROVAL_TIMEOUT_ENV]: "10000" },
      PAYLOAD,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(/answered 403/);
  });

  it("exits 2 on a reply that is not JSON", async () => {
    const { url } = await listen(() => ({ status: 200, body: "<html>proxy</html>" }));
    const run = await runHook(
      { [APPROVAL_URL_ENV]: url, [APPROVAL_TOKEN_ENV]: "t", [APPROVAL_TIMEOUT_ENV]: "10000" },
      PAYLOAD,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(/not JSON/);
  });

  it("exits 2 on a well-formed reply that carries no decision", async () => {
    const { url } = await listen(() => ({ status: 200, body: JSON.stringify({ hookSpecificOutput: {} }) }));
    const run = await runHook(
      { [APPROVAL_URL_ENV]: url, [APPROVAL_TOKEN_ENV]: "t", [APPROVAL_TIMEOUT_ENV]: "10000" },
      PAYLOAD,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(/no decision/);
  });

  /** A wedged daemon — connected, never answers. The shim's own deadline is what closes this. */
  it("exits 2 when the daemon accepts the request and never answers", async () => {
    const { url } = await listen(() => ({ status: 200, body: allow }));
    // Replace the handler with one that never responds.
    server!.removeAllListeners("request");
    server!.on("request", () => { /* hold the socket open */ });
    const run = await runHook(
      { [APPROVAL_URL_ENV]: url, [APPROVAL_TOKEN_ENV]: "t", [APPROVAL_TIMEOUT_ENV]: "1200" },
      PAYLOAD,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toMatch(/no answer within 1200ms|went quiet/);
  }, 20_000);

  /**
   * **A decision that could not be written is not a decision.**
   *
   * `finish` used to exit with the code it was given even when `fs.writeSync` threw, so an allow or
   * a deny that hit a closed stdout became `exit 0` with empty output — precisely the shape the CLI
   * reads as "the hook had nothing to say" and falls through on. Found by review, and it is the same
   * class as every other failure here: not a wrong answer, a *missing* one.
   *
   * The failure is produced deterministically rather than raced: the **real, unmodified** program
   * runs with its stdout bound to a **read-only** file descriptor, so `fs.writeSync(1, …)` fails
   * with `EBADF` on a run whose HTTP exchange succeeded and whose decision was `allow`. A mock of
   * `finish` would have asserted the mock; this asserts the program.
   *
   * Read-only rather than closed. Closing fd 1 frees the descriptor *number*, and the HTTP socket
   * the program opens a moment later is handed fd 1 — so the "impossible" write succeeds, into the
   * socket, and the test passes while proving nothing. (Measured while writing it.)
   */
  it("exits 2 when the decision cannot be written to stdout", async () => {
    const { url } = await listen(() => ({ status: 200, body: allow }));
    const readOnly = openSync(process.execPath, "r");
    try {
      const run = await new Promise<Run>((resolve, reject) => {
        const child = spawn(approvalHookCommand(process.execPath), {
          shell: true,
          env: {
            ...process.env,
            [APPROVAL_URL_ENV]: url,
            [APPROVAL_TOKEN_ENV]: "t",
            [APPROVAL_TIMEOUT_ENV]: "10000",
          },
          stdio: ["pipe", readOnly, "pipe"],
        });
        let stderr = "";
        child.stderr?.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout: "", stderr }));
        child.stdin?.end(PAYLOAD);
      });
      // An `allow` that reached nobody must not read as an allow.
      expect(run.code).toBe(2);
    } finally {
      closeSync(readOnly);
    }
  });

  /**
   * A hook installed with no endpoint refuses. Reachable by tampering — an attacker who can clear
   * one environment variable would otherwise turn the gate off rather than trip it.
   */
  it("exits 2 when the session carries no endpoint", async () => {
    const envs: Record<string, string>[] = [
      { [APPROVAL_TOKEN_ENV]: "t", [APPROVAL_TIMEOUT_ENV]: "1000" },
      { [APPROVAL_URL_ENV]: "http://127.0.0.1:1/x", [APPROVAL_TIMEOUT_ENV]: "1000" },
      { [APPROVAL_URL_ENV]: "http://127.0.0.1:1/x", [APPROVAL_TOKEN_ENV]: "t" },
    ];
    for (const env of envs) {
      const run = await runHook(env, PAYLOAD);
      expect(run.code, JSON.stringify(env)).toBe(2);
      expect(run.stderr).toMatch(/no approval endpoint/);
    }
  }, 20_000);
});

describe("the hook command and settings", () => {
  it("quotes both arguments and encodes the program shell-safely", () => {
    const command = approvalHookCommand("C:\\Program Files\\nodejs\\node.exe", "console.log(1)");
    expect(command.startsWith(`"C:\\Program Files\\nodejs\\node.exe" -e "`)).toBe(true);
    expect(command.endsWith(`,'base64')).toString('utf8'))"`)).toBe(true);
    // Nothing outside the two quoted strings, and nothing inside them that `cmd.exe` or `sh` treats
    // as syntax. `%` (cmd expansion), `` ` `` and `$` (sh) are the ones that would bite.
    const inner = command.slice(command.indexOf("-e ") + 3);
    expect(inner).not.toMatch(/[%`$]/);
    // The program is a `String.raw` template: a backtick in it ends the literal, and `${` in it
    // interpolates. Both are compile-time failures rather than silent ones, but the check is here
    // because a comment inside the program is exactly where one gets typed by accident.
    expect(APPROVAL_HOOK_PROGRAM).not.toContain("`");
    expect(APPROVAL_HOOK_PROGRAM).not.toContain("${");
    // The payload is base64 and nothing else.
    expect(/'([A-Za-z0-9+/=]+)'/.exec(command)?.[1]).toBeDefined();
  });

  /**
   * The command is **prepended verbatim to the tool result on every fail-closed refusal** — measured
   * against the real CLI: `PreToolUse:Bash hook error: [<command>]: CADRE refused this tool call…`.
   * So its length is context the model pays for on exactly the path where something went wrong, and
   * this is the ceiling that stops it drifting back up.
   */
  it("keeps the command short enough not to bury the refusal it is attached to", () => {
    const command = approvalHookCommand("/usr/bin/node");
    // Uncompressed the same program is 3604 base64 characters; compressed, about 1504.
    expect(command.length).toBeLessThan(1800);
  });

  it("installs one PreToolUse command hook, with the matcher and the outer deadline", () => {
    const settings = approvalHookSettings({ execPath: "/usr/bin/node", timeoutSeconds: 42 });
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    const entry = settings.hooks.PreToolUse[0]!;
    expect(entry.matcher).toBe(DEFAULT_APPROVAL_MATCHER);
    expect(entry.hooks[0]!.type).toBe("command");
    expect(entry.hooks[0]!.timeout).toBe(42);
    // `command`, never `http`: an `http` hook against a dead daemon fails **open** (run `P2`).
    expect(JSON.stringify(settings)).not.toContain('"http"');
  });

  it("gates what writes, executes or reaches the network — and every MCP tool", () => {
    const matcher = new RegExp(`^(?:${DEFAULT_APPROVAL_MATCHER})$`);
    for (const tool of [
      "Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "mcp__db__query",
    ]) {
      expect(matcher.test(tool), `${tool} should be gated`).toBe(true);
    }
    // Read-only tools are not, or a remote human is asked about every `Read` the agent makes and the
    // feature becomes unusable. `PreToolUse` fires for these too (run `C`) — the matcher is the only
    // thing keeping them out.
    for (const tool of ["Read", "Glob", "Grep", "TodoWrite"]) {
      expect(matcher.test(tool), `${tool} should not be gated`).toBe(false);
    }
  });
});
