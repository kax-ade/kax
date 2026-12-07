import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SessionSummary } from "@cadre/protocol";
import { BulkDoneDialog } from "./BulkDoneDialog.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const DAYS = 86_400_000;

function row(id: string, ageDays: number, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: id,
    machineId: "m-1",
    vendor: "claude",
    cwd: "/work/repo",
    name: `Chat ${id}`,
    title: `Chat ${id}`,
    userNamed: false,
    status: "ended",
    startedAt: new Date(NOW - (ageDays + 5) * DAYS).toISOString(),
    modifiedAt: new Date(NOW - ageDays * DAYS).toISOString(),
    lastSeq: 1,
    state: "dead",
    ...patch,
  };
}

describe("BulkDoneDialog (#998 §3 / #372)", () => {
  afterEach(() => cleanup());

  it("requires a user-chosen threshold, previews candidates, and applies the exact batch", () => {
    const onApply = vi.fn();
    const onOpenChange = vi.fn();
    const sessions = [
      row("old-10d", 10),
      row("old-45d", 45),
      row("named-45d", 45, { userNamed: true }),
      row("open-45d", 45),
    ];

    render(
      <BulkDoneDialog
        open={true}
        onOpenChange={onOpenChange}
        sessions={sessions}
        transcripts={new Map()}
        openSessionIds={new Set(["open-45d"])}
        nowMs={NOW}
        onApply={onApply}
      />,
    );

    // No system default threshold: confirm is disabled until user picks 7 or 30 days.
    const confirm = screen.getByTestId("bulk-done-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(screen.queryByTestId("bulk-done-preview")).toBeNull();

    // Choosing 7 days previews both unnamed, unopened dead chats older than 7d.
    fireEvent.click(screen.getByTestId("bulk-done-threshold-7"));
    const preview7 = screen.getByTestId("bulk-done-preview");
    expect(preview7.textContent).toContain("Chat old-45d");
    expect(preview7.textContent).toContain("Chat old-10d");
    expect(preview7.textContent).not.toContain("Chat named-45d");
    expect(preview7.textContent).not.toContain("Chat open-45d");
    expect(confirm.disabled).toBe(false);

    // Switching to 30 days narrows the preview to only the 45-day chat.
    fireEvent.click(screen.getByTestId("bulk-done-threshold-30"));
    const preview30 = screen.getByTestId("bulk-done-preview");
    expect(preview30.textContent).toContain("Chat old-45d");
    expect(preview30.textContent).not.toContain("Chat old-10d");

    fireEvent.click(confirm);
    expect(onApply).toHaveBeenCalledWith(["old-45d"]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
