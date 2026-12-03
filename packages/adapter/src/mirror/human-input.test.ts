import { describe, it, expect } from "vitest";
import { extractClaudeHumanInput, extractCodexHumanInput } from "./human-input.js";

/**
 * Every payload below is copied from a real user turn — a Claude Code 2.1.x transcript or a Codex
 * CLI 0.14x rollout — with long bodies elided. The point of the module is that it strips only the
 * measured forms, so the fixtures that must *survive* untouched matter as much as the ones that
 * must be removed.
 */

const TASK_NOTIFICATION = [
  "<task-notification>",
  "<task-id>bmign9inn</task-id>",
  "<tool-use-id>toolu_017eqfctwJ3vRxQG1dXYaUa6</tool-use-id>",
  "<output-file>C:\\Users\\<you>\\AppData\\Local\\Temp\\claude\\tasks\\bmign9inn.output</output-file>",
  "<status>completed</status>",
  '<summary>Agent "Fix Claude transcript JSON noise" finished</summary>',
  "<note>A task-notification fires each time this agent stops.</note>",
  "<result>Done. Not committed, as instructed.</result>",
  "<usage><duration_ms>412000</duration_ms><tool_uses>37</tool_uses></usage>",
  "</task-notification>",
].join("\n");

describe("extractClaudeHumanInput", () => {
  it("leaves a plain human turn exactly as typed", () => {
    const full = "also modify the CLAUDE.md first";
    expect(extractClaudeHumanInput(full)).toEqual({ text: full, injected: [] });
  });

  it("does not touch angle-bracketed text the human wrote themselves", () => {
    // 1,059 plain human turns in the corpus contain tags of their own - C++ type names, date
    // placeholders, whole HTML fragments. A generic tag stripper would eat the person's words.
    const full = "make <APawn> spawn at <YYYY-MM-DD>; the <div> wrapper stays\n\n<summary>keep me</summary>";
    expect(extractClaudeHumanInput(full)).toEqual({ text: full, injected: [] });
  });

  it("strips a task-notification and reports what it cost", () => {
    const result = extractClaudeHumanInput(TASK_NOTIFICATION);
    expect(result.text).toBe("");
    expect(result.injected).toEqual([{ kind: "task_notification", chars: TASK_NOTIFICATION.length }]);
  });

  it("keeps the human's words when a notification is appended to them", () => {
    const result = extractClaudeHumanInput(`carry on with T2\n\n${TASK_NOTIFICATION}`);
    expect(result.text).toBe("carry on with T2");
    expect(result.injected).toEqual([{ kind: "task_notification", chars: TASK_NOTIFICATION.length }]);
  });

  it("strips a system-reminder from the middle without joining the halves", () => {
    const reminder = "<system-reminder>The TODO list has changed. DO NOT mention this.</system-reminder>";
    const result = extractClaudeHumanInput(`first half\n\n${reminder}\n\nsecond half`);
    expect(result.text).toBe("first half\n\nsecond half");
    expect(result.injected).toEqual([{ kind: "system_reminder", chars: reminder.length }]);
  });

  it("reports several injections in source order", () => {
    const reminder = "<system-reminder>ignore</system-reminder>";
    const result = extractClaudeHumanInput(`${reminder}\nhi\n${TASK_NOTIFICATION}`);
    expect(result.text).toBe("hi");
    expect(result.injected.map((s) => s.kind)).toEqual(["system_reminder", "task_notification"]);
  });

  it("rewrites slash-command markup to the line the human typed", () => {
    // The command is not injected context - the person really did type it - so it is rewritten
    // rather than removed, and the turn stays a turn.
    const full = [
      "<command-name>/model</command-name>",
      "            <command-message>model</command-message>",
      "            <command-args>claude-fable-5</command-args>",
    ].join("\n");
    expect(extractClaudeHumanInput(full)).toEqual({ text: "/model claude-fable-5", injected: [] });
  });

  it("rewrites an argument-less slash command to the bare command", () => {
    const full = [
      "<command-name>/plugin</command-name>",
      "            <command-message>plugin</command-message>",
      "            <command-args></command-args>",
    ].join("\n");
    expect(extractClaudeHumanInput(full)).toEqual({ text: "/plugin", injected: [] });
  });

  it("rewrites slash commands with the command label before the name", () => {
    const full = "<command-message>model</command-message>\n<command-name>/model</command-name>\n" +
      "<command-args>example</command-args>";
    expect(extractClaudeHumanInput(full)).toEqual({ text: "/model example", injected: [] });
    expect(extractClaudeHumanInput(`${full}\nquoted for review`).text).toBe(`${full}\nquoted for review`);
  });

  it.each([extractClaudeHumanInput, extractCodexHumanInput])("keeps side conversations out of visible text", (extract) => {
    const context = "<human-side-conversation>Previous team discussion</human-side-conversation>";
    expect(extract(`${context}\n\nRead the notes`)).toEqual({
      text: "Read the notes", injected: [{ kind: "human_side_conversation", chars: context.length }],
    });
  });

  it("leaves command markup a human quoted inside a message of their own", () => {
    // Unanchored, the rewrite keeps only the name and the args and drops the prose around them.
    const full = "the transcript writes <command-name>/x</command-name><command-message>label</command-message> — why?";
    expect(extractClaudeHumanInput(full)).toEqual({ text: full, injected: [] });
  });

  it("preserves multiline arguments containing command markup as text", () => {
    const full = "\n<command-name>/prompt</command-name>\n" +
      "<command-args> first line\nexplain </command-args> here </command-args>\n";
    expect(extractClaudeHumanInput(full)).toEqual({
      text: "/prompt first line\nexplain </command-args> here",
      injected: [],
    });
  });

  it("keeps the original when another block follows a complete command", () => {
    const full = "<command-name>/plugin</command-name>\n<command-name>/model</command-name>";
    expect(extractClaudeHumanInput(full)).toEqual({ text: full, injected: [] });
  });

  it("leaves an empty command name alone rather than rewriting the turn to nothing", () => {
    // `<command-name></command-name>` names no command; rewriting it to "" would leave a turn with
    // no text and nothing classified as injected - the one shape that could strand a payload.
    const full = "<command-name></command-name>";
    expect(extractClaudeHumanInput(full)).toEqual({ text: full, injected: [] });
  });

  it("strips the output a local command fed back into the turn", () => {
    const full = "<local-command-stdout>Set model to claude-fable-5</local-command-stdout>";
    expect(extractClaudeHumanInput(full)).toEqual({
      text: "",
      injected: [{ kind: "local_command_stdout", chars: full.length }],
    });
  });

  it("strips the local-command caveat preamble", () => {
    const full =
      "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>";
    expect(extractClaudeHumanInput(full)).toEqual({
      text: "",
      injected: [{ kind: "local_command_caveat", chars: full.length }],
    });
  });

  it.each(["[Request interrupted by user]", "[Request interrupted by user for tool use]"])(
    "strips the %s marker",
    (marker) => {
      expect(extractClaudeHumanInput(marker)).toEqual({
        text: "",
        injected: [{ kind: "interrupted", chars: marker.length }],
      });
    },
  );

  it("keeps a replacement message typed after an interruption", () => {
    const result = extractClaudeHumanInput("[Request interrupted by user]\nno, do the other one");
    expect(result.text).toBe("no, do the other one");
    expect(result.injected).toEqual([{ kind: "interrupted", chars: "[Request interrupted by user]\n".length }]);
  });

  it("does not strip an interruption marker the human quoted mid-message", () => {
    const full = "why does the transcript say [Request interrupted by user] here?";
    expect(extractClaudeHumanInput(full)).toEqual({ text: full, injected: [] });
  });

  it("does not treat a bracketed opener that merely starts the same way as a marker", () => {
    const full = "[Request interrupted by user-facing timeout] is what the proxy logged";
    expect(extractClaudeHumanInput(full)).toEqual({ text: full, injected: [] });
  });

  it("leaves a bracketed opener that is the human's own", () => {
    // Two real turns that a looser bracket rule would have swallowed.
    for (const full of ["[Image #1] use this as base ref", "[run] patternsleuth.exe scan --path out"]) {
      expect(extractClaudeHumanInput(full)).toEqual({ text: full, injected: [] });
    }
  });

  it("does not swallow the text between two notifications", () => {
    const a = "<task-notification><status>completed</status></task-notification>";
    const result = extractClaudeHumanInput(`${a}\nmiddle\n${a}`);
    expect(result.text).toBe("middle");
    expect(result.injected).toEqual([
      { kind: "task_notification", chars: a.length },
      { kind: "task_notification", chars: a.length },
    ]);
  });

  it("reports interleaved injections in true source order", () => {
    // Each rule matches the original payload, so spans from different rules order against one
    // another correctly. Applying the rules to a string each of them shortens would report
    // reminder, notification, reminder here.
    const reminder = "<system-reminder>a</system-reminder>";
    const notification = "<task-notification>b</task-notification>";
    const result = extractClaudeHumanInput(`${reminder}\nx\n${notification}\ny\n${reminder}`);
    expect(result.text).toBe("x\n\ny");
    expect(result.injected.map((s) => s.kind)).toEqual(["system_reminder", "task_notification", "system_reminder"]);
  });

  it("counts a reminder nested inside a notification once, as part of the notification", () => {
    const full = "<task-notification><result><system-reminder>x</system-reminder></result></task-notification>";
    expect(extractClaudeHumanInput(full)).toEqual({
      text: "",
      injected: [{ kind: "task_notification", chars: full.length }],
    });
  });

  it("closes a mid-line seam exactly rather than inserting a paragraph break", () => {
    const result = extractClaudeHumanInput("foo<system-reminder>x</system-reminder>bar");
    expect(result.text).toBe("foobar");
  });

  it("joins whitespace across consecutive removals and preserves spacing inside a segment", () => {
    const reminder = "<system-reminder>x</system-reminder>";
    expect(extractClaudeHumanInput(`foo ${reminder}\t${reminder}bar\n\n\nbaz`).text)
      .toBe("foo \tbar\n\n\nbaz");
    expect(extractClaudeHumanInput(`foo ${reminder}\n\t${reminder} bar\n\n\nbaz`).text)
      .toBe("foo\n\nbar\n\n\nbaz");
  });

  it("removes the tail of a block that interleaves with an earlier one", () => {
    // Crossing (rather than nested) ranges: dropping the second match whole would leave the rest
    // of it in the bubble.
    const full = "<system-reminder>a<task-notification>b</system-reminder>c</task-notification>";
    const result = extractClaudeHumanInput(full);
    expect(result.text).toBe("");
    expect(result.injected.reduce((n, s) => n + s.chars, 0)).toBe(full.length);
  });

  it("leaves the human's spacing alone away from a removal", () => {
    const notification = "<task-notification><status>completed</status></task-notification>";
    const result = extractClaudeHumanInput(`step one\n\n\n\nstep two\n${notification}`);
    expect(result.text).toBe("step one\n\n\n\nstep two");
  });

  it("is stateless across calls", () => {
    // The rules are module-level `/g` regexes; a leaked `lastIndex` would make the second call
    // of an identical pair miss.
    const full = `hi\n${TASK_NOTIFICATION}`;
    expect(extractClaudeHumanInput(full)).toEqual(extractClaudeHumanInput(full));
    expect(extractClaudeHumanInput(full).injected).toHaveLength(1);
  });
});

describe("extractCodexHumanInput", () => {
  it("leaves a plain human turn exactly as typed", () => {
    const full = "setup the project";
    expect(extractCodexHumanInput(full)).toEqual({ text: full, injected: [] });
  });

  it("strips the AGENTS.md dump Codex prefixes to a turn", () => {
    // 31 of 2,425 real Codex user messages; the median was 16,922 characters of AGENTS.md
    // followed by one line of human text.
    const dump = "<agents-instructions>\n# Project Instructions (root)\n\n## Layout\n- frontend/\n</agents-instructions>";
    const result = extractCodexHumanInput(`${dump}\n\nI want to implement a feature: multiple contributors.`);
    expect(result.text).toBe("I want to implement a feature: multiple contributors.");
    expect(result.injected).toEqual([{ kind: "agents_instructions", chars: dump.length }]);
  });

  it("does not apply the Claude-only rules to a Codex turn", () => {
    // Codex never writes these, and a human discussing them should see their own words back.
    const full = "the transcript had a <system-reminder> in it and a [Request interrupted by user] line";
    expect(extractCodexHumanInput(full)).toEqual({ text: full, injected: [] });
  });
});

describe("CADRE's reply-language reminder (#1383)", () => {
  // The daemon appends it to the turn the agent receives; the vendor writes that turn into the
  // transcript an archive is made of. Unstripped, every archived message shows it as the person's.
  it.each([
    ["claude", extractClaudeHumanInput],
    ["codex", extractCodexHumanInput],
  ])("is stripped from a %s turn in both binding shapes", (_vendor, extract) => {
    const sdk = extract("继续\n\n<reply-language>Reply in Simplified Chinese.</reply-language>");
    expect(sdk.text).toBe("继续");
    expect(sdk.injected.map((span) => span.kind)).toEqual(["reply_language"]);
    expect(extract("fix it <reply-language>Reply in Simplified Chinese.</reply-language>").text).toBe("fix it");
    const quoted = "Explain <reply-language>French</reply-language> in this XML";
    expect(extract(quoted).text).toBe(quoted);
  });
});
