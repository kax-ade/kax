import { describe, it, expect } from "vitest";
import { PrData } from "@cadre/protocol";
import { normalizeClaudeTranscriptLine } from "./normalize.js";

/**
 * Every fixture below is a real record copied out of a Claude Code 2.1.x
 * transcript (`~/.claude/projects/<slug>/<session>.jsonl`), trimmed only where a
 * payload ran to kilobytes. The envelope fields (uuid/timestamp/cwd/version/…)
 * are kept on a few records so the tests exercise the shape the normalizer
 * actually sees rather than an idealized one.
 */
const line = (record: unknown): string => JSON.stringify(record);
const silent = { onUnknown: () => {} };

describe("normalizeClaudeTranscriptLine", () => {
  it("carries a record patch only on an unambiguous tool result", () => {
    const patch = [{ oldStart: 12, oldLines: 1, newStart: 12, newLines: 1, lines: ["-old", "+new"] }];
    const result = { type: "tool_result", tool_use_id: "edit", content: "updated" };
    const events = (content: unknown[], structuredPatch: unknown) => normalizeClaudeTranscriptLine(line({
      type: "user", message: { content }, toolUseResult: { structuredPatch },
    }));
    expect(events([result], patch)).toEqual([{
      kind: "tool_result", data: { toolCallId: "edit", output: "updated", isError: false, patch },
    }]);
    expect(events([result, { ...result, tool_use_id: "second" }], patch))
      .toEqual([
        { kind: "tool_result", data: { toolCallId: "edit", output: "updated", isError: false } },
        { kind: "tool_result", data: { toolCallId: "second", output: "updated", isError: false } },
      ]);
    expect(events([result], [{ ...patch[0], oldStart: "12" }])[0]!.data).not.toHaveProperty("patch");
    expect(events([result], [{ ...patch[0], lines: ["é".repeat(300_000)] }])[0]!.data).not.toHaveProperty("patch");
  });

  it("emits complete TodoWrite plans beside their correlated tool calls", () => {
    const events = (todos: unknown) => normalizeClaudeTranscriptLine(line({
      type: "assistant", message: {
        content: [{ type: "tool_use", id: "checklist", name: "TodoWrite", input: { todos } }],
      },
    }));
    const todos = [
      { content: "Open the file", status: "completed" },
      { content: "Write the change", status: "in_progress" },
      { content: "Verify the result" },
    ];
    expect(events(todos)).toEqual([
      { kind: "tool_call", data: { toolCallId: "checklist", name: "TodoWrite", input: { todos } } },
      { kind: "plan", data: { entries: [
        { content: "Open the file", priority: "medium", status: "completed" },
        { content: "Write the change", priority: "medium", status: "in_progress" },
        { content: "Verify the result", priority: "medium", status: "pending" },
      ] } },
    ]);
    expect(events([]).at(-1)).toEqual({ kind: "plan", data: { entries: [] } });
    expect(events([...todos, null]).map(({ kind }) => kind)).toEqual(["tool_call"]);
  });

  describe("conversation (must not regress)", () => {
    it("maps assistant text and tool_use blocks", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({
            parentUuid: "9e88e702",
            isSidechain: false,
            type: "assistant",
            message: {
              role: "assistant",
              model: "claude-opus-4-8",
              content: [
                { type: "text", text: "working on it" },
                { type: "tool_use", id: "toolu_018p8v", name: "Bash", input: { command: "ls" } },
              ],
            },
            uuid: "e69e4019",
            sessionId: "d3257b5c",
          }),
        ),
      ).toEqual([
        { kind: "status", data: { phase: "session_metadata", model: "claude-opus-4-8" } },
        { kind: "assistant_text", data: { text: "working on it" } },
        { kind: "tool_call", data: { toolCallId: "toolu_018p8v", name: "Bash", input: { command: "ls" } } },
      ]);
    });

    it("maps a user tool_result block", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_018p8v", content: "file1\nfile2", is_error: false }],
            },
            toolUseResult: { stdout: "file1\nfile2" },
            sessionId: "d3257b5c",
          }),
        ),
      ).toEqual([{ kind: "tool_result", data: { toolCallId: "toolu_018p8v", output: "file1\nfile2", isError: false } }]);
    });

    it("stringifies a structured tool_result and never throws on a pathological one", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "user",
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a" }] }] },
          }),
        ),
      ).toEqual([{ kind: "tool_result", data: { toolCallId: "t1", output: '[{"type":"text","text":"a"}]', isError: false } }]);

      // Nothing a transcript can hold may take the mirror pump down: a throw out
      // of the normalizer closes the event queue and ends the session.
      const deep = `${"[".repeat(60000)}1${"]".repeat(60000)}`;
      const record = `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":${deep}}]}}`;
      expect(() => normalizeClaudeTranscriptLine(record)).not.toThrow();
    });

    it("keeps an errored tool_result flagged", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "user",
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "boom", is_error: true }] },
          }),
        ),
      ).toEqual([{ kind: "tool_result", data: { toolCallId: "t1", output: "boom", isError: true } }]);
    });

    it("carries a background Bash result's task id, and an async Agent launch's flag", () => {
      // `toolUseResult` is record-level and only the transcript has it; the stem of the output file
      // Claude appends to (`docs/superpowers/specs/2026-09-07-claude-shells-design.md` §2.3).
      const [shell] = normalizeClaudeTranscriptLine(
        line({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "Command running in background with ID: bn0zrmlgx." }] },
          toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bn0zrmlgx" },
        }),
      );
      expect(shell!.data).toEqual({ toolCallId: "t2", output: "Command running in background with ID: bn0zrmlgx.", isError: false, backgroundTaskId: "bn0zrmlgx" });
      const [launch] = normalizeClaudeTranscriptLine(
        line({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "Async agent launched successfully." }] },
          toolUseResult: { isAsync: true, status: "async_launched", agentId: "a334a21d4d560465a" },
        }),
      );
      expect(launch!.data).toEqual({ toolCallId: "t3", output: "Async agent launched successfully.", isError: false, agentId: "a334a21d4d560465a", async: true });
      // A blank id names no file; a synchronous result carries no flag.
      const [plain] = normalizeClaudeTranscriptLine(
        line({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t4", content: "ok" }] },
          toolUseResult: { backgroundTaskId: "", isAsync: false },
        }),
      );
      expect(plain!.data).toEqual({ toolCallId: "t4", output: "ok", isError: false });
    });
  });

  describe("human turns", () => {
    it("maps a string-content user record to user_message", () => {
      // 79 of one file's 1,278 user records; these used to render as raw JSON.
      expect(
        normalizeClaudeTranscriptLine(
          line({
            parentUuid: "ba424454",
            isSidechain: false,
            promptId: "p1",
            type: "user",
            message: { role: "user", content: "also modify the CLAUDE.md first" },
            uuid: "84d795ab",
            timestamp: "2026-08-06T10:37:46.354Z",
            permissionMode: "bypassPermissions",
            origin: "cli",
            promptSource: "user",
            userType: "external",
            sessionId: "d3257b5c",
            version: "2.1.218",
            gitBranch: "feat/transcript-archival-t1",
          }),
        ),
        // The record's own `timestamp` rides out as `occurredAt` (#455). Asserted on this fixture
        // in particular because it is a verbatim real record: it proves the stamp survives the
        // whole envelope a real transcript wraps a turn in, not just a hand-made two-key object.
      ).toEqual([
        {
          kind: "user_message",
          data: { text: "also modify the CLAUDE.md first" },
          occurredAt: "2026-08-06T10:37:46.354Z",
        },
      ]);
    });

    it("maps a text-block user record to user_message", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({ type: "user", message: { role: "user", content: [{ type: "text", text: "ok" }] }, sessionId: "s" }),
        ),
      ).toEqual([{ kind: "user_message", data: { text: "ok" } }]);
    });

    it("drops an isMeta user record (injected skill body, not a turn)", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "user",
            message: { role: "user", content: "Base directory for this skill: C:\\…\\brainstorming\n\n# Brainstorming" },
            isMeta: true,
            sourceToolUseID: "toolu_01",
            sessionId: "d3257b5c",
          }),
        ),
      ).toEqual([]);
    });

    it("drops an empty user turn rather than emitting a blank bubble", () => {
      expect(normalizeClaudeTranscriptLine(line({ type: "user", message: { role: "user", content: "   " } }))).toEqual([]);
    });

    it("carries a compaction summary on a status, not as a human turn", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({ type: "user", isCompactSummary: true, message: { role: "user", content: "## Session summary\n…" } }),
        ),
      ).toEqual([{ kind: "status", data: { phase: "compact_summary", detail: "## Session summary\n…" } }]);
    });
  });

  /**
   * A `user` record carries the whole content sent to the model, not what the person typed. These
   * pin the two halves apart: the bubble text, and the payload that must still reach a reader
   * debugging the agent. See `mirror/human-input.ts` for the corpus counts behind each form.
   */
  describe("human turns vs. injected payload", () => {
    const notification = [
      "<task-notification>",
      "<task-id>a451b4f420b11d83b</task-id>",
      "<status>completed</status>",
      '<summary>Agent "Fix Claude transcript JSON noise" finished</summary>',
      "</task-notification>",
    ].join("\n");

    it("adds no fields to a turn that was human end to end", () => {
      // The common case (1,447 of 1,925 emitted events) stays byte-identical to what older
      // daemons sent, so an older client is not looking at a new shape for no reason.
      expect(
        normalizeClaudeTranscriptLine(line({ type: "user", message: { role: "user", content: "ship it" } })),
      ).toEqual([{ kind: "user_message", data: { text: "ship it" } }]);
    });

    /**
     * The absence is load-bearing, so it is asserted on the key set rather than
     * left implicit in a `toEqual`.
     *
     * A mirrored turn used to carry `{ userId: "human", name: "human" }`, and a
     * client decides which side of the transcript a turn belongs on by comparing
     * the author against the reader's id - so an id that matches nobody drew the
     * reader's own words, typed in their own terminal, as a stranger's. The file
     * genuinely does not say who typed; saying so is what lets a client conclude
     * ownership from the session instead.
     */
    it("names no author, because the transcript on disk does not record who typed", () => {
      const [event] = normalizeClaudeTranscriptLine(
        line({ type: "user", message: { role: "user", content: "ship it" } }),
      );
      expect(Object.keys(event!.data as Record<string, unknown>)).toEqual(["text"]);
    });

    it("splits a turn that mixes typed text with an injected notification", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({ type: "user", message: { role: "user", content: `${notification}\n\nnow do T2` } }),
        ),
      ).toEqual([
        {
          kind: "user_message",
          data: {
            text: "now do T2",
            fullText: `${notification}\n\nnow do T2`,
            injected: [{ kind: "task_notification", chars: notification.length }],
          },
        },
      ]);
    });

    it("demotes a turn that is nothing but a task notification to a status aside", () => {
      // 211 of these in the corpus. Rendered as a right-aligned bubble they read as the human
      // announcing their own agent's completion.
      expect(
        normalizeClaudeTranscriptLine(line({ type: "user", message: { role: "user", content: notification } })),
      ).toEqual([
        {
          kind: "status",
          data: {
            phase: "task_notification",
            detail: notification,
            // The tags, parsed once here: the notification is the end of a background shell's and
            // an async subagent's life, and the board closes the row by `toolUseId`.
            task: { taskId: "a451b4f420b11d83b", status: "completed", summary: 'Agent "Fix Claude transcript JSON noise" finished' },
          },
        },
      ]);
    });

    it("parses a background command's notification, tag by tag, and omits the tags it lacks", () => {
      const shell = [
        "<task-notification>",
        "<task-id>bn0zrmlgx</task-id>",
        "<tool-use-id>toolu_013GK</tool-use-id>",
        "<output-file>C:\\tmp\\bn0zrmlgx.output</output-file>",
        "<status>failed</status>",
        '<summary>Background command "Run the suite" failed with exit code 1</summary>',
        "</task-notification>",
      ].join("\n");
      const [event] = normalizeClaudeTranscriptLine(line({ type: "user", message: { role: "user", content: shell } }));
      expect((event!.data as { task: unknown }).task).toEqual({
        taskId: "bn0zrmlgx",
        toolUseId: "toolu_013GK",
        status: "failed",
        summary: 'Background command "Run the suite" failed with exit code 1',
      });
      // No tags at all: no `task` field rather than an empty object.
      const [bare] = normalizeClaudeTranscriptLine(
        line({ type: "user", message: { role: "user", content: "<task-notification>done</task-notification>" } }),
      );
      expect(bare!.data).toEqual({ phase: "task_notification", detail: "<task-notification>done</task-notification>" });
      // A tag inside the quoted `<result>` is the child's text, never borrowed as the task's own.
      const [quoted] = normalizeClaudeTranscriptLine(
        line({ type: "user", message: { role: "user", content: "<task-notification>\n<task-id>a</task-id>\n<result>see <status>failed</status></result>\n</task-notification>" } }),
      );
      expect((quoted!.data as { task: unknown }).task).toEqual({ taskId: "a" });
      // The literal `<result>` inside a summary is not the result element; the tags after it are the notification's own.
      const [literal] = normalizeClaudeTranscriptLine(
        line({ type: "user", message: { role: "user", content: "<task-notification>\n<task-id>a</task-id>\n<summary>Agent \"print <result> tags\" finished</summary>\n<status>completed</status>\n<result>body</result>\n</task-notification>" } }),
      );
      expect((literal!.data as { task: unknown }).task).toEqual({ taskId: "a", summary: 'Agent "print <result> tags" finished', status: "completed" });
    });

    it("demotes an interruption marker to a status aside", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
        ),
      ).toEqual([{ kind: "status", data: { phase: "interrupted", detail: "[Request interrupted by user]" } }]);
    });

    it("demotes local command output to a status aside", () => {
      const stdout = "<local-command-stdout>Set model to claude-fable-5</local-command-stdout>";
      expect(normalizeClaudeTranscriptLine(line({ type: "user", message: { role: "user", content: stdout } }))).toEqual([
        { kind: "status", data: { phase: "local_command_stdout", detail: stdout } },
      ]);
    });

    it("keeps a slash command as a turn, rendered the way it was typed", () => {
      const markup = [
        "<command-name>/model</command-name>",
        "            <command-message>model</command-message>",
        "            <command-args>claude-fable-5</command-args>",
      ].join("\n");
      expect(normalizeClaudeTranscriptLine(line({ type: "user", message: { role: "user", content: markup } }))).toEqual([
        {
          kind: "user_message",
          data: {
            text: "/model claude-fable-5",
            fullText: markup,
            injected: [],
          },
        },
      ]);
    });
  });

  describe("thinking", () => {
    it("maps a thinking-only assistant record to a thinking status carrying the text", () => {
      // 596 of one file's 2,429 assistant records hold nothing but a thinking block.
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "thinking", thinking: "Let me check the config first.", signature: "Eq0DC…" }],
            },
            sessionId: "d3257b5c",
          }),
        ),
      ).toEqual([{ kind: "status", data: { phase: "thinking", detail: "Let me check the config first." } }]);
    });

    it("drops a redacted_thinking block (encrypted, no text to show)", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({ type: "assistant", message: { role: "assistant", content: [{ type: "redacted_thinking", data: "EvwB…" }] } }),
        ),
      ).toEqual([]);
    });
  });

  describe("system records", () => {
    it("maps a system record to a status keyed on its subtype", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "system",
            subtype: "turn_duration",
            durationMs: 566591,
            messageCount: 92,
            isMeta: false,
            sessionId: "d3257b5c",
          }),
        ),
      ).toEqual([{ kind: "status", data: { phase: "turn_duration" } }]);
    });

    it("carries system content in status detail", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "system",
            subtype: "local_command",
            content: "<local-command-stdout>Kept model as opus</local-command-stdout>",
            level: "info",
          }),
        ),
      ).toEqual([
        {
          kind: "status",
          data: { phase: "local_command", detail: "<local-command-stdout>Kept model as opus</local-command-stdout>" },
        },
      ]);
    });

    it("maps a level:error system record to error (what Claude Code prints in red)", () => {
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "system",
            subtype: "api_error",
            level: "error",
            error: { status: 502, error: { error: { message: "Upstream request failed" } } },
            retryAttempt: 1,
            maxRetries: 10,
          }),
        ),
      ).toEqual([{ kind: "error", data: { message: "api_error" } }]);
    });

    it("keeps the SDK's init status", () => {
      expect(normalizeClaudeTranscriptLine(line({ type: "system", subtype: "init", session_id: "s" }))).toEqual([
        { kind: "status", data: { phase: "init" } },
      ]);
    });
  });

  describe("bookkeeping (dropped silently)", () => {
    const bookkeeping: [string, unknown][] = [
      ["last-prompt", { type: "last-prompt", lastPrompt: "Now open the app", leafUuid: "84d795ab", sessionId: "s" }],
      ["mode", { type: "mode", mode: "normal", sessionId: "s" }],
      ["ai-title", { type: "ai-title", aiTitle: "Add no-login local workspace mode", sessionId: "s" }],
      ["custom-title", { type: "custom-title", customTitle: "sub2api project comparison", sessionId: "s" }],
      ["agent-name", { type: "agent-name", agentName: "run_storyline2.py spec review", sessionId: "s" }],
      [
        "queue-operation",
        { type: "queue-operation", operation: "enqueue", timestamp: "2026-08-06T11:22:25.899Z", sessionId: "s", content: "one key pair per daemon" },
      ],
      [
        "file-history-delta",
        {
          type: "file-history-delta",
          messageId: "344a983f",
          snapshotMessageId: "9aca4d0d",
          trackingPath: "catdraw\\vectorize.py",
          backup: { backupFileName: null, version: 1, backupTime: "2026-08-04T08:05:49.228Z" },
        },
      ],
      [
        "file-history-snapshot",
        { type: "file-history-snapshot", messageId: "bc1b9bd7", snapshot: { trackedFileBackups: {} }, isSnapshotUpdate: false },
      ],
      [
        "worktree-state",
        { type: "worktree-state", worktreeSession: { worktreeName: "archive-acl-recovery-fixes", originalBranch: "main" }, sessionId: "s" },
      ],
      ["relocated", { type: "relocated", sessionId: "s", relocatedCwd: "C:\\x\\.claude\\worktrees\\y" }],
      ["summary", { type: "summary", summary: "Rust port evaluation", leafUuid: "u" }],
      [
        "attachment",
        {
          parentUuid: "9e88e702",
          isSidechain: false,
          attachment: { type: "task_reminder", content: ["<system-reminder>Your todo list…</system-reminder>"] },
          type: "attachment",
          uuid: "e69e4019",
          sessionId: "s",
        },
      ],
    ];

    for (const [name, record] of bookkeeping) {
      it(`drops ${name} without reporting it as unknown`, () => {
        const seen: string[] = [];
        expect(normalizeClaudeTranscriptLine(line(record), { onUnknown: (t) => seen.push(t) })).toEqual([]);
        expect(seen).toEqual([]);
      });
    }
  });

  describe("pr-link (kept, as a pr event)", () => {
    it("emits the whole record as one pr event", () => {
      // The shape is the real one, captured from Claude Code 2.1.x — the same literal that used to
      // sit in the `bookkeeping` array above, where the assertion was that nothing came out.
      const events = normalizeClaudeTranscriptLine(
        line({ type: "pr-link", sessionId: "s", prNumber: 1207, prUrl: "https://github.com/o/r/pull/1207", prRepository: "o/r" }),
      );
      expect(events).toEqual([
        {
          kind: "pr",
          data: { number: 1207, url: "https://github.com/o/r/pull/1207", repository: "o/r", vendorSessionId: "s" },
        },
      ]);
    });

    it("does not report the record as unknown", () => {
      // The other half of the old assertion, kept because it is a separate claim: a kept record
      // must not *also* arrive at `onUnknown` and be drawn twice by a client that renders both.
      const seen: string[] = [];
      normalizeClaudeTranscriptLine(line({ type: "pr-link", prNumber: 1 }), { onUnknown: (t) => seen.push(t) });
      expect(seen).toEqual([]);
    });

    it("keeps a pr with only some of its fields", () => {
      // A transcript is vendor-written text, so each field is read on its own. A number with no
      // URL is thinner, not unusable, and dropping the line would hide a PR that really opened.
      expect(normalizeClaudeTranscriptLine(line({ type: "pr-link", prNumber: 42 }))).toEqual([
        { kind: "pr", data: { number: 42 } },
      ]);
    });

    it("emits a pr event even when every field is absent", () => {
      // The line is a fact in its own right. An empty payload means a consumer checking `number`
      // finds it absent — which is a different answer from "this session opened no PR", and the
      // distinction is the whole reason this record is no longer dropped.
      expect(normalizeClaudeTranscriptLine(line({ type: "pr-link" }))).toEqual([
        { kind: "pr", data: {} },
      ]);
    });

    it("refuses a number that is not a positive integer rather than coercing it", () => {
      // The schema declares `int().positive()`, so a zero, a negative or a fraction would be
      // rejected downstream. Refusing it here is what keeps the event honest: its absence explains
      // itself, while a `-1` on the wire is a value a consumer would have to defend against.
      expect(normalizeClaudeTranscriptLine(line({ type: "pr-link", prNumber: 0, prUrl: "https://github.com/o/r/pull/1" }))).toEqual([
        { kind: "pr", data: { url: "https://github.com/o/r/pull/1" } },
      ]);
      expect(normalizeClaudeTranscriptLine(line({ type: "pr-link", prNumber: -3 }))).toEqual([
        { kind: "pr", data: {} },
      ]);
      expect(normalizeClaudeTranscriptLine(line({ type: "pr-link", prNumber: 1.5 }))).toEqual([
        { kind: "pr", data: {} },
      ]);
    });

    it("copies a URL verbatim, including a scheme the protocol refuses", () => {
      // **Deliberate, and the sharpest case here.** This layer normalizes what the vendor wrote;
      // `PrData` is what validates it, at the parse, on the far side. Rewriting the scheme here
      // would mean a consumer could no longer tell a URL the schema checked from one this file
      // quietly repaired — and a `file:` URL reaches a clickable surface if anything trusts the
      // adapter instead of the schema.
      const events = normalizeClaudeTranscriptLine(
        line({ type: "pr-link", prUrl: "file:///etc/passwd", prNumber: 7 }),
      );
      expect(events).toEqual([{ kind: "pr", data: { number: 7, url: "file:///etc/passwd" } }]);
      // And the schema is what refuses it, which is the claim above.
      expect(PrData.safeParse(events[0].data).success).toBe(false);
      expect(PrData.safeParse({ url: "https://github.com/o/r/pull/7" }).success).toBe(true);
    });

    it("ignores a field of the wrong JSON type instead of dropping the record", () => {
      // `prNumber` as a string and `prUrl` as a number: neither is what the vendor writes, but a
      // truncated or hand-edited line is exactly where this happens, and the rest of the record is
      // still readable.
      expect(
        normalizeClaudeTranscriptLine(line({ type: "pr-link", prNumber: "1207", prUrl: 12, prRepository: "o/r" })),
      ).toEqual([{ kind: "pr", data: { repository: "o/r" } }]);
    });
  });

  describe("unclassified records", () => {
    it("drops an unknown record type and reports it", () => {
      const seen: string[] = [];
      expect(normalizeClaudeTranscriptLine(line({ type: "cadre_unknown_record", x: 1 }), { onUnknown: (t) => seen.push(t) })).toEqual([]);
      expect(seen).toEqual(["cadre_unknown_record"]);
    });

    it("drops an unparseable line and reports it", () => {
      const seen: string[] = [];
      expect(normalizeClaudeTranscriptLine("{not json", { onUnknown: (t) => seen.push(t) })).toEqual([]);
      expect(seen).toEqual(["<unparseable>"]);
    });

    it("drops a non-object line", () => {
      expect(normalizeClaudeTranscriptLine("42", silent)).toEqual([]);
      expect(normalizeClaudeTranscriptLine("null", silent)).toEqual([]);
    });

    it("keeps the raw text only under rawUnknownLines", () => {
      const parsed = { type: "cadre_unknown_record", x: 1 };
      const raw = line(parsed);
      expect(normalizeClaudeTranscriptLine(raw, { ...silent, rawUnknownLines: true })).toEqual([
        { kind: "transcript_line", data: { raw, parsed } },
      ]);
      expect(normalizeClaudeTranscriptLine("{not json", { ...silent, rawUnknownLines: true })).toEqual([
        { kind: "transcript_line", data: { raw: "{not json" } },
      ]);
    });

    it("drops an assistant block type it does not know, and reports it", () => {
      const seen: string[] = [];
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "hi" }, { type: "cadre_unknown_block" }] },
          }),
          { onUnknown: (t) => seen.push(t) },
        ),
      ).toEqual([{ kind: "assistant_text", data: { text: "hi" } }]);
      expect(seen).toEqual(["assistant/cadre_unknown_block"]);
    });

    it("drops a pasted image block silently (nothing a text transcript can show)", () => {
      const seen: string[] = [];
      expect(
        normalizeClaudeTranscriptLine(
          line({
            type: "user",
            message: { role: "user", content: [{ type: "image", source: { type: "base64", data: "iVBOR…" } }] },
          }),
          { onUnknown: (t) => seen.push(t) },
        ),
      ).toEqual([]);
      expect(seen).toEqual([]);
    });
  });

  describe("when the record happened (#455)", () => {
    it("gives every event of one record that record's single instant", () => {
      // An assistant record holding text beside a tool call is one thing the vendor timed once;
      // letting the blocks disagree would invent an ordering the file does not record.
      const events = normalizeClaudeTranscriptLine(
        line({
          type: "assistant",
          timestamp: "2026-08-20T12:57:01.144Z",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "on it" },
              { type: "tool_use", id: "t1", name: "Bash", input: { cmd: "ls" } },
            ],
          },
        }),
      );
      expect(events).toHaveLength(2);
      expect(events.map((e) => e.occurredAt)).toEqual(["2026-08-20T12:57:01.144Z", "2026-08-20T12:57:01.144Z"]);
    });

    it("leaves an unreadable or missing stamp undated rather than dropping the event", () => {
      // The seven metadata types carry no `timestamp` at all, and a stamp this build cannot parse
      // must degrade the same way — never to a `ts` a renderer would read as `NaN`.
      for (const timestamp of [undefined, null, "", "last tuesday", 1_755_000_000_000]) {
        const events = normalizeClaudeTranscriptLine(
          line({ type: "user", timestamp, message: { role: "user", content: "hello" } }),
        );
        expect(events, String(timestamp)).toEqual([{ kind: "user_message", data: { text: "hello" } }]);
      }
    });
  });

  it("keeps the native approval mode from the first three lines of a real transcript", () => {
    const head = [
      { type: "last-prompt", leafUuid: "28db9d75", sessionId: "d3257b5c" },
      { type: "mode", mode: "normal", sessionId: "d3257b5c" },
      { type: "permission-mode", permissionMode: "bypassPermissions", sessionId: "d3257b5c" },
    ];
    expect(head.flatMap((r) => normalizeClaudeTranscriptLine(line(r)))).toEqual([
      { kind: "status", data: { phase: "session_metadata", permissionMode: "bypassPermissions" } },
    ]);
  });

  it("does not replace a real model with a synthetic or malformed model", () => {
    for (const model of ["<synthetic>", "", null, 1]) {
      expect(normalizeClaudeTranscriptLine(line({ type: "assistant", message: { model, content: [] } }))).toEqual([]);
    }
  });
});

// Newer Claude Code writes a background task's end only as a queued attachment; dropped with every
// other attachment, the shell it ends stayed "running" on the board for good. Mirrors the Rust tests.
describe("queued task-notification attachments", () => {
  const notice = "<task-notification>\n<task-id>b01h2smj6</task-id>\n<tool-use-id>toolu_019f</tool-use-id>\n<output-file>/tmp/b01h2smj6.output</output-file>\n<status>completed</status>\n<summary>Background command \"Install\" completed (exit code 0)</summary>\n</task-notification>";
  it("become the task's end, as a task-notification user turn does", () => {
    const events = normalizeClaudeTranscriptLine(
      JSON.stringify({ type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", prompt: notice } }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("status");
    expect(events[0]!.data).toMatchObject({
      phase: "task_notification",
      task: { taskId: "b01h2smj6", toolUseId: "toolu_019f", status: "completed" },
    });
  });

  it("leave every other attachment dropped, a queued prompt included", () => {
    for (const attachment of [
      { type: "queued_command", commandMode: "prompt", prompt: "do the thing" },
      { type: "queued_command", prompt: "<task-notification>x</task-notification>" },
      { type: "queued_command", commandMode: "task-notification" },
      { type: "hook_output", content: "<task-notification>x</task-notification>" },
    ]) {
      expect(normalizeClaudeTranscriptLine(JSON.stringify({ type: "attachment", attachment }))).toEqual([]);
    }
  });
});
