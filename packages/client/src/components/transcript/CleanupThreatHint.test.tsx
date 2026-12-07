import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SessionSummary } from "@cadre/protocol";
import {
  CleanupThreatHint,
  resetCleanupThreatDismissalsForTests,
} from "./CleanupThreatHint.js";

function session(patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: "s-1",
    machineId: "m-1",
    vendor: "claude",
    cwd: "/work/repo",
    name: "Old chat",
    status: "ended",
    startedAt: "2026-10-01T00:00:00.000Z",
    modifiedAt: "2026-10-06T00:00:00.000Z",
    lastSeq: 0,
    state: "dead",
    cleanupThreat: { daysLeft: 3.2 },
    ...patch,
  };
}

describe("CleanupThreatHint (#998 §3 / #373)", () => {
  afterEach(() => {
    cleanup();
    resetCleanupThreatDismissalsForTests();
  });

  it("renders when dead and threatened, triggers keepCopy, and re-enables retry on daemon error", () => {
    const onKeepCopy = vi.fn(() => true);
    const { rerender } = render(
      <CleanupThreatHint session={session()} events={[]} writable={true} onKeepCopy={onKeepCopy} />,
    );
    const hint = screen.getByTestId("cleanup-threat-hint");
    expect(hint.textContent).toContain("4 days");
    const button = screen.getByTestId("cleanup-threat-keep-copy") as HTMLButtonElement;
    fireEvent.click(button);
    expect(onKeepCopy).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);

    // If the daemon reports an error event, the CTA must become retryable again.
    rerender(
      <CleanupThreatHint
        session={session()}
        events={[
          {
            type: "session.event",
            sessionId: "s-1",
            seq: 5,
            ts: "2026-10-06T00:00:00.000Z",
            event: { kind: "error", data: { message: "vault unavailable" } },
          },
        ]}
        writable={true}
        onKeepCopy={onKeepCopy}
      />,
    );
    expect(button.disabled).toBe(false);
  });

  it("stays hidden when session is not dead or not threatened", () => {
    const { rerender } = render(
      <CleanupThreatHint session={session({ state: "occupied" })} writable={true} onKeepCopy={() => true} />,
    );
    expect(screen.queryByTestId("cleanup-threat-hint")).toBeNull();

    rerender(
      <CleanupThreatHint session={session({ cleanupThreat: undefined })} writable={true} onKeepCopy={() => true} />,
    );
    expect(screen.queryByTestId("cleanup-threat-hint")).toBeNull();
  });

  it("hides the Keep a copy CTA for read-only observers and supports dismiss", () => {
    render(
      <CleanupThreatHint session={session()} writable={false} onKeepCopy={() => true} />,
    );
    expect(screen.queryByTestId("cleanup-threat-keep-copy")).toBeNull();
    fireEvent.click(screen.getByTestId("cleanup-threat-dismiss"));
    expect(screen.queryByTestId("cleanup-threat-hint")).toBeNull();
  });
});
