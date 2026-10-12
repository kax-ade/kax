import { describe, expect, it } from "vitest";

import {
  describeTool,
  formatDuration,
  headerTarget,
  isLongOutput,
  parseShellOutput,
  summarizeRun,
  thinkingHeadline,
  toolOutcome,
} from "./tool-kind.js";

describe("describeTool", () => {
  it("reads a shell call the way each vendor spells it", () => {
    // Claude, the Codex rollout (`exec_command` with `cmd`, `shell` with an argv), the app-server.
    expect(describeTool("Bash", { command: "cargo test" })).toMatchObject({ kind: "shell", verb: "ran", command: "cargo test" });
    expect(describeTool("exec_command", { cmd: "pwd", max_output_tokens: 1000 })).toMatchObject({ kind: "shell", command: "pwd" });
    expect(describeTool("shell", { command: ["bash", "-lc", "ls -la"] })).toMatchObject({ kind: "shell", command: "ls -la" });
    expect(describeTool("shell", { command: ["git", "status"] })).toMatchObject({ command: "git status" });
    // An argv element with a space is quoted, or the line would name a different invocation.
    expect(describeTool("shell", { command: ["printf", "%s", "a b", "it's"] })).toMatchObject({ command: "printf %s 'a b' 'it'\\''s'" });
    expect(describeTool("shell_command", { command: "ls", workdir: "/x" })).toMatchObject({ kind: "shell", command: "ls" });
    expect(describeTool("commandExecution", { command: "pnpm test" })).toMatchObject({ kind: "shell", command: "pnpm test" });
  });

  it("gives every kind in the brief its own icon and verb", () => {
    expect(describeTool("Read", { file_path: "/a/b.ts" })).toMatchObject({ kind: "read", verb: "read", filePath: "/a/b.ts", keep: "tail" });
    expect(describeTool("view_image", { path: "/a/shot.png" })).toMatchObject({ kind: "read", verb: "viewed", filePath: "/a/shot.png" });
    expect(describeTool("Edit", { file_path: "a.ts" })).toMatchObject({ kind: "edit", verb: "edited" });
    expect(describeTool("Write", { file_path: "a.ts" })).toMatchObject({ kind: "edit", verb: "wrote" });
    expect(describeTool("Grep", { pattern: "TODO" })).toMatchObject({ kind: "search", target: "TODO" });
    expect(describeTool("WebSearch", { query: "tauri" })).toMatchObject({ kind: "web", verb: "searchedWeb", target: "tauri" });
    expect(describeTool("WebFetch", { url: "https://x.dev/a" })).toMatchObject({ kind: "web", verb: "fetched" });
    expect(describeTool("mcp__github__search_code", {})).toMatchObject({ kind: "mcp", verb: "called", target: "github.search_code" });
    expect(describeTool("Agent", { description: "Refactor the parser" })).toMatchObject({ kind: "agent", target: "Refactor the parser" });
    expect(describeTool("spawn_agent", { message: "Write the migration" })).toMatchObject({ kind: "agent", target: "Write the migration" });
    expect(describeTool("Summarize", { target: "x" })).toMatchObject({ kind: "other", verb: "used", target: "Summarize" });
  });

  it("names the files an apply_patch body touches", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** Add File: src/b.ts\n*** End Patch";
    expect(describeTool("apply_patch", patch)).toMatchObject({ kind: "edit", target: "src/a.ts (+1)", filePath: "src/a.ts" });
  });

  /**
   * A Codex read is a shell command (`sed -n`, `cat`, `rg`), and Codex parses it itself. A command
   * that parses as exactly one read, search or listing is drawn the way Claude's `Read`, `Grep` and
   * `LS` are; the command line stays in the card.
   */
  it("draws a Codex command the vendor parsed as one read, search or listing like Claude's", () => {
    const read = { command: "sed -n '1,200p' src/a.ts", commandActions: [{ type: "read", command: "sed -n '1,200p' src/a.ts", name: "a.ts", path: "src/a.ts" }] };
    expect(describeTool("commandExecution", read)).toMatchObject({
      kind: "read", verb: "read", target: "src/a.ts", filePath: "src/a.ts", command: "sed -n '1,200p' src/a.ts",
    });
    const search = { command: "rg -n TODO src", commandActions: [{ type: "search", command: "rg -n TODO src", query: "TODO", path: "src" }] };
    expect(describeTool("commandExecution", search)).toMatchObject({ kind: "search", verb: "searched", target: "TODO" });
    const list = { command: "ls", commandActions: [{ type: "listFiles", command: "ls", path: null }] };
    expect(describeTool("commandExecution", list)).toMatchObject({ kind: "search", target: "ls" });
  });

  it("links a relative read to the file under the command's own cwd", () => {
    const action = (path: string) => [{ type: "read", command: `cat ${path}`, name: "a.ts", path }];
    expect(describeTool("commandExecution", { command: "cat src/a.ts", cwd: "/repo/sub", commandActions: action("src/a.ts") })).toMatchObject({
      target: "src/a.ts", filePath: "/repo/sub/src/a.ts",
    });
    expect(describeTool("commandExecution", { command: "cat ./a.ts", cwd: "C:\\work\\cadre", commandActions: action("./a.ts") })).toMatchObject({
      filePath: "C:\\work\\cadre\\a.ts",
    });
    // Absolute already, or nowhere to resolve it from: as written.
    expect(describeTool("commandExecution", { command: "cat /etc/hosts", cwd: "/repo", commandActions: action("/etc/hosts") })).toMatchObject({ filePath: "/etc/hosts" });
    expect(describeTool("commandExecution", { command: "cat a.ts", commandActions: action("a.ts") })).toMatchObject({ filePath: "a.ts" });
  });

  it("names a Codex fileChange by its first file, as an Edit or apply_patch row is named", () => {
    const changes = [{ path: "/p/a.rs", kind: { type: "update" }, diff: "" }, { path: "/p/b.rs", kind: { type: "add" }, diff: "" }];
    expect(describeTool("fileChange", { changes })).toMatchObject({
      kind: "edit", verb: "edited", target: "/p/a.rs (+1)", filePath: "/p/a.rs", files: ["/p/a.rs", "/p/b.rs"],
    });
    expect(describeTool("fileChange", { changes: changes.slice(0, 1) })).toMatchObject({ target: "/p/a.rs", filePath: "/p/a.rs" });
  });

  it("keeps a command that is more than one action, or an unknown one, as a command", () => {
    // `cat a && rm b` is a read *and* a deletion; calling it a read would hide the deletion.
    const two = { command: "cat a && rm b", commandActions: [{ type: "read", command: "cat a", name: "a", path: "a" }, { type: "unknown", command: "rm b" }] };
    expect(describeTool("commandExecution", two)).toMatchObject({ kind: "shell", verb: "ran", command: "cat a && rm b" });
    const unknown = { command: "false", commandActions: [{ type: "unknown", command: "false" }] };
    expect(describeTool("commandExecution", unknown)).toMatchObject({ kind: "shell" });
  });

  it("names a Codex web search by its query, its first query, or the page it opened", () => {
    expect(describeTool("web_search", { type: "search", query: "rust stable" })).toMatchObject({ kind: "web", target: "rust stable" });
    expect(describeTool("web_search", { type: "search", queries: ["a", "b"] })).toMatchObject({ target: "a" });
    expect(describeTool("web_search", { type: "open_page", url: "https://doc.rust-lang.org" })).toMatchObject({ target: "https://doc.rust-lang.org" });
  });
});

describe("headerTarget", () => {
  it("keeps a long path's filename and a long command's program", () => {
    const path = `/${"deep/".repeat(40)}App.tsx`;
    const cut = headerTarget(describeTool("Read", { file_path: path }))!;
    expect(cut.startsWith("…")).toBe(true);
    expect(cut.endsWith("App.tsx")).toBe(true);
    const command = `cargo test ${"--flag ".repeat(40)}`;
    // Whole: CSS cuts the end of a command, which is the end worth losing.
    expect(headerTarget(describeTool("Bash", { command }))).toBe(command.trim().replace(/\s+/gu, " "));
  });
});

describe("parseShellOutput", () => {
  it("takes Claude's `Exit code N` line off a failed result", () => {
    expect(parseShellOutput("Exit code 128\nfatal: not a git repository", true)).toEqual({
      output: "fatal: not a git repository",
      exitCode: 128,
    });
    // A successful command may print those words itself; they are output then.
    expect(parseShellOutput("Exit code 3\n", false)).toEqual({ output: "Exit code 3\n" });
  });

  it("takes the Codex exec_command bookkeeping header off every result", () => {
    const raw = "Chunk ID: 116888\nWall time: 1.2500 seconds\nProcess exited with code 2\nOriginal token count: 6\nOutput:\nboom\n";
    expect(parseShellOutput(raw, false)).toEqual({ output: "boom\n", exitCode: 2, durationMs: 1250 });
  });

  it("leaves real output that merely contains the word alone", () => {
    const raw = "building the thing\nOutput:\nnot a header";
    expect(parseShellOutput(raw, false)).toEqual({ output: raw });
    // Capitalised `Key: value` lines are not enough; only the fields Codex writes are bookkeeping.
    const build = "Error: compilation failed\nOutput:\ndetails";
    expect(parseShellOutput(build, false)).toEqual({ output: build });
    expect(parseShellOutput("Exit code 123suffix\nx", true)).toEqual({ output: "Exit code 123suffix\nx" });
  });

  it("reads the older Codex shell header, `Exit code: N`, as well", () => {
    expect(parseShellOutput("Exit code: 1\nWall time: 0.2 seconds\nOutput:\nboom", false)).toEqual({
      output: "boom",
      exitCode: 1,
      durationMs: 200,
    });
  });

  // A code-mode `exec` cell's own header, off a real rollout: it used to be shown verbatim above
  // every result, because `Script completed` was not one of the fields this recognised.
  it("takes a code-mode cell's header off, and says a failed cell failed", () => {
    expect(parseShellOutput("Script completed\nWall time 0.4 seconds\nOutput:\n\n{\"exit_code\":0}", false)).toEqual({
      output: "\n{\"exit_code\":0}",
      durationMs: 400,
    });
    expect(parseShellOutput("Script failed\nWall time 0.0 seconds\nOutput:\n\nScript error:\nboom", false)).toEqual({
      output: "\nScript error:\nboom",
      durationMs: 0,
      failed: true,
    });
    expect(toolOutcome("other", "Script failed\nWall time 0.1 seconds\nOutput:\nboom", false, undefined).failed).toBe(true);
    // An exit code off the wire outranks a line the output might have printed itself.
    const zero = { cadre: { exitCode: 0 } };
    expect(toolOutcome("shell", "Script failed\nWall time 0.1 seconds\nOutput:\nlog", false, zero).failed).toBe(false);
  });
});

describe("toolOutcome", () => {
  it("fails on a non-zero exit code even when the vendor did not flag the error", () => {
    const outcome = toolOutcome("shell", "Wall time: 0 seconds\nProcess exited with code 1\nOutput:\nno\n", false, undefined);
    expect(outcome).toMatchObject({ running: false, failed: true, exitCode: 1, output: "no\n" });
  });

  it("prefers the wire's exit code and duration over anything parsed", () => {
    const outcome = toolOutcome("shell", "ok", false, { cadre: { exitCode: 0, durationMs: 42 } });
    expect(outcome).toMatchObject({ failed: false, exitCode: 0, durationMs: 42 });
  });

  it("is running until a result arrives", () => {
    expect(toolOutcome("shell", undefined, undefined, undefined)).toMatchObject({ running: true, failed: false });
  });
});

describe("summarizeRun", () => {
  const call = (toolName: string, extra: Record<string, unknown> = {}) => ({
    type: "tool-call",
    toolName,
    argsText: JSON.stringify({ command: "ls" }),
    result: "ok",
    ...extra,
  });

  it("says commands only when every call ran one", () => {
    expect(summarizeRun([call("Bash"), call("exec_command")])).toEqual({
      count: 2,
      counts: { ran: 2 },
      allShell: true,
      inFlight: false,
      failed: false,
    });
    expect(summarizeRun([call("Bash"), call("Read")]).allShell).toBe(false);
  });

  it("reports a call in flight and a failed one", () => {
    const summary = summarizeRun([call("Bash", { result: undefined }), call("Bash", { isError: true })]);
    expect(summary).toMatchObject({ inFlight: true, failed: true });
  });
});

describe("formatDuration and isLongOutput", () => {
  it("formats a duration at the scale it was measured in", () => {
    expect(formatDuration(undefined)).toBeUndefined();
    expect(formatDuration(0)).toBeUndefined();
    expect(formatDuration(850)).toBe("850ms");
    expect(formatDuration(4200)).toBe("4.2s");
    expect(formatDuration(185_000)).toBe("3m 05s");
  });

  it("caps output by lines or by characters", () => {
    expect(isLongOutput("a\n".repeat(5))).toBe(false);
    expect(isLongOutput("a\n".repeat(20))).toBe(true);
    expect(isLongOutput("x".repeat(2000))).toBe(true);
  });
});

describe("thinkingHeadline", () => {
  const thought = (...segments: string[]) => ({ segments, startedAt: "", endedAt: "" });

  it("takes the latest segment, and a Codex summary's bold title", () => {
    expect(thinkingHeadline(thought("**Old**", "**Locating the runtime**\n\nDetail."))).toEqual({
      line: "Locating the runtime",
      full: "**Locating the runtime**\n\nDetail.",
    });
    expect(thinkingHeadline(thought("\n\nFirst real line\nsecond"))?.line).toBe("First real line");
  });

  it("removes markdown delimiters but keeps literal characters", () => {
    expect(thinkingHeadline(thought("Checking `foo_bar` when n > 0 in C#"))?.line).toBe("Checking foo_bar when n > 0 in C#");
    expect(thinkingHeadline(thought("## Plan: **wire** the __ack__"))?.line).toBe("Plan: wire the ack");
  });

  it("says nothing for an empty or unreadable thought, so the header falls back", () => {
    expect(thinkingHeadline(thought("   ", ""))).toBeUndefined();
    expect(thinkingHeadline(undefined)).toBeUndefined();
    expect(thinkingHeadline({ segments: "nope" })).toBeUndefined();
  });
});
