import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { useSetupMachine } from "./useSetupMachine.js";
import type { ReactNode } from "react";

beforeEach(() => localStorage.clear());
function observer(overrides: Partial<Controller> = {}) {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "local", name: "This machine", online: true, capabilities: ["claude"], lastSeenAt: "2026-10-08" }], "local");
  store.getState().setConnection("connected");
  const controller = {
    readMachineNode: vi.fn(async () => ({ resolution: { node: { path: "/node" } } })),
    readMachineProviders: vi.fn(async () => ({ providers: [] })),
    ...overrides,
  } as unknown as Controller;
  const hook = renderHook(() => useSetupMachine(true), { wrapper: ({ children }: { children: ReactNode }) => <AppProvider value={{ store, controller }}>{children}</AppProvider> });
  return { ...hook, store, controller };
}

it("retains an independent runtime answer when the provider read fails and retries", async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error("provider read failed")).mockResolvedValue({ providers: [] });
  const { result } = observer({ readMachineProviders: read });
  await waitFor(() => expect(result.current.error).toBe("provider read failed"));
  expect(result.current.node?.node?.path).toBe("/node");
  act(() => result.current.refresh());
  await waitFor(() => expect(result.current.providers).toEqual([]));
  expect(result.current.error).toBeUndefined();
});

it("does not stack or starve reads that outlast a polling interval", async () => {
  vi.useFakeTimers();
  try {
    let settle!: (value: unknown) => void;
    const read = vi.fn(() => new Promise((resolve) => { settle = resolve; })) as unknown as Controller["readMachineProviders"];
    const { result, unmount } = observer({ readMachineProviders: read });
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(read).toHaveBeenCalledOnce();
    await act(async () => settle({ providers: [] }));
    expect(result.current.providers).toEqual([]);
    unmount();
  } finally { vi.useRealTimers(); }
});

it("adopts runtime readiness before a pending provider read settles", async () => {
  const { result } = observer({ readMachineProviders: vi.fn(() => new Promise(() => {})) });
  await waitFor(() => expect(result.current.node?.node?.path).toBe("/node"));
  expect(result.current.providers).toBeUndefined();
});

it("masks old readiness on disconnect and ignores the old connection's reply", async () => {
  let settle!: (value: unknown) => void;
  const read = vi.fn().mockResolvedValueOnce({ providers: [] }).mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  const { store, result } = observer({ readMachineProviders: read });
  await waitFor(() => expect(result.current.settled).toBe(true));
  act(() => result.current.refresh());
  act(() => store.getState().setConnection("disconnected"));
  expect(result.current.node).toBeUndefined();
  expect(result.current.providers).toBeUndefined();
  await act(async () => settle({ providers: [] }));
  expect(result.current.providers).toBeUndefined();
});

/** The environment check's Check again waits on this, so it must resolve only once the answer is in. */
it("resolves a re-read only after its answer is adopted, and never hangs on a disconnect", async () => {
  let settle!: (value: unknown) => void;
  const read = vi.fn().mockResolvedValueOnce({ providers: [] }).mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  const { store, result } = observer({ readMachineProviders: read });
  await waitFor(() => expect(result.current.settled).toBe(true));
  let done = false;
  act(() => { void result.current.reread().then(() => { done = true; }); });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await act(async () => { await Promise.resolve(); });
  expect(done).toBe(false);
  await act(async () => settle({ providers: [{ vendor: "claude", mode: "cli", profiles: [] }] }));
  await waitFor(() => expect(done).toBe(true));
  expect(result.current.providers).toHaveLength(1);

  read.mockImplementationOnce(() => new Promise(() => {}));
  let abandoned = false;
  act(() => { void result.current.reread().then(() => { abandoned = true; }); });
  act(() => store.getState().setConnection("disconnected"));
  await waitFor(() => expect(abandoned).toBe(true));
});
