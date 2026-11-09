import { act, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { changeLocale } from "../../i18n/index.js";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MacTitleBar } from "./MacTitleBar.js";

const session = (sessionId: string, name: string): SessionSummary => ({
  sessionId, name, machineId: "m-1", vendor: "claude", cwd: "/x", status: "running",
  startedAt: "2026-06-08T10:00:00Z", lastSeq: -1, state: "alive",
});

afterEach(async () => { await changeLocale("en"); });

describe("macOS title bar", () => {
  it("tracks the active chat and hides stale titles for other pages and editors", () => {
    const store = createSessionStore();
    const editorColumn = createRef<HTMLElement>();
    store.setState({ sessions: new Map([["s-1", session("s-1", "First chat")], ["s-2", session("s-2", "Second chat")]]), activeSessionId: "s-1", sessionEditorActive: true });
    const content = (pageOpen: boolean) => <AppProvider value={{ store, controller: {} as Controller }}><MacTitleBar editorColumn={editorColumn} pageOpen={pageOpen} /></AppProvider>;
    const view = render(content(false));
    expect(screen.getByText("First chat")).toBeTruthy();

    act(() => store.setState({ activeSessionId: "s-2" }));
    expect(screen.getByText("Second chat")).toBeTruthy();
    expect(screen.queryByText("First chat")).toBeNull();

    view.rerender(content(true));
    expect(screen.queryByText("Second chat")).toBeNull();
    view.rerender(content(false));
    act(() => store.setState({ sessionEditorActive: false }));
    expect(screen.queryByText("Second chat")).toBeNull();

    act(() => store.setState({ sessionEditorActive: true, activeDraftMachineId: "m-1" }));
    expect(screen.queryByText("Second chat")).toBeNull();
    expect(view.container.querySelector("[data-window-chat-title]")?.textContent).toContain("m-1");
  });

  it("updates a draft title when the language changes", async () => {
    const store = createSessionStore();
    store.setState({ activeDraftMachineId: "m-1", sessionEditorActive: true });
    const view = render(<AppProvider value={{ store, controller: {} as Controller }}><MacTitleBar editorColumn={createRef<HTMLElement>()} pageOpen={false} /></AppProvider>);
    expect(view.container.querySelector("[data-window-chat-title]")?.textContent).toContain("New chat");
    await act(async () => { await changeLocale("zh-CN"); });
    expect(view.container.querySelector("[data-window-chat-title]")?.textContent).not.toContain("New chat");
  });
});
