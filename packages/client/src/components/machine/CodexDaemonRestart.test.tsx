import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { CodexDaemonRestart } from "./CodexDaemonRestart.js";

function mount(disabled = false, restart = vi.fn(async () => {})) {
  const store = createSessionStore();
  const controller = { restartMachineCodexDaemon: restart } as unknown as Controller;
  const view = (blocked: boolean) => (
    <AppProvider value={{ store, controller }}><CodexDaemonRestart machineId="machine-2" disabled={blocked} /></AppProvider>
  );
  const rendered = render(view(disabled));
  return { restart, rerender: (blocked: boolean) => rendered.rerender(view(blocked)) };
}

describe("CodexDaemonRestart", () => {
  it("requires confirmation, targets the machine and reports completion", async () => {
    const user = userEvent.setup();
    const { restart } = mount();
    await user.click(screen.getByRole("button", { name: "Restart Codex app-server daemon" }));
    expect(restart).not.toHaveBeenCalled();
    expect(screen.getByText(/Active turns on that daemon may be interrupted/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Restart" }));
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledWith("machine-2");
    expect((await screen.findByRole("status")).textContent).toBe("Codex app-server daemon restarted.");
  });

  it("cancels without sending and disables restart when the machine is not writable", async () => {
    const user = userEvent.setup();
    const { restart, rerender } = mount();
    await user.click(screen.getByRole("button", { name: "Restart Codex app-server daemon" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(restart).not.toHaveBeenCalled();
    rerender(true);
    expect((screen.getByRole("button", { name: "Restart Codex app-server daemon" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("checks access again when confirmation is open", async () => {
    const user = userEvent.setup();
    const { restart, rerender } = mount();
    await user.click(screen.getByRole("button", { name: "Restart Codex app-server daemon" }));
    rerender(true);
    expect((screen.getByRole("button", { name: "Restart" }) as HTMLButtonElement).disabled).toBe(true);
    expect(restart).not.toHaveBeenCalled();
  });

  it("prevents duplicate restarts until the daemon answers and renders CLI failures", async () => {
    const user = userEvent.setup();
    let reject!: (reason: Error) => void;
    const restart = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    mount(false, restart);
    await user.click(screen.getByRole("button", { name: "Restart Codex app-server daemon" }));
    await user.click(screen.getByRole("button", { name: "Restart" }));
    expect((screen.getByRole("button", { name: "Restarting Codex daemon…" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { reject(new Error("unrecognized subcommand daemon")); });
    expect(screen.getByRole("alert").textContent).toBe("unrecognized subcommand daemon");
    expect((screen.getByRole("button", { name: "Restart Codex app-server daemon" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
