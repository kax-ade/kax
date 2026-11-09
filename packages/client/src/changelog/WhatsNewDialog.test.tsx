import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { WhatsNewDialog } from "./WhatsNewDialog.js";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";

const e = (version: string, markdown: string): ChangelogEntry => ({ version, date: "2026-10-15", markdown });
const ALL = [e("0.2.23", "### Fixed\n\n- **Newest** fix"), e("0.2.22", "Older notes"), e("0.2.21", "Oldest notes")];

describe("WhatsNewDialog", () => {
  it("since mode shows the given entries and switches to the full history on request", async () => {
    render(<WhatsNewDialog open onClose={() => {}} version="0.2.23" entries={ALL.slice(0, 1)} load={async () => ALL} />);
    expect(screen.getByRole("heading", { name: "What's new in 0.2.23" })).toBeDefined();
    expect(screen.getByText("Newest")).toBeDefined();
    expect(screen.queryByText("Older notes")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View full changelog" }));
    expect(await screen.findByText("Oldest notes")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Changelog" })).toBeDefined();
  });

  it("full mode loads everything, and says so when loading fails", async () => {
    const { unmount } = render(<WhatsNewDialog open onClose={() => {}} load={async () => ALL} />);
    expect(await screen.findByText("Older notes")).toBeDefined();
    unmount();
    render(<WhatsNewDialog open onClose={() => {}} load={async () => { throw new Error("x"); }} />);
    expect(await screen.findByRole("alert")).toBeDefined();
  });

  it("closes from its button", () => {
    let closed = 0;
    render(<WhatsNewDialog open onClose={() => { closed++; }} version="0.2.23" entries={ALL.slice(0, 1)} />);
    // The footer's button is first in the DOM; DialogContent's own sr-only close comes after it.
    const buttons = screen.getAllByRole("button", { name: "Close" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    expect(closed).toBe(1);
  });
});
