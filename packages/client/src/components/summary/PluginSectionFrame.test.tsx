import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { PluginFrameControllerOptions } from "../../workbench/pluginPane.js";

const captured = vi.hoisted(() => ({ options: undefined as PluginFrameControllerOptions | undefined }));

vi.mock("../../workbench/pluginPane.js", () => ({
  PluginFrameController: class FakePluginFrameController {
    constructor(_closeTab: unknown, options?: PluginFrameControllerOptions) {
      captured.options = options;
    }
    attachTo(): void {}
    setTarget(): void {}
    dispose(): void {}
  },
}));

import { PluginSectionFrame } from "./PluginSectionFrame.js";

const controller = {} as unknown as Controller;

function renderSection(props: Partial<Parameters<typeof PluginSectionFrame>[0]> = {}) {
  const store = createSessionStore();
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [
      {
        sessionId: "s-1",
        machineId: "m-1",
        vendor: "claude",
        cwd: "/repo",
        name: "s-1",
        status: "running",
        startedAt: "2026-10-01T00:00:00Z",
        lastSeq: -1,
        state: "dead",
      },
    ],
  });
  return render(
    <AppProvider value={{ store, controller }}>
      <PluginSectionFrame
        pluginId="cadre.example"
        contributionId="cadre.example.summary"
        title="Example"
        sessionId="s-1"
        collapsed={false}
        onToggle={() => {}}
        collapsible={false}
        {...props}
      />
    </AppProvider>,
  );
}

describe("PluginSectionFrame HTML height sizing (#1103)", () => {
  afterEach(() => {
    cleanup();
    captured.options = undefined;
  });

  it("gives an HTML panel section a definite initial pixel height from sizeHint and resizes on host reports", () => {
    const { container } = renderSection({ collapsible: false });
    const body = container.querySelector("[data-cadre-plugin-section-body]")!;
    const hostDiv = body.firstElementChild as HTMLElement;
    expect(hostDiv.style.height).toBe("240px");

    act(() => {
      captured.options?.panel?.resize?.(312);
    });
    expect(hostDiv.style.height).toBe("312px");

    act(() => {
      captured.options?.panel?.resize?.(undefined);
    });
    expect(hostDiv.style.height).toBe("240px");
  });

  it("uses 150px initial height for compact (collapsible) HTML sections and hides the frame container for native documents", () => {
    const { container } = renderSection({ collapsible: true });
    const body = container.querySelector("[data-cadre-plugin-section-body]")!;
    const hostDiv = body.firstElementChild as HTMLElement;
    expect(hostDiv.style.height).toBe("150px");

    act(() => {
      captured.options?.panel?.render?.({
        version: 1,
        blocks: [{ kind: "section", id: "sec", title: "Native", rows: [{ id: "r1", text: "Row" }] }],
      });
    });
    expect(hostDiv.className).toContain("hidden");
    expect(hostDiv.style.height).toBe("");
  });
});
