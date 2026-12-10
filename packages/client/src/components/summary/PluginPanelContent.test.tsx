import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { PluginPanelContent } from "./PluginPanelContent.js";
import type { PluginPanelDocumentMsg } from "@cadre/protocol/plugin-panel";
import { tooltipLabel } from "../../test-support/tooltipLabel.js";

describe("host-rendered plugin panels", () => {
  const model: PluginPanelDocumentMsg = { version: 1, blocks: [{ kind: "group", id: "git", title: "Git", sections: [{ kind: "section", id: "commits", title: "Commits", rows: [{ id: "one", text: "Commit one", icon: "git-commit", action: { id: "commit:aaaaaaa" } }], disclosure: { id: "history", title: "Branch history", rows: [{ id: "old", text: "Older commit" }] } }] }] };
  it("uses host folds and dispatches row actions", () => {
    const onAction = vi.fn();
    const { container } = render(<PluginPanelContent document={model} namespace="plugin:example:summary" onAction={onAction} />);
    expect(container.querySelector("iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Commit one" }));
    expect(onAction).toHaveBeenCalledWith("commit:aaaaaaa");
    expect(screen.queryByText("Older commit")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Branch history" }));
    expect(screen.getByText("Older commit")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Git" }));
    expect(screen.queryByText("Commit one")).toBeNull();
  });
  it("treats a plugin's translation values as values, never as i18next options", () => {
    // `returnObjects` would hand React a catalog subtree and crash the card; it is forced off.
    const { container } = render(<PluginPanelContent document={{ version: 1, blocks: [{ kind: "section", id: "x", title: { message: "summary.git", values: { returnObjects: true } } }] }} namespace="x:summary" onAction={() => {}} />);
    expect(container.querySelector("[data-summary-section]")?.getAttribute("aria-label")).toBe("summary.git");
  });
  it("renders data as text and limits long lists with shared overflow", () => {
    render(<PluginPanelContent document={{ version: 1, blocks: [{ kind: "section", id: "rows", title: "Rows", rows: Array.from({ length: 6 }, (_, index) => ({ id: String(index), text: `<script>${index}</script>` })) }] }} namespace="plugin:example:summary" onAction={() => {}} />);
    expect(screen.queryByText("<script>5</script>")).toBeNull();
    fireEvent.click(screen.getByTestId("summary-more"));
    expect(screen.getByText("<script>5</script>")).toBeDefined();
    expect(document.querySelector("script")).toBeNull();
  });
  it("keeps group and child fold preferences independent even with equal IDs", () => {
    render(<PluginPanelContent document={{ version: 1, blocks: [{ kind: "group", id: "same", title: "Group", sections: [{ kind: "section", id: "same", title: "Child", empty: "Content" }] }] }} namespace="example:summary" onAction={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Child" }));
    expect(screen.getByRole("button", { name: "Group" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Child" }).getAttribute("aria-expanded")).toBe("false");
  });
  it("shows external destinations in tooltips and rejects credential URLs", () => {
    render(<PluginPanelContent document={{ version: 1, blocks: [{ kind: "section", id: "links", title: "Links", rows: [{ id: "safe", text: "Safe PR", tooltip: "Plugin text", action: { url: "https://github.com/o/r/pull/1" } }, { id: "unsafe", text: "Unsafe PR", action: { url: "https://github.com@evil.example/o/r/pull/1" } }] }] }} namespace="links:summary" onAction={() => {}} />);
    expect(tooltipLabel(screen.getByRole("button", { name: "Safe PR" }))).toBe("https://github.com/o/r/pull/1");
    expect(screen.queryByRole("button", { name: "Unsafe PR" })).toBeNull();
  });
  it("flat groups have independent subsection folds with no inset headings", () => {
    const onAction = vi.fn();
    const { container } = render(<PluginPanelContent document={{ version: 1, blocks: [{ kind: "group", id: "flat", title: "Git", layout: "flat", refresh: { id: "refresh", label: "Refresh git" }, sections: [{ kind: "section", id: "branch", title: "Branch", heading: "hidden", lines: [{ text: "main" }] }, { kind: "section", id: "commits", title: "Commits", rows: [{ id: "one", text: "Fix", action: { id: "commit:aaaaaaa" } }] }] }] }} namespace="flat:summary" onAction={onAction} />);
    expect(screen.queryByRole("button", { name: "Branch" })).toBeNull();
    const commits = screen.getByRole("button", { name: "Commits" });
    fireEvent.click(commits);
    expect(screen.queryByText("Fix")).toBeNull();
    expect(screen.getByText("main")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Commits" })).toBeDefined();
    expect(container.querySelectorAll("[data-panel-flat-section]")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Refresh git" }));
    expect(onAction).toHaveBeenCalledWith("refresh");
    fireEvent.click(screen.getByRole("button", { name: "Git" }));
    expect(screen.queryByText("main")).toBeNull();
  });
  it("puts help beside the title, and only displays the copy when focused", () => {
    render(<PluginPanelContent document={{ version: 3, blocks: [{ kind: "section", id: "commits", title: "Commits", help: "The search was not exhaustive." }] }} namespace="help:summary" />);
    expect(screen.queryByText("The search was not exhaustive.")).toBeNull();
    const help = screen.getByRole("button", { name: "The search was not exhaustive." });
    expect(screen.getByRole("heading", { name: "Commits" }).contains(help)).toBe(true);
    act(() => help.focus());
    expect(screen.getByRole("tooltip").textContent).toBe("The search was not exhaustive.");
  });
});
