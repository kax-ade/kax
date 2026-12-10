import { describe, expect, it } from "vitest";
import { codexExecCalls, codexExecResults } from "./codexExec.js";

import {
  describeTool,
  formatDuration,
  headerTarget,
  isLongOutput,
  parseShellOutput,
  summarizeRun,
  toolOutcome,
} from "./tool-kind.js";

describe("describeTool", () => {
  it("matches results emitted in Promise input order and counts the contained commands", () => {
    const inputs = '[tools.exec_command({cmd: "first"}), tools.exec_command({cmd: "second"})]';
    const values = [{ chunk_id: "a", output: "first output", wall_time_seconds: 1, exit_code: 0 }, { chunk_id: "b", output: "second output", wall_time_seconds: 2, exit_code: 1 }];
    for (const method of ["all", "allSettled"]) {
      const records = method === "all" ? values : values.map((value) => ({ status: "fulfilled", value }));
      for (const script of [
        `text(await Promise.${method}(${inputs}));`,
        `const results = await Promise.${method}(${inputs}); text(results);`,
        `const results = await Promise.${method}(${inputs}); results.forEach(text);`,
        `const results = await Promise.${method}(${inputs}); results.forEach((result) => text(result));`,
        `const results = await Promise.${method}(${inputs}); for (const result of results) text(result);`,
      ]) {
        const calls = codexExecCalls(script);
        expect(calls.map((call) => call.outputIndex)).toEqual([0, 1]);
        const output = `Script completed\nWall time: 1.2 seconds\nOutput:\n\n${JSON.stringify(records)}`;
        expect(codexExecResults(output, 2, true)).toEqual(values.map((result) => ({ result, isError: false })));
        expect(summarizeRun([{ toolName: "exec", argsText: JSON.stringify({ input: script }), result: output }])).toMatchObject({ count: 2, counts: { ran: 2 }, failed: true });
      }
    }
    const rejected = [{ status: "fulfilled", value: values[0] }, { status: "rejected", reason: "failed to launch" }];
    expect(codexExecResults(JSON.stringify(rejected), 2, true)[1]).toEqual({ result: "failed to launch", isError: true });
    for (const script of [
      `const results = await Promise.all(${inputs}); results.reverse().forEach(text);`,
      `const results = await Promise.all(${inputs}); results.forEach((result) => text("changed"));`,
      `const results = await Promise.all(${inputs}); text(results[1]); text(results[0]);`,
      `await Promise.all([tools.exec_command({cmd: "first"}).then(text), tools.exec_command({cmd: "second"}).then(text)]);`,
    ]) expect(codexExecCalls(script).map((call) => call.outputIndex)).toEqual([undefined, undefined]);
  });
  it("matches indexed Promise results without assigning partial or unindexed output", () => {
    const first = { i: 0, status: "fulfilled", value: { chunk_id: "a", output: "first", wall_time_seconds: 1.2, exit_code: 0 } };
    const second = { i: 1, status: "fulfilled", value: { chunk_id: "b", output: "second", wall_time_seconds: 2.3, exit_code: 1 } };
    const output = [second, first].map((item) => JSON.stringify(item)).join("\n");
    const framed = `Script completed\nWall time: 2.4 seconds\nOutput:\n\n${output}`;
    expect(codexExecResults(framed, 2)).toEqual([{ result: first.value, isError: false }, { result: second.value, isError: false }]);
    expect(codexExecResults(output, 2)).toEqual([{ result: first.value, isError: false }, { result: second.value, isError: false }]);
    for (const separator of ["", "\n\n", "\r\n"]) {
      const pretty = [second, first].map((item) => JSON.stringify(item, null, 2)).join(separator);
      expect(codexExecResults(pretty, 2)).toEqual([{ result: first.value, isError: false }, { result: second.value, isError: false }]);
    }
    expect(codexExecResults([{ type: "text", text: output }], 2)).toHaveLength(2);
    expect(codexExecCalls('text(await tools.exec_command({cmd: "first"})); text(await tools.exec_command({cmd: "second"}));').map((call) => call.outputIndex)).toEqual([0, 1]);
    expect(codexExecCalls('const results = await Promise.all([tools.exec_command({cmd: "first"}), tools.exec_command({cmd: "second"})]); text(results);').map((call) => call.outputIndex)).toEqual([0, 1]);
    expect(codexExecResults([first.value, second.value].map((item) => JSON.stringify(item)).join("\n"), 2, true)).toEqual([{ result: first.value, isError: false }, { result: second.value, isError: false }]);
    for (const invalid of [JSON.stringify(first), JSON.stringify([first, first]), "first\nsecond", JSON.stringify([first.value, second.value]), `${JSON.stringify(first)};${JSON.stringify(second)}`, `${output}\nwarning`]) {
      expect(codexExecResults(invalid, 2)).toEqual([]);
    }
    expect(toolOutcome("shell", second.value, false, undefined)).toMatchObject({ output: "second", exitCode: 1, durationMs: 2300, failed: true });
    expect(toolOutcome("shell", JSON.stringify(first.value), false, undefined)).toMatchObject({ output: "first", exitCode: 0, durationMs: 1200, failed: false });
    expect(toolOutcome("shell", `Script completed\nWall time: 1.3 seconds\nOutput:\n\n${JSON.stringify(first.value)}`, false, undefined)).toMatchObject({ output: "first", durationMs: 1200 });
    expect(summarizeRun([{ toolName: "exec", argsText: JSON.stringify({ input: 'await Promise.allSettled([tools.exec_command({cmd: "first"}), tools.exec_command({cmd: "second"})]);' }), result: output }]).failed).toBe(true);
  });
  it("counts commands without counting the polling operations inside their wrapper", () => {
    const summary = summarizeRun([{ toolName: "exec", argsText: JSON.stringify({ input:
      'await tools.exec_command({cmd: "pnpm test"}); await tools.write_stdin({session_id: 1, chars: ""}); await tools.write_stdin({session_id: 1, chars: "yes"});',
    }), result: "finished" }]);
    expect(summary.counts).toEqual({ ran: 1 });
    expect(summary.allShell).toBe(true);
  });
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
    expect(describeTool("run_command", { CommandLine: "git status", WaitMsBeforeAsync: 5000 })).toMatchObject({ kind: "shell", verb: "ran", command: "git status", target: "git status" });
  });

  it("regulates Antigravity tools to the CADRE format used by Claude and Codex", () => {
    expect(describeTool("read_file", { Path: "D:\\cadre\\AGENTS.md", StartLine: 1 })).toMatchObject({
      kind: "read", verb: "read", filePath: "D:\\cadre\\AGENTS.md", keep: "tail",
    });
    expect(describeTool("edit_file", { Path: "D:\\cadre\\src\\a.ts", Target: "x", Replacement: "y" })).toMatchObject({
      kind: "edit", verb: "edited", filePath: "D:\\cadre\\src\\a.ts", keep: "tail",
    });
    expect(describeTool("write_file", { Path: "D:\\cadre\\src\\new.ts", Content: "hi" }, undefined, "Created file.")).toMatchObject({
      kind: "edit", verb: "created", filePath: "D:\\cadre\\src\\new.ts", keep: "tail",
    });
    expect(describeTool("write_file", { Path: "D:\\cadre\\src\\log.txt", Content: "line\n", Append: true })).toMatchObject({
      kind: "edit", verb: "edited", filePath: "D:\\cadre\\src\\log.txt",
    });
    expect(describeTool("search_web", { query: "tauri webview" })).toMatchObject({
      kind: "web", verb: "searchedWeb", target: "tauri webview",
    });
    expect(describeTool("call_mcp_tool", { ServerName: "overleaf", ToolName: "list_files", Arguments: {} })).toMatchObject({
      kind: "mcp", verb: "called", target: "overleaf.list_files",
    });
    expect(describeTool("list_resources", { ServerName: "overleaf" })).toMatchObject({
      kind: "mcp", verb: "called", target: "overleaf.list_resources",
    });
    expect(describeTool("read_resource", { ServerName: "overleaf", Uri: "overleaf://main.tex" })).toMatchObject({
      kind: "mcp", verb: "called", target: "overleaf.read_resource",
    });
    expect(describeTool("invoke_subagent", { Role: "Codebase Researcher", TypeName: "research", Prompt: "Find callers" })).toMatchObject({
      kind: "agent", verb: "delegated", target: "Codebase Researcher",
    });
    // Antigravity IDE tool spellings
    expect(describeTool("view_file", { AbsolutePath: "/repo/a.ts" })).toMatchObject({
      kind: "read", verb: "read", filePath: "/repo/a.ts",
    });
    expect(describeTool("list_dir", { DirectoryPath: "/repo/src" })).toMatchObject({
      kind: "read", verb: "read", target: "/repo/src",
    });
    expect(describeTool("grep_search", { Query: "describeTool" })).toMatchObject({
      kind: "search", verb: "searched", target: "describeTool",
    });
    expect(describeTool("find_by_name", { Pattern: "*.rs" })).toMatchObject({
      kind: "search", verb: "searched", target: "*.rs",
    });
    expect(describeTool("read_url_content", { Url: "https://example.dev/docs" })).toMatchObject({
      kind: "web", verb: "fetched", target: "https://example.dev/docs",
    });
    expect(describeTool("write_to_file", { TargetFile: "/repo/new.ts", CodeContent: "export {};\n" })).toMatchObject({
      kind: "edit", verb: "created", filePath: "/repo/new.ts",
    });
    expect(describeTool("replace_file_content", { TargetFile: "/repo/a.ts", TargetContent: "a", ReplacementContent: "b" })).toMatchObject({
      kind: "edit", verb: "edited", filePath: "/repo/a.ts",
    });
    // Live ACP fallback when a tool title is free-form and carries an ACP kind.
    expect(describeTool("Read package.json", { path: "package.json" }, { cadre: { acpKind: "read" } })).toMatchObject({
      kind: "read", verb: "read", target: "package.json", filePath: "package.json",
    });
    expect(describeTool("Run tests", { command: "pnpm test" }, { cadre: { acpKind: "execute" } })).toMatchObject({
      kind: "shell", verb: "ran", target: "pnpm test", command: "pnpm test",
    });
  });

  it("gives every kind in the brief its own icon and verb", () => {
    expect(describeTool("Read", { file_path: "/a/b.ts" })).toMatchObject({ kind: "read", verb: "read", filePath: "/a/b.ts", keep: "tail" });
    expect(describeTool("view_image", { path: "/a/shot.png" })).toMatchObject({ kind: "read", verb: "viewed", filePath: "/a/shot.png" });
    expect(describeTool("Edit", { file_path: "a.ts" })).toMatchObject({ kind: "edit", verb: "edited" });
    expect(describeTool("Write", { file_path: "a.ts" })).toMatchObject({ kind: "edit", verb: "created" });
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

  it("labels the activities inside modern Codex exec calls", () => {
    const script = 'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n-a\\n+b\\n*** End Patch"));';
    expect(describeTool("exec", script)).toMatchObject({
      kind: "edit", verb: "edited", filePath: "src/a.ts",
      activities: [{ kind: "edit", target: "src/a.ts" }],
    });
    const command = describeTool("functions.exec", 'text(await tools.exec_command({cmd: "pnpm test", workdir: "/repo"}));');
    expect(command.activities).toEqual([describeTool("exec_command", { cmd: "pnpm test", workdir: "/repo" })]);
    expect(command.command).toBeUndefined();
    expect(describeTool("functions.apply_patch", "*** Update File: src/a.ts")).toMatchObject({ kind: "edit", filePath: "src/a.ts" });
    expect(describeTool("exec", { input: script })).toEqual(describeTool("exec", script));
    expect(describeTool("functions.exec", { input: 'await tools.exec_command({cmd: "pnpm test"});' })).toMatchObject({ activities: [{ kind: "shell", command: "pnpm test" }] });
  });

  it("uses a syntax parser rather than treating text in comments or strings as calls", () => {
    const script = '// tools.apply_patch("fake")\nconst note = "tools.apply_patch(fake)";\ntext(await tools.exec_command({cmd: "echo done"}));';
    expect(describeTool("exec", script).activities).toHaveLength(1);
    expect(describeTool("exec", script).activities?.[0]).toMatchObject({ kind: "shell", target: "echo done" });
    expect(describeTool("exec", "await tools.apply_patch(")).toMatchObject({ kind: "other", target: "exec" });
    expect(describeTool("exec", 'text("no tools")')).toMatchObject({ kind: "other", target: "exec" });
  });

  it("never evaluates dynamic arguments, but keeps the tool's known activity", () => {
    const script = 'await tools.exec_command({cmd: (() => { throw new Error("must never run"); })()});\nawait tools.apply_patch(patch);';
    expect(describeTool("exec", script).activities).toMatchObject([{ kind: "shell" }, { kind: "edit" }]);
    expect(describeTool("exec", script).activities?.[0]?.target).toBeUndefined();
    expect(describeTool("exec", script).activities?.[1]?.filePath).toBeUndefined();
  });

  it("decodes static templates and bracket notation without losing source order", () => {
    const script = 'await tools["apply_patch"](`*** Update File: src/a.ts`);\nawait Promise.all([tools.exec_command({cmd: "pnpm test"}), tools.view_image({path: "/shot.png"})]);';
    expect(describeTool("exec", script).activities).toMatchObject([
      { kind: "edit", filePath: "src/a.ts" }, { kind: "shell", command: "pnpm test" }, { kind: "read", filePath: "/shot.png" },
    ]);
  });

  it("falls back rather than omitting indirect or shadowed tool calls", () => {
    for (const indirect of [
      'const {exec_command: run} = tools; await run({cmd: "pnpm test"});',
      'const alias = tools; await alias.exec_command({cmd: "pnpm test"});',
      'await tools[name]({cmd: "pnpm test"});',
      'function f(tools) { tools.exec_command({cmd: "pnpm test"}); }',
    ]) {
      expect(describeTool("exec", `await tools.view_image({path: "/shot.png"}); ${indirect}`)).toMatchObject({ kind: "other", target: "exec" });
    }
  });

  it("caches syntax results and bounds input size without interpreting non-JSON literals", () => {
    const script = 'await tools.exec_command({cmd: 1n, env: /x/});';
    const parsed = codexExecCalls(script);
    expect(codexExecCalls(script)).toBe(parsed);
    expect(parsed).toEqual([{ name: "exec_command", input: { cmd: undefined, env: undefined } }]);
    expect(codexExecCalls(" ".repeat(128_001))).toEqual([]);
  });
});

describe("headerTarget", () => {
  it("keeps a long path's filename and a long command's program", () => {
    const path = `/${"deep/".repeat(40)}App.tsx`;
    const cut = headerTarget(describeTool("Read", { file_path: path }))!;
    expect(cut).toBe("App.tsx");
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

  it("strips Antigravity run_command bookkeeping headers, exit code, and duration", () => {
    const ok = "Created At: 2026-12-08T13:36:59+08:00\nCompleted At: 2026-12-08T13:37:06+08:00\nCommand exited with code 0.\n\nCommand output:\nhello\n";
    expect(parseShellOutput(ok, false)).toEqual({ output: "hello\n", exitCode: 0, durationMs: 7000 });
    const fail = "Created At: 2026-12-08T13:43:07+08:00\nCompleted At: 2026-12-08T13:43:08+08:00\nCommand exited with code 1.\n\nCommand output:\nfatal\n";
    expect(toolOutcome("shell", fail, false, undefined)).toMatchObject({ failed: true, exitCode: 1, durationMs: 1000, output: "fatal\n" });
    const empty = "Created At: 2026-12-08T13:39:25+08:00\nCompleted At: 2026-12-08T13:39:26+08:00\nCommand exited with code 0.\n\nNo output from the command.";
    expect(parseShellOutput(empty, false)).toEqual({ output: "", exitCode: 0, durationMs: 1000 });
    const trunc = "Created At: 2026-12-08T13:39:13+08:00\nCompleted At: 2026-12-08T13:39:18+08:00\nThe tool's output was truncated due to being too long. See file:///tmp/out.txt.\n\nHere is a preview with the middle of the output truncated:\nCommand exited with code 2.\n\nCommand output:\nbody\n";
    expect(parseShellOutput(trunc, false)).toMatchObject({ exitCode: 2, durationMs: 5000 });
    expect(parseShellOutput(trunc, false).output).toContain("file:///tmp/out.txt");
    expect(parseShellOutput(trunc, false).output).toContain("body\n");
    expect(parseShellOutput(trunc, false).output).not.toContain("Command exited with code");
  });

  it("marks an unfolded Antigravity background run_command as running while leaving other tools settled", () => {
    const bg = "Tool is running as a background task with task id: conv-1/task-34\nTask logs are available at: file:///tmp/task-34.log";
    expect(toolOutcome("shell", bg, false, undefined, "run_command")).toMatchObject({ running: true, failed: false, output: bg });
    expect(toolOutcome("shell", bg, false, undefined, "Bash")).toMatchObject({ running: false, failed: false, output: bg });
    expect(toolOutcome("other", bg, false, undefined, "schedule")).toMatchObject({ running: false, failed: false, output: bg });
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
      order: ["ran"],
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

  it("counts nested commands and edited files as separate operations", () => {
    const script = 'await tools.apply_patch("*** Update File: src/a.ts\\n*** Update File: src/b.ts");\nawait tools.exec_command({cmd: "pnpm test"});';
    expect(summarizeRun([call("exec", { argsText: JSON.stringify(script) }), call("apply_patch", { argsText: JSON.stringify("*** Update File: src/a.ts") })])).toMatchObject({
      count: 4, counts: { edited: 2, ran: 1 }, allShell: false,
    });
  });
  it("counts Antigravity tool bursts like Claude and Codex runs", () => {
    const summary = summarizeRun([
      { toolName: "run_command", argsText: JSON.stringify({ CommandLine: "git status" }), result: "ok" },
      { toolName: "read_file", argsText: JSON.stringify({ Path: "D:\\cadre\\AGENTS.md" }), result: "1: hi" },
      { toolName: "edit_file", argsText: JSON.stringify({ Path: "D:\\cadre\\a.ts", Target: "a", Replacement: "b" }), result: "ok" },
      { toolName: "write_file", argsText: JSON.stringify({ Path: "D:\\cadre\\b.ts", Content: "x" }), result: "Created file." },
    ]);
    expect(summary).toMatchObject({ count: 4, counts: { ran: 1, read: 1, edited: 1, created: 1 }, allShell: false, failed: false });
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
