/**
 * The module-level contracts of the shell pane: its identity URI, its persisted payload, and the
 * rule it shares with the subagent pane in buddy mode's `exists`. Everything else in `shellPane.tsx`
 * needs a real workbench and is exercised by the shell scenarios in `e2e/`.
 */

import { describe, expect, it } from "vitest";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";

import { subagentExists } from "./buddyLayout.workbench.js";
import { sessionResource } from "./panes.js";
import { SHELL_SCHEME, deserializeShellEditor, serializeShellEditor, shellRefFromResource, shellResource } from "./shellPane.js";

describe("shell identity URI", () => {
  it("round-trips through toString()/parse() under its own scheme", () => {
    const uri = shellResource({ sessionId: "s-parent", taskId: "bn0zrmlgx" });
    expect(uri.toString()).toBe(`${SHELL_SCHEME}:/s-parent/bn0zrmlgx`);
    expect(shellRefFromResource(URI.parse(uri.toString()))).toEqual({ sessionId: "s-parent", taskId: "bn0zrmlgx" });
  });

  /** The task id is the last segment, so a session id with a `/` of its own still round-trips. */
  it("keeps a session id that contains a slash", () => {
    const uri = shellResource({ sessionId: "agent-a/b", taskId: "t1" });
    expect(shellRefFromResource(URI.parse(uri.toString()))).toEqual({ sessionId: "agent-a/b", taskId: "t1" });
  });

  /** Buddy mode decides an editor's role by scheme, so a shell must never alias a session or a subagent. */
  it("answers nothing for a session resource, a subagent resource, or any other scheme", () => {
    expect(shellRefFromResource(sessionResource({ sessionId: "s-1" }))).toBeUndefined();
    expect(shellRefFromResource(URI.parse("cadre-subagent:/s-1"))).toBeUndefined();
    expect(shellRefFromResource(URI.parse("cadre://m/x.ts"))).toBeUndefined();
  });

  it("accepts only the canonical shape", () => {
    expect(shellRefFromResource(URI.parse("cadre-shell://host/s-1/t1"))).toBeUndefined();
    expect(shellRefFromResource(URI.parse("cadre-shell:/s-1/t1?v=2"))).toBeUndefined();
    expect(shellRefFromResource(URI.parse("cadre-shell:/s-1"))).toBeUndefined();
    expect(shellRefFromResource(URI.parse("cadre-shell:/s-1/"))).toBeUndefined();
    expect(shellRefFromResource(URI.parse("cadre-shell:/"))).toBeUndefined();
  });
});

describe("shell tab payload", () => {
  it("round-trips, and declines what it cannot read", () => {
    const ref = { sessionId: "s-9", taskId: "bn0zrmlgx" };
    expect(deserializeShellEditor(serializeShellEditor(ref))).toEqual(ref);
    expect(deserializeShellEditor("not json")).toBeUndefined();
    expect(deserializeShellEditor(JSON.stringify({ v: 2, ...ref }))).toBeUndefined();
    expect(deserializeShellEditor(JSON.stringify({ v: 1, sessionId: "s-9" }))).toBeUndefined();
    expect(deserializeShellEditor(JSON.stringify({ v: 1, sessionId: "", taskId: "t" }))).toBeUndefined();
  });
});

describe("buddy mode's exists for a remembered shell", () => {
  const parse = (raw: string) => URI.parse(raw);

  /** A shell exists while its session does; `IFileService` would throw on the scheme and drop the tab. */
  it("asks the roster for the shell's session, not the file service", () => {
    const known = { sessionExists: (id: string) => id === "s-parent" };
    expect(subagentExists("cadre-shell:/s-parent/bn0zrmlgx", known, parse)).toBe(true);
    expect(subagentExists("cadre-shell:/s-gone/bn0zrmlgx", known, parse)).toBe(false);
  });
});
