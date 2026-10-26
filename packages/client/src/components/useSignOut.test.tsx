import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { useSignOut } from "./useSignOut.js";

describe("useSignOut", () => {
  it("disconnects, then removes the server, then forgets its offline cache - in that order", async () => {
    const store = createSessionStore();
    const order: string[] = [];
    const removeServer = vi.spyOn(store.getState(), "removeServer").mockImplementation((id) => { order.push(`remove:${id}`); });
    const controller = {
      disconnectContext: vi.fn(async (id: string) => { order.push(`disconnect:${id}`); }),
      forgetRelayCache: vi.fn(async (id: string) => { order.push(`forget:${id}`); }),
    } as unknown as Controller;
    const wrapper = ({ children }: { children: ReactNode }) => <AppProvider value={{ store, controller }}>{children}</AppProvider>;
    const { result } = renderHook(() => useSignOut(), { wrapper });

    await result.current("https://relay.test#u-1");

    // The cache clear comes after the row is gone, so a failed clear cannot leave it on screen.
    expect(order).toEqual(["disconnect:https://relay.test#u-1", "remove:https://relay.test#u-1", "forget:https://relay.test#u-1"]);
    expect(removeServer).toHaveBeenCalledTimes(1);
  });
});
