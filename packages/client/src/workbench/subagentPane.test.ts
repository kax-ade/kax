/**
 * The module-level contracts of the subagent pane: its identity URI, its persisted payload, and the
 * one rule it adds to buddy mode's `exists`. Everything else in `subagentPane.tsx` needs a real
 * workbench and is exercised by the buddy scenarios in `e2e/`.
 */

import { describe, expect, it } from "vitest";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";

import { subagentExists } from "./buddyLayout.workbench.js";
import {
  SUBAGENT_SCHEME,
  deserializeSubagentEditor,
  serializeSubagentEditor,
  subagentRefFromResource,
  subagentResource,
} from "./subagentPane.js";
import { sessionResource } from "./panes.js";

describe("subagent identity URI", () => {
  it("round-trips through toString()/parse() under its own scheme", () => {
    const uri = subagentResource("s-child");
    expect(uri.toString()).toBe(`${SUBAGENT_SCHEME}:/s-child`);
    expect(subagentRefFromResource(URI.parse(uri.toString()))).toEqual({ sessionId: "s-child" });
  });

  /**
   * A session resource is **not** a subagent resource. Buddy mode decides an editor's role by scheme,
   * so the two must never alias: a `cadre-session:` tab is the conversation (I1), a `cadre-subagent:`
   * tab is a reference beside it (I2).
   */
  it("answers nothing for a session resource, or any other scheme", () => {
    expect(subagentRefFromResource(sessionResource({ sessionId: "s-1" }))).toBeUndefined();
    expect(subagentRefFromResource(URI.parse("cadre://m/x.ts"))).toBeUndefined();
  });

  it("accepts only the canonical shape", () => {
    expect(subagentRefFromResource(URI.parse("cadre-subagent://host/s-1"))).toBeUndefined();
    expect(subagentRefFromResource(URI.parse("cadre-subagent:/s-1?v=2"))).toBeUndefined();
    expect(subagentRefFromResource(URI.parse("cadre-subagent:/"))).toBeUndefined();
  });
});

describe("subagent tab payload", () => {
  it("round-trips, and declines what it cannot read", () => {
    expect(deserializeSubagentEditor(serializeSubagentEditor({ sessionId: "s-9" }))).toEqual({ sessionId: "s-9" });
    expect(deserializeSubagentEditor("not json")).toBeUndefined();
    expect(deserializeSubagentEditor(JSON.stringify({ v: 2, sessionId: "s-9" }))).toBeUndefined();
    expect(deserializeSubagentEditor(JSON.stringify({ v: 1 }))).toBeUndefined();
  });
});

describe("buddy mode's exists for a remembered subagent", () => {
  const parse = (raw: string) => URI.parse(raw);

  it("asks the roster, not the file service", () => {
    const known = { sessionExists: (id: string) => id === "s-child" };
    expect(subagentExists("cadre-subagent:/s-child", known, parse)).toBe(true);
    expect(subagentExists("cadre-subagent:/s-gone", known, parse)).toBe(false);
  });

  it("has no opinion about a file, so the file service keeps that question", () => {
    expect(subagentExists("cadre://m/x.ts", { sessionExists: () => true }, parse)).toBeUndefined();
  });
});
