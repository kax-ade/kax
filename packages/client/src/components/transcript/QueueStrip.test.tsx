/**
 * **What the strip draws while a plugin's message waits (#1110).**
 *
 * The store test proves the origin reaches `queues`; this proves the *rendered* result, which is the
 * thing the defect was actually about — a reader looking at a waiting message and seeing a person's
 * name over words a plugin composed. The wait is the ordinary case for a plugin's send, not a
 * window: the GUI always asks the daemon to queue.
 */

import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { QueueEntry } from "@cadre/protocol";
import { QueueStrip } from "./QueueStrip.js";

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
    expect(screen.getByText("Reported by the plugin Example Plugin")).toBeDefined();
    // And the id is on the title, which is the half a reader can check against their own list.
    expect(screen.getByTitle("cadre.example")).toBeDefined();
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
