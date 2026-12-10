import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { ToolRun } from "./transcript/ToolRun.js";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";

/**
 * Text the app does not write -- a machine or folder name, a filename, a daemon's refusal -- need
 * not contain a space. Where it lands in a primitive or an alert, it breaks rather than overflows.
 * jsdom has no layout, so these pin the classes and the rule that do the breaking.
 */
describe("long unbroken text", () => {
  it("breaks inside any alert, app-wide", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
    expect(css).toMatch(/\[role="alert"\]\s*\{\s*overflow-wrap:\s*anywhere;\s*\}/);
  });

  it("breaks inside a dialog title, with line height to wrap into", () => {
    render(
      <Dialog open>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Folders on build-server-with-an-extremely-long-hostname-01</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    const title = screen.getByRole("heading");
    expect(title.className).toContain("[overflow-wrap:anywhere]");
    expect(title.className).not.toContain("leading-none");
  });

  // Only the label truncates: a narrow pane must not cut the failure words and leave the red icon as
  // the only sign that something failed.
  it("keeps a tool run's failure words outside the truncated names", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <ToolRun toolCallId="t1" sessionId="s1" summary={{ count: 3, counts: { ran: 3 }, allShell: false, inFlight: false, failed: true }}>
          <div />
        </ToolRun>
      </AppProvider>,
    );
    const failure = screen.getByText(/something failed/);
    expect(failure.closest(".truncate")).toBeNull();
  });
});

describe("the activity line's stop control", () => {
  // Its focus used to be a colour change and an underline, and the browser's own outline. It draws
  // the shared themed indicator like every other control.
  it("draws the shared focus ring", async () => {
    const { ActivityLine } = await import("./transcript/ActivityLine.js");
    const { FOCUS_RING } = await import("./ui/focus.js");
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: { interrupt: () => undefined } as unknown as Controller }}>
        <ActivityLine sessionId="s1" events={[{ type: "session.event", sessionId: "s1", seq: 1, ts: "2026-09-26T00:00:00Z", event: { kind: "state_update", data: { state: "running" } } } as never]} canStop />
      </AppProvider>,
    );
    const stop = screen.getAllByRole("button")[0]!;
    for (const cls of FOCUS_RING.split(" ")) expect(stop.className).toContain(cls);
  });
});

describe("the app-wide text defaults", () => {
  const css = () => readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

  // A word longer than its line breaks everywhere, not only in alerts: a hostname in a sentence, a
  // path in a status line. `break-word`, which resizes no flex or grid track.
  it("breaks an over-long word in any block of text", () => {
    expect(css()).toMatch(/\n\s*body\s*\{\s*overflow-wrap:\s*break-word;\s*\}/);
  });

  // The vendor's `button:focus` outline is suppressed across all workbench parts (including plugin
  // placeholders) so buttons rely on non-border hover/focus/active styling instead.
  it("suppresses the vendor button focus outline across workbench parts", () => {
    expect(css()).toMatch(/html \.monaco-workbench-part button:focus[\s\S]*?outline:\s*none;/);
  });
});
