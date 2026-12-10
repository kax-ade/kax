/**
 * **What the strip draws while a plugin's message waits (#1110).**
 *
 * The store test proves the origin reaches `queues`; this proves the *rendered* result, which is the
 * thing the defect was actually about — a reader looking at a waiting message and seeing a person's
 * name over words a plugin composed. The wait is the ordinary case for a plugin's send, not a
 * window: the GUI always asks the daemon to queue.
 */

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { QueueEntry } from "@cadre/protocol";
import { QueueStrip } from "./QueueStrip.js";
import { tooltipLabel } from "../../test-support/tooltipLabel.js";

function entry(over: Partial<QueueEntry> = {}): QueueEntry {
  return {
    id: "q1", userId: "u-1", name: "Ann", text: "check the win path",
    at: "2026-09-01T00:00:00.000Z",
    ...over,
  };
}

function strip(entries: readonly QueueEntry[]) {
  return render(
    <QueueStrip
      entries={entries}
      userId="u-1"
      writable
      busy={false}
      onRemove={vi.fn()}
      onClear={vi.fn()}
      onFlush={vi.fn()}
    />,
  );
}

describe("a queued plugin message", () => {
  it("is drawn as plugin-composed, with the same wording the transcript uses", () => {
    strip([entry({ pluginOrigin: { pluginId: "cadre.example", name: "Example Plugin" } })]);

    // The same string the transcript renders for the same claim, so a reader sees one attribution
    // rather than two spellings of it.
    const attribution = screen.getByText("Reported by the plugin Example Plugin");
    expect(attribution).toBeDefined();
    // And the id is on the tooltip, which is the half a reader can check against their own list.
    expect(tooltipLabel(attribution)).toBe("cadre.example");
  });

  it("falls back to the id when the manifest gave no name", () => {
    strip([entry({ pluginOrigin: { pluginId: "cadre.anonymous" } })]);
    expect(screen.getByText("Reported by the plugin cadre.anonymous")).toBeDefined();
  });

  /** A person's message says nothing, which is the field's absence being load-bearing. */
  it("says nothing extra for a person's turn", () => {
    strip([entry()]);
    expect(screen.getByText("check the win path")).toBeDefined();
    expect(screen.queryByText(/Reported by/)).toBeNull();
  });

  /** One waiting plugin message among a person's does not label the person's. */
  it("labels only the entry that carries an origin", () => {
    strip([
      entry({ id: "q1", text: "mine" }),
      entry({ id: "q2", userId: "u-2", name: "Bob", text: "its", pluginOrigin: { pluginId: "cadre.example" } }),
    ]);
    expect(screen.getAllByText(/Reported by/)).toHaveLength(1);
  });
});

describe("the steer controls (#1443)", () => {
  function steerStrip(entries: readonly QueueEntry[], over: { busy?: boolean; canSteer?: boolean } = {}) {
    const onSteer = vi.fn();
    const onDefer = vi.fn();
    render(
      <QueueStrip
        entries={entries}
        userId="u-1"
        writable
        busy={over.busy ?? true}
        canSteer={over.canSteer ?? true}
        onRemove={vi.fn()}
        onClear={vi.fn()}
        onFlush={vi.fn()}
        onSteer={onSteer}
        onDefer={onDefer}
      />,
    );
    return { onSteer, onDefer };
  }

  it("offers 立即引导 on your own waiting message mid-turn, and sends its id", () => {
    const { onSteer } = steerStrip([entry()]);
    screen.getByRole("button", { name: "Steer now" }).click();
    expect(onSteer).toHaveBeenCalledWith("q1");
    expect(screen.queryByRole("button", { name: "Send after this turn" })).toBeNull();
  });

  it("offers 等这一轮结束再发 on a steering message and labels it", () => {
    const { onDefer } = steerStrip([entry({ steering: true })]);
    expect(screen.getByText("Steering")).toBeDefined();
    screen.getByRole("button", { name: "Send after this turn" }).click();
    expect(onDefer).toHaveBeenCalledWith("q1");
    expect(screen.queryByRole("button", { name: "Steer now" })).toBeNull();
  });

  it("offers no steer control when the agent cannot steer", () => {
    steerStrip([entry()], { canSteer: false });
    expect(screen.queryByRole("button", { name: "Steer now" })).toBeNull();
  });

  it("offers no steer control on a colleague's message", () => {
    steerStrip([entry({ userId: "u-2", name: "Bob" })]);
    expect(screen.queryByRole("button", { name: "Steer now" })).toBeNull();
  });
});

it("labels a daemon command result while it waits", () => {
  strip([entry({replyCommandRunId:"run-1"})]);
  expect(screen.getByText("Command result")).toBeDefined();
});

it("allows expanding and collapsing a truncated queued message (#998)", () => {
  const longText = `${"alpha ".repeat(35)}TAIL_SENTINEL`;
  strip([entry({ text: longText })]);
  expect(screen.queryByText(/TAIL_SENTINEL/)).toBeNull();
  const toggle = screen.getByRole("button", { name: "Show full" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(screen.getByText(/TAIL_SENTINEL/)).toBeDefined();
  const collapse = screen.getByRole("button", { name: "Show less" });
  expect(collapse.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(collapse);
  expect(screen.queryByText(/TAIL_SENTINEL/)).toBeNull();
});
