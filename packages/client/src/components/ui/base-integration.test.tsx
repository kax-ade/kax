import { createContext, useContext } from "react";
import { act, render, renderHook, screen } from "@testing-library/react";
import { create } from "zustand";
import { expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { createContextStoreHook } from "../../../../assistant-ui-base/src/context/react/utils/createContextStoreHook.js";
import { Dialog, DialogContent, DialogTitle } from "./dialog.js";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "./dropdown-menu.js";
import { dismissCancelled } from "./popup-events.js";

it("lets outside-focus handlers cancel dismissal based on the destination", () => {
  const toggle = document.createElement("button");
  const inside = document.createElement("input");
  const event = new FocusEvent("focusout", { relatedTarget: toggle });
  inside.dispatchEvent(event);
  const cancel = vi.fn();
  dismissCancelled({ onInteractOutside: (outside) => {
    if (outside.target === toggle) outside.preventDefault();
  } }, { reason: "focus-out", event, cancel });
  expect(cancel).toHaveBeenCalledOnce();
});

it("runs React 19 callback-ref cleanup when dialog content is removed", () => {
  const cleanup = vi.fn();
  const ref = vi.fn(() => cleanup);
  const view = render(<Dialog open><DialogContent ref={ref}><DialogTitle>Settings</DialogTitle></DialogContent></Dialog>);
  expect(screen.getByRole("dialog")).toBeTruthy();
  view.unmount();
  expect(cleanup).toHaveBeenCalled();
});

it("keeps a cancelled checkbox action open while changing its checked value", async () => {
  const click = vi.fn();
  const change = vi.fn();
  render(<DropdownMenu defaultOpen><DropdownMenuTrigger>Options</DropdownMenuTrigger>
    <DropdownMenuContent><DropdownMenuCheckboxItem defaultChecked={false} onClick={click}
      onCheckedChange={change} onSelect={(event) => event.preventDefault()}>Pin</DropdownMenuCheckboxItem></DropdownMenuContent>
  </DropdownMenu>);
  await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Pin" }));
  expect(click).toHaveBeenCalledOnce();
  expect(change).toHaveBeenCalledWith(true, expect.anything());
  expect(screen.getByRole("menu")).toBeTruthy();
});

it("exposes an indeterminate checkbox as mixed and shows its selection indicator", () => {
  render(<DropdownMenu defaultOpen><DropdownMenuTrigger>Options</DropdownMenuTrigger>
    <DropdownMenuContent><DropdownMenuCheckboxItem checked="indeterminate">Pin</DropdownMenuCheckboxItem></DropdownMenuContent>
  </DropdownMenu>);
  const item = screen.getByRole("menuitemcheckbox", { name: "Pin" });
  expect(item.getAttribute("aria-checked")).toBe("mixed");
  expect(item.querySelector("svg")).not.toBeNull();
});

it("supports derived object selections and optional contexts without changing hook order", () => {
  const store = create(() => ({ value: 1 }));
  const context = createContext<{ runtime: typeof store } | null>(null);
  function useRuntimeContext() { return useContext(context); }
  const { runtime: useRuntime } = createContextStoreHook(useRuntimeContext, "runtime");
  let available = true;
  const select = (state: { value: number }) => ({ doubled: state.value * 2 });
  const view = renderHook(() => useRuntime({ optional: true, selector: select }), {
    wrapper: ({ children }) => <context.Provider value={available ? { runtime: store } : null}>{children}</context.Provider>,
  });
  expect(view.result.current).toEqual({ doubled: 2 });
  act(() => store.setState({ value: 2 }));
  expect(view.result.current).toEqual({ doubled: 4 });
  available = false;
  view.rerender();
  expect(view.result.current).toBeNull();
  available = true;
  view.rerender();
  expect(view.result.current).toEqual({ doubled: 4 });
});
