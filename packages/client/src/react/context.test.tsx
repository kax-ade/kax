import { memo } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProvider, useController, useSessionState } from "./context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

describe("AppProvider context stability", () => {
  it("does not re-render memoized consumers when re-rendered with a fresh wrapper object holding the same store and controller", () => {
    const store = createSessionStore();
    const controller = {} as Controller;
    let renders = 0;

    const MemoChild = memo(function MemoChild() {
      renders += 1;
      useController();
      const connection = useSessionState((s) => s.connection);
      return <span>{connection}</span>;
    });

    const { rerender } = render(
      <AppProvider value={{ store, controller }}>
        <MemoChild />
      </AppProvider>,
    );
    expect(renders).toBe(1);

    // Passing a brand-new inline `{ store, controller }` literal (as AppShell does on activeSessionId
    // changes) must keep the context value stable so React.memo rows in ChatList do not re-render.
    rerender(
      <AppProvider value={{ store, controller }}>
        <MemoChild />
      </AppProvider>,
    );
    expect(renders).toBe(1);

    // Changing either reference still propagates normally.
    const nextController = {} as Controller;
    rerender(
      <AppProvider value={{ store, controller: nextController }}>
        <MemoChild />
      </AppProvider>,
    );
    expect(renders).toBe(2);
  });
});
