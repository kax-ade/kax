import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { PromptEnhanceResultMsg } from "@cadre/protocol";
import { usePlanReview } from "./PlanReview.js";

const READY = { settings: { enabled: true, vendor: "claude" as const, model: "sonnet" }, version: "v1", ready: true, planReview: true };
const answer = (over: Partial<PromptEnhanceResultMsg> = {}): PromptEnhanceResultMsg => ({ type: "prompt.enhance.result", machineId: "m1", requestId: "r1", purpose: "plan", outcome: "ok", vendor: "claude", model: "sonnet", text: "## Steps\n\n1. Test first.", ...over });
function deferred() {
  let resolve!: (value: PromptEnhanceResultMsg) => void;
  return { promise: new Promise<PromptEnhanceResultMsg>((r) => { resolve = r; }), resolve: (value = answer()) => resolve(value) };
}
function harness(snapshot = READY) {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "local", online: true, capabilities: ["claude"], lastSeenAt: "now", promptEnhancement: snapshot }]);
  const pending = deferred();
  const enhance = vi.fn((_machine: string, _input: string, _opts: { purpose?: "plan"; signal?: AbortSignal; expectedSettingsVersion?: string }) => pending.promise);
  const dispatch = vi.fn();
  const controller = { enhancePrompt: enhance, readPromptEnhancement: vi.fn(async () => READY) } as unknown as Controller;
  function Composer({ request = "fix parser", identity = "target1", disabled = false }) {
    const review = usePlanReview({ machineId: "m1", request, identity, disabled, dispatch });
    return <>{review.action}{review.card}<button onClick={() => { if (review.requestSend()) dispatch(request); }}>Send</button><span data-testid="locked">{String(review.locked)}</span></>;
  }
  const view = render(<AppProvider value={{ store, controller }}><Composer /></AppProvider>);
  const rerender = (props: { request?: string; identity?: string; disabled?: boolean }) => view.rerender(<AppProvider value={{ store, controller }}><Composer {...props} /></AppProvider>);
  const start = () => { fireEvent.click(screen.getByRole("button", { name: "Review next plan" })); fireEvent.click(screen.getByText("Send")); };
  return { ...view, rerender, pending, enhance, dispatch, start, store };
}

it("arms one message, displays Markdown, and dispatches only once on explicit approval", async () => {
  const h = harness(); h.start();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.enhance).toHaveBeenCalledWith("m1", "fix parser", expect.objectContaining({ purpose: "plan", expectedSettingsVersion: "v1", signal: expect.any(AbortSignal) }));
  expect(screen.getByTestId("locked").textContent).toBe("true");
  await act(async () => h.pending.resolve());
  expect(screen.getByRole("heading", { name: "Steps" })).toBeDefined();
  expect(screen.getByText(/Assistance: Claude · sonnet/)).toBeDefined();
  fireEvent.click(screen.getByText("Send"));
  expect(h.enhance).toHaveBeenCalledTimes(1); expect(h.dispatch).not.toHaveBeenCalled();
  const approve = screen.getByText("Approve and start");
  fireEvent.click(approve); fireEvent.click(approve);
  expect(h.dispatch).toHaveBeenCalledTimes(1);
  expect(h.dispatch).toHaveBeenCalledWith("fix parser\n\nApproved plan (revision 1):\n## Steps\n\n1. Test first.");
  expect(screen.queryByRole("region", { name: "Review plan" })).toBeNull();
  fireEvent.click(screen.getByText("Send"));
  expect(h.dispatch).toHaveBeenCalledTimes(2); // The toggle applies to one message only.
});

it("invalidates approval during revision and requires a fresh explicit approval", async () => {
  const h = harness(); h.start(); await act(async () => h.pending.resolve());
  const revision = deferred(); h.enhance.mockReturnValueOnce(revision.promise);
  fireEvent.click(screen.getByText("Make changes"));
  expect((screen.getByText("Approve and start") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("What should change?"), { target: { value: "add rollback" } });
  fireEvent.click(screen.getByText("Generate revised plan"));
  expect(screen.queryByText("Approve and start")).toBeNull();
  expect(h.enhance.mock.calls[1]?.[1]).toContain("Previous unapproved plan:");
  expect(h.enhance.mock.calls[1]?.[1]).toContain("add rollback");
  await act(async () => revision.resolve(answer({ text: "2. Roll back on failure." })));
  expect(h.dispatch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Approve and start"));
  expect(h.dispatch.mock.calls[0]?.[0]).toContain("Approved plan (revision 2):\n2. Roll back on failure.");
});

it("cancels a pending request and ignores its late completion", async () => {
  const h = harness(); h.start();
  const signal = h.enhance.mock.calls[0]?.[2]?.signal;
  fireEvent.click(screen.getByText("Cancel plan"));
  expect(signal?.aborted).toBe(true);
  await act(async () => h.pending.resolve());
  expect(screen.queryByText("Approve and start")).toBeNull(); expect(h.dispatch).not.toHaveBeenCalled();
});

it.each([{ identity: "different target or attachments" }, { request: "changed request" }, { disabled: true }])("invalidates a pending plan when its destination or access changes: %j", async (props) => {
  const h = harness(); h.start(); h.rerender(props);
  expect(h.enhance.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  await act(async () => h.pending.resolve());
  expect(screen.getByRole("alert").textContent).toMatch(/changed/);
  expect(screen.queryByText("Approve and start")).toBeNull(); expect(h.dispatch).not.toHaveBeenCalled();
});

it.each([
  { purpose: undefined }, { truncated: true }, { text: " " }, { vendor: undefined }, { model: "different-model" },
  { outcome: "error" as const, error: { code: "provider" as const, message: "provider unavailable" } },
])("shows an honest error for incomplete or unsupported results: %j", async (result) => {
  const h = harness(); h.start(); await act(async () => h.pending.resolve(answer(result)));
  expect(screen.getByRole("alert")).toBeDefined(); expect(screen.queryByText("Approve and start")).toBeNull(); expect(h.dispatch).not.toHaveBeenCalled();
});

it("does not call old daemons that lack the explicit capability", () => {
  const h = harness({ ...READY, planReview: false }); h.start();
  expect(h.enhance).not.toHaveBeenCalled();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(screen.getByText(/Configure Claude/)).toBeDefined();
  fireEvent.click(screen.getByText("Send"));
  expect(h.dispatch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Review next plan" }));
  fireEvent.click(screen.getByText("Send"));
  expect(h.dispatch).toHaveBeenCalledTimes(1);
});

it("aborts on unmount", () => {
  const h = harness(); h.start(); h.unmount();
  expect(h.enhance.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
});


it.each(["Retry", "Send"])("retries a failed revision through %s with the same feedback and fresh approval", async (action) => {
  const h = harness(); h.start(); await act(async () => h.pending.resolve());
  const revised = deferred(); h.enhance.mockReturnValueOnce(revised.promise);
  fireEvent.click(screen.getByText("Make changes"));
  fireEvent.change(screen.getByLabelText("What should change?"), { target: { value: "add rollback" } });
  fireEvent.click(screen.getByText("Generate revised plan"));
  await act(async () => revised.resolve(answer({ outcome: "error", error: { code: "failed", message: "network unavailable" } })));
  expect(screen.getByRole("alert").textContent).toBe("network unavailable");
  const retried = deferred(); h.enhance.mockReturnValueOnce(retried.promise);
  fireEvent.click(screen.getByText(action));
  expect(h.enhance.mock.calls[2]?.[1]).toBe(h.enhance.mock.calls[1]?.[1]);
  await act(async () => retried.resolve(answer({ text: "Test and roll back if needed." })));
  expect(h.dispatch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Approve and start"));
  expect(h.dispatch.mock.calls[0]?.[0]).toContain("Approved plan (revision 2):");
});
