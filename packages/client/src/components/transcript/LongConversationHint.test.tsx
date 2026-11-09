/**
 * #1383: a long conversation suggests a new one, driven by the context reading both engines send.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { LongConversationHint, resetLongConversationDismissalsForTests } from "./LongConversationHint.js";
import { contextUsageOf, isLongConversation } from "./longConversation.js";

function usage(seq: number, used: number, size: number): SessionEventMsg {
  return {
    type: "session.event", sessionId: "s-1", seq, ts: "2026-10-21T00:00:00.000Z",
    event: { kind: "usage_update", data: { used, size } },
  };
}

afterEach(() => resetLongConversationDismissalsForTests());

describe("contextUsageOf", () => {
  it("reads the newest reading, so a compaction that shrinks the context clears the hint", () => {
    const events = [usage(1, 700_000, 1_000_000), usage(2, 120_000, 1_000_000)];
    expect(contextUsageOf(events)?.ratio).toBeCloseTo(0.12);
    expect(isLongConversation(contextUsageOf(events))).toBe(false);
  });

  it("is nothing for a session that reported no usable reading", () => {
    expect(contextUsageOf([])).toBeUndefined();
    expect(contextUsageOf([usage(1, 10, 0)])).toBeUndefined();
  });
});

describe("LongConversationHint", () => {
  it("draws nothing below the threshold", () => {
    render(<LongConversationHint sessionId="s-1" events={[usage(1, 500_000, 1_000_000)]} onNewChat={vi.fn()} />);
    expect(screen.queryByTestId("long-conversation-hint")).toBeNull();
  });

  it("suggests a new chat once the context is mostly full, and offers to start one", () => {
    const onNewChat = vi.fn();
    render(<LongConversationHint sessionId="s-1" events={[usage(1, 640_000, 1_000_000)]} onNewChat={onNewChat} />);
    const hint = screen.getByTestId("long-conversation-hint");
    expect(hint.dataset.percent).toBe("64");
    expect(hint.textContent).toContain("64%");
    fireEvent.click(screen.getByTestId("long-conversation-new-chat"));
    expect(onNewChat).toHaveBeenCalledOnce();
  });

  it("stays dismissed until the reading climbs a full tenth past where it was dismissed", () => {
    const { rerender } = render(<LongConversationHint sessionId="s-1" events={[usage(1, 690_000, 1_000_000)]} />);
    act(() => fireEvent.click(screen.getByTestId("long-conversation-dismiss")));
    expect(screen.queryByTestId("long-conversation-hint")).toBeNull();
    // Crossing the next tenth (70%) is not enough: only one point more has been used.
    rerender(<LongConversationHint sessionId="s-1" events={[usage(2, 720_000, 1_000_000)]} />);
    expect(screen.queryByTestId("long-conversation-hint")).toBeNull();
    rerender(<LongConversationHint sessionId="s-1" events={[usage(3, 790_000, 1_000_000)]} />);
    expect(screen.getByTestId("long-conversation-hint").dataset.percent).toBe("79");
  });
});
