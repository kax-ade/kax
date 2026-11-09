import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { MachineProviderAccountsResultMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ProviderAccounts } from "./ProviderAccounts.js";
import { ProviderAccountRequestError } from "../../store/providerAccountErrors.js";
import { changeLocale } from "../../i18n/index.js";

const A = "00000000-0000-4000-8000-000000000001";
const B = "00000000-0000-4000-8000-000000000002";
function snapshot(machineId = "m-1", selected = A): MachineProviderAccountsResultMsg {
  return { type: "machine.providerAccounts.result", machineId, requestId: "r", revision: "1",
    selected: [{ vendor: "codex", accountId: selected }],
    accounts: [
      { id: A, vendor: "codex", name: "Work", retired: false, sealed: true, loginPending: false,
        lastQuota: { measuredAt: "2026-01-01T00:00:00Z", available: true, windows: [{ id: "weekly", usedPercent: 100, resetsAt: "2026-01-08T00:00:00Z" }] } },
      { id: B, vendor: "codex", name: "Personal", retired: false, sealed: false, loginPending: false,
        lastQuota: { measuredAt: "2026-01-01T00:00:00Z", available: false, windows: [] } },
    ] };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }
function harness(over: Partial<Controller> = {}) {
  const controller = { readMachineProviderAccounts: vi.fn(async () => snapshot()),
    selectMachineProviderAccount: vi.fn(async (_machine: string, _vendor: string, id?: string) => snapshot("m-1", id)),
    refreshMachineProviderAccountQuota: vi.fn(async () => { throw new Error("no running chat"); }),
    createMachineProviderAccount: vi.fn(async () => snapshot()),
    retireMachineProviderAccount: vi.fn(async () => snapshot()), ...over } as unknown as Controller;
  const store = createSessionStore();
  const node = (machineId: string, source = controller) => <AppProvider value={{ store, controller: source }}><ProviderAccounts machineId={machineId} machineName="Studio" vendor="codex" /></AppProvider>;
  const mounted = render(node("m-1"));
  return { controller, store, rerender: (machineId: string) => mounted.rerender(node(machineId)), replaceController: (source: Controller) => mounted.rerender(node("m-1", source)) };
}

describe("private coding-provider accounts", () => {
  it("retains the last quota when an ordinary metadata refresh fails", async () => {
    const read = vi.fn().mockResolvedValueOnce(snapshot()).mockRejectedValue(new Error("temporary metadata failure"));
    harness({ readMachineProviderAccounts: read });
    await screen.findByText("Work");
    await userEvent.click(screen.getByRole("button", { name: "Refresh accounts" }));
    await screen.findByText("temporary metadata failure");
    expect(screen.getByText("Work")).toBeTruthy();
    expect(screen.getByText(/100% used/)).toBeTruthy();
  });
  it("clears cached private accounts after ownership is refused", async () => {
    const read = vi.fn().mockResolvedValueOnce(snapshot()).mockRejectedValue(new ProviderAccountRequestError("forbidden"));
    harness({ readMachineProviderAccounts: read });
    await screen.findByText("Work");
    await userEvent.click(screen.getByRole("button", { name: "Refresh accounts" }));
    await screen.findByRole("alert");
    expect(screen.queryByText("Work")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create account" })).toBeNull();
  });
  it("does not reuse a private snapshot through a replacement controller", async () => {
    const { controller, replaceController } = harness();
    await screen.findByText("Work");
    const pending = deferred<MachineProviderAccountsResultMsg>();
    replaceController({ ...controller, readMachineProviderAccounts: vi.fn(() => pending.promise) });
    expect(screen.queryByText("Work")).toBeNull();
    await act(async () => pending.resolve({ ...snapshot(), accounts: [] }));
  });
  it("localizes client-side connection errors", async () => {
    await changeLocale("ja");
    try {
      harness({ readMachineProviderAccounts: vi.fn(async () => { throw new ProviderAccountRequestError("disconnected"); }) });
      expect((await screen.findByRole("alert")).textContent).toBe("このマシンに接続できないため、アカウントのリクエストを送信できませんでした。");
    } finally {
      await changeLocale("en");
    }
  });
  it("shows stale measured quota/reset and unavailable readings, and selects only after an explicit press", async () => {
    const { controller } = harness();
    await screen.findByText("Work");
    expect(screen.getByText(/100% used/).textContent).toContain("Reset reported for");
    expect(screen.getAllByText(/Stale/)).toHaveLength(2);
    expect(screen.getByText("The provider could not report quota.")).toBeTruthy();
    expect(controller.selectMachineProviderAccount).not.toHaveBeenCalled();
    const personal = screen.getByText("Personal").closest("article")!;
    await userEvent.click(within(personal).getByRole("button", { name: "Use for future chats" }));
    expect(controller.selectMachineProviderAccount).toHaveBeenCalledWith("m-1", "codex", B);
    await waitFor(() => expect(within(personal).getByText("Selected for future chats")).toBeTruthy());
    await userEvent.click(within(personal).getByRole("button", { name: "Refresh quota" }));
    await screen.findByText("no running chat");
    expect(screen.getByText(/100% used/)).toBeTruthy();
    expect(controller.selectMachineProviderAccount).toHaveBeenCalledTimes(1);
  });
  it("renders owner refusal without revealing an account list", async () => {
    harness({ readMachineProviderAccounts: vi.fn(async () => { throw new Error("only this machine's owner may read or manage coding-provider accounts"); }) });
    await screen.findByRole("alert");
    expect(screen.queryByText("Work")).toBeNull();
    expect(screen.getByText(/Only this machine’s owner/)).toBeTruthy();
  });
  it("quarantines interrupted logins without offering a command that cannot finish them", async () => {
    const interrupted = snapshot();
    interrupted.accounts[1]!.loginPending = true;
    harness({ readMachineProviderAccounts: vi.fn(async () => interrupted) });
    await screen.findByText("Login interrupted — retire and replace this account");
    const row = within(screen.getByText("Personal").closest("article")!);
    expect(row.getByRole("button", { name: "Use for future chats" }).hasAttribute("disabled")).toBe(true);
    expect(row.queryByText(/cadre provider-accounts login/)).toBeNull();
  });
  it("ignores old-machine answers", async () => {
    const old = deferred<MachineProviderAccountsResultMsg>();
    const { rerender } = harness({ readMachineProviderAccounts: vi.fn((machineId) => machineId === "m-1" ? old.promise : Promise.resolve({ ...snapshot("m-2"), accounts: [] })) });
    rerender("m-2");
    await screen.findByRole("button", { name: "Create account" });
    await act(async () => old.resolve(snapshot()));
    expect(screen.queryByText("Work")).toBeNull();
  });
  it("keeps the latest mutation result when a prior same-machine read finishes late", async () => {
    const old = deferred<MachineProviderAccountsResultMsg>();
    const read = vi.fn().mockImplementationOnce(() => old.promise).mockResolvedValue(snapshot());
    const { rerender, controller } = harness({ readMachineProviderAccounts: read });
    // Re-entering the same account page issues another read while the original is in flight.
    rerender("m-2"); rerender("m-1");
    await screen.findByText("Personal");
    await userEvent.click(within(screen.getByText("Personal").closest("article")!).getByRole("button", { name: "Use for future chats" }));
    await waitFor(() => expect(controller.selectMachineProviderAccount).toHaveBeenCalled());
    await act(async () => old.resolve(snapshot()));
    expect(within(screen.getByText("Personal").closest("article")!).getByText("Selected for future chats")).toBeTruthy();
  });
});
