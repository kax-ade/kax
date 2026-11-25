import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUNDLED_MANIFESTS } from "#bundled-plugins/manifests";
import { AppProvider } from "../../react/context.js";
import { seedSession } from "../../scenarios/seed.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { setPluginHostRuntime, type PluginHostRuntime } from "../../plugins/hostRuntime.js";
import { clearMachinePlugins, setMachinePlugins } from "../../workbench/pluginRegistry.js";
import { TranscriptSessionProvider } from "../transcript/transcriptSession.js";
import { MarkdownContent } from "./Markdown.js";

const manifest = BUNDLED_MANIFESTS.find((entry) => entry.id === "cadre.github");
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  clearMachinePlugins("m-github");
});

function fixture(url: string, enabled: boolean, caption = "GitHub item") {
  const call = vi.fn(async () => ({ title: "Preview title", state: "open", author: "octocat", summary: "Details." }));
  cleanups.push(setPluginHostRuntime({ call } as unknown as PluginHostRuntime));
  if (manifest) setMachinePlugins("m-github", [{ enabled, manifest }]);
  const store = createSessionStore();
  seedSession(store, { sessionId: "s-preview", machineId: "m-github", vendor: "codex", cwd: "/repo",
    name: "Chat", state: "alive", status: "running", startedAt: "2026-11-01T00:00:00Z", lastSeq: 0 });
  render(<AppProvider value={{ store, controller: {} as Controller }}>
    <TranscriptSessionProvider sessionId="s-preview">
      <MarkdownContent text={`[${caption}](${url})`} />
    </TranscriptSessionProvider>
  </AppProvider>);
  return { call, anchor: screen.getByRole("link") };
}

describe("GitHub link previews", () => {
  it.each([["issues/1", "issue"], ["pull/2", "pull"], ["commit/ABCDEF0", "commit"]])(
    "looks up %s only on focus, without changing navigation",
    async (path, kind) => {
      const canonical = `https://github.com/o/r/${path}`;
      const { call, anchor } = fixture(`${canonical}?tab=readme#section`, true);
      expect(anchor.getAttribute("href")).toBe(`${canonical}?tab=readme#section`);
      expect(call).not.toHaveBeenCalled();
      fireEvent.focus(anchor);
      if (!manifest) {
        expect(call).not.toHaveBeenCalled();
        return;
      }
      expect(await screen.findByText("Preview title")).not.toBeNull();
      expect(document.querySelector("[data-chat-link-preview]")?.getAttribute("data-chat-link-preview")).toBe(kind);
      expect(call).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith(expect.objectContaining({ machineId: "m-github", sessionId: "s-preview", pluginId: "cadre.github" }),
        "linkPreview", { url: canonical });
      act(() => setMachinePlugins("m-github", [{ enabled: false, manifest }]));
      expect(screen.queryByText("Preview title")).toBeNull();
    },
  );

  it.each([
    ["https://github.com/o/r/issues/1", false, "Disabled plugin"],
    ["https://github.com.evil.example/o/r/pull/1", true, "Unrelated host"],
    ["https://github.com/o/r/../another/issues/1", true, "Noncanonical link"],
    ["https://github.com/o/r/issues/1", true, "https://example.com"],
  ] as const)("does not request metadata for %s (%s, %s)", (path, enabled, caption) => {
    const { call, anchor } = fixture(path, enabled, caption);
    fireEvent.focus(anchor);
    expect(call).not.toHaveBeenCalled();
    expect(anchor.getAttribute("href")).toBe(path);
  });
});
