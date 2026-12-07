import { describe, expect, it } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { selectBulkDoneCandidates } from "./bulkDone.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const DAYS = 86_400_000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function row(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: id,
    machineId: "m-1",
    vendor: "claude",
    cwd: "/work/repo",
    name: `Chat ${id}`,
    title: `Chat ${id}`,
    status: "ended",
    startedAt: iso(NOW - 40 * DAYS),
    modifiedAt: iso(NOW - 10 * DAYS),
    lastSeq: 1,
    state: "dead",
    userNamed: false,
    ...patch,
  };
}

describe("selectBulkDoneCandidates (#998 §3 / #372)", () => {
  it("applies every eligibility gate and honours the user-chosen threshold", () => {
    const sessions: SessionSummary[] = [
      row("eligible-10d", { modifiedAt: iso(NOW - 10 * DAYS) }),
      row("eligible-40d", { modifiedAt: iso(NOW - 40 * DAYS) }),
      row("too-new-3d", { modifiedAt: iso(NOW - 3 * DAYS) }),
      row("already-done", { modifiedAt: iso(NOW - 40 * DAYS), done: true }),
      row("alive-session", { modifiedAt: iso(NOW - 40 * DAYS), state: "alive", status: "running" }),
      row("occupied-session", {
        modifiedAt: iso(NOW - 40 * DAYS),
        state: "occupied",
        occupant: { kind: "process", pid: 42 },
      }),
      row("user-named", { modifiedAt: iso(NOW - 40 * DAYS), userNamed: true }),
      row("legacy-custom-name", {
        modifiedAt: iso(NOW - 40 * DAYS),
        userNamed: undefined,
        name: "My custom legacy name",
        title: "Derived title",
      }),
      row("open-in-tab", { modifiedAt: iso(NOW - 40 * DAYS) }),
      row("subagent", { modifiedAt: iso(NOW - 40 * DAYS), parentSessionId: "eligible-40d" }),
    ];

    const openTabs = new Set(["open-in-tab"]);

    const over7 = selectBulkDoneCandidates({
      sessions,
      transcripts: new Map(),
      openSessionIds: openTabs,
      thresholdDays: 7,
      nowMs: NOW,
    });
    expect(over7.map((c) => c.session.sessionId)).toEqual(["eligible-40d", "eligible-10d"]);

    const over30 = selectBulkDoneCandidates({
      sessions,
      transcripts: new Map(),
      openSessionIds: openTabs,
      thresholdDays: 30,
      nowMs: NOW,
    });
    expect(over30.map((c) => c.session.sessionId)).toEqual(["eligible-40d"]);
  });
});
