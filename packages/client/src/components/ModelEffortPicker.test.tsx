import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelEffortPicker } from "./ModelEffortPicker.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

describe("effort popup navigation", () => {
  beforeEach(() => { vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} })); });
  afterEach(() => { vi.unstubAllGlobals(); });
  function setup(writable = true, efforts?: string[]) {
    const model = { id: "custom", label: "Custom", source: "custom" as const, efforts };
    const onEffort = vi.fn();
    const props = { vendor: "codex" as const, model, models: [model], menu: [model], endpoint: {},
      label: "Custom", effort: "high", writable, modelDisabled: !writable, why: undefined,
      whyId: "why", atLongContext: false, openRequest: 0, onModel: vi.fn(), onEffort,
      providers: { available: true, options: [{ vendor: "codex" as const, disabled: false }], select: vi.fn(), selectProfile: vi.fn() } };
    const store = createSessionStore();
    const controller = new Proxy({}, { get: () => vi.fn(async () => undefined) }) as Controller;
    const view = render(<ModelEffortPicker {...props} />, { wrapper: ({ children }) => <AppProvider value={{ store, controller }}>{children}</AppProvider> });
    return { ...view, props, onEffort, store };
  }

  it("always opens effort first, including an open request and a model without reported effort levels", async () => {
    const { props, rerender } = setup();
    rerender(<ModelEffortPicker {...props} effort={undefined} openRequest={1} />);
    const combined = await screen.findByRole("button", { name: "Custom" });
    expect(document.querySelector(".effort-panel")).not.toBeNull();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(combined);
    expect(screen.getByRole("navigation")).toBeDefined();
    expect(screen.getByRole("listbox")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Reasoning effort for the next message" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("browses another provider without switching until a destination model is picked", async () => {
    const { props, rerender, store } = setup();
    store.getState().setMachines([{ machineId: "m", name: "Machine", online: true, capabilities: ["claude", "codex"],
      lastSeenAt: new Date().toISOString(), models: [{ vendor: "claude", id: "sonnet", label: "Sonnet", source: "vendor" }] }]);
    const select = vi.fn();
    rerender(<ModelEffortPicker {...props} machineId="m" openRequest={1} providers={{ available: true,
      options: [{ vendor: "codex", disabled: false }, { vendor: "claude", disabled: false }], select, selectProfile: vi.fn() }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Custom" }));
    fireEvent.click(within(screen.getByRole("navigation")).getByRole("button", { name: "Claude" }));
    expect(select).not.toHaveBeenCalled();
    expect(screen.queryByRole("option", { name: "Custom" })).toBeNull();
    fireEvent.click(await screen.findByRole("option", { name: "Sonnet" }));
    expect(select).toHaveBeenCalledWith("claude", "sonnet");
    expect(props.onModel).not.toHaveBeenCalled();
  });

  it("keeps effort visible but read-only while allowing provider selection", async () => {
    const { onEffort, props, rerender } = setup(false, ["low", "high"]);
    rerender(<ModelEffortPicker {...props} openRequest={1} />);
    const dial = await screen.findByRole("slider");
    expect(dial.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(dial, { key: "Home" });
    fireEvent.pointerDown(dial, { button: 0 });
    expect(onEffort).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reset to default" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(within(screen.getByRole("navigation")).getByRole("button", { name: "Codex" })).toBeDefined();
  });
});
