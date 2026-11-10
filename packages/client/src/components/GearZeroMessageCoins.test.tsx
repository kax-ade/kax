import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useGearZeroMessageCoins } from "./GearZeroMessageCoins.js";
import { pluginHostRuntime, setPluginHostRuntime, resetPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";
import { MESSAGE_CONFIRM, MESSAGE_QUOTE, MESSAGE_REVOKE, MESSAGE_STATUS } from "../plugins/gearZeroMessageCoins.js";
import { confirmPluginAction } from "../plugins/pluginConfirm.js";
vi.mock("../plugins/pluginConfirm.js", () => ({ confirmPluginAction: vi.fn(), MESSAGE_COINS_EFFECT: "plugin.confirm.effectMessageCoins" }));
const identity = { pluginId: "cadre.gear-zero-assets", contributionId: "cadre.gear-zero-assets.editor", machineId: "local", sessionId: "native-chat", workspacePath: "/native/project" };
const text = "Please draw a forest. You may use fifty coins.";
const ordinary = vi.fn();
let uncertain = false;
let testDestination = 0;
let status: Record<string, unknown>;
const calls: { method: string; params: Record<string, unknown> }[] = [];
function View({ available = true, target = identity, draft = text }: { available?: boolean; target?: typeof identity; draft?: string }) {
  const coins = useGearZeroMessageCoins({ identity: target, available, disabled: false, ordinary });
  return <>{coins.control}<button onClick={() => { if (!coins.send(draft)) ordinary(draft); }}>Send draft</button></>;
}
beforeEach(() => {
  identity.sessionId = `native-chat-${++testDestination}`;
  localStorage.clear(); calls.length = 0; uncertain = false; ordinary.mockReset();
  vi.mocked(confirmPluginAction).mockReset().mockResolvedValue(true);
  status = { mode: "standing", paused: false, pendingDeliveries: 0 };
  setPluginHostRuntime({ canWrite: () => true, call: async (_identity: unknown, method: string, raw: unknown) => {
    const params = (raw ?? {}) as Record<string, unknown>; calls.push({ method, params });
    if (method === MESSAGE_STATUS) return { ok: true, value: status };
    if (method === MESSAGE_QUOTE) return { ok: true, value: { token: "b".repeat(32), kind: params.words ? "spoken" : "send", text, words: params.words ?? null, limit: params.limit, spent: 0, held: 0, remaining: params.limit, coins: 100, sessionId: identity.sessionId, machineId: identity.machineId, project: identity.workspacePath, accountId: "owner", server: "https://gearzero.ai" } };
    if (method === MESSAGE_CONFIRM) { if (uncertain) throw new Error("lost reply"); status = { mode: "message", paused: true, pendingDeliveries: 1 }; return { ok: true, value: { submitted: true } }; }
    throw new Error(`Unexpected method ${method}`);
  } } as unknown as PluginHostRuntime);
});
afterEach(() => { cleanup(); resetPluginHostRuntime(); });
it("starts with ordinary Send and zero proposal; saving a proposal authorizes nothing", async () => {
  render(<View />); await act(async () => { await Promise.resolve(); }); fireEvent.click(screen.getByText("Message coins"));
  fireEvent.change(screen.getByLabelText("Proposed coins per message"), { target: { value: "50" } });
  expect(calls.filter(call => call.method !== MESSAGE_STATUS)).toEqual([]);
  fireEvent.click(screen.getByText("Send draft")); expect(ordinary).toHaveBeenCalledWith(text);
});
it("zero Send uses native receipt submission and distinguishes pending from accepted", async () => {
  render(<View />); fireEvent.click(screen.getByText("Message coins"));
  fireEvent.click(screen.getByLabelText("Review message coins on Send")); fireEvent.click(screen.getByText("Send draft"));
  await waitFor(() => expect(calls.filter(call => call.method === MESSAGE_CONFIRM)).toHaveLength(1));
  expect(confirmPluginAction).not.toHaveBeenCalled(); expect(ordinary).not.toHaveBeenCalled();
  await screen.findByText(/Funding paused; 1 unresolved deliveries/);
});
it("a cancelled financial review preserves exact words until an explicit ordinary Send", async () => {
  vi.mocked(confirmPluginAction).mockResolvedValue(false);
  render(<View />); fireEvent.click(screen.getByText("Message coins")); fireEvent.click(screen.getByLabelText("Review message coins on Send"));
  fireEvent.change(screen.getByLabelText("Proposed coins per message"), { target: { value: "50" } }); fireEvent.click(screen.getByText("Send draft"));
  const fallback = await screen.findByRole("button", { name: "Send without a message grant" });
  expect(calls.some(call => call.method === MESSAGE_CONFIRM)).toBe(false); expect(ordinary).not.toHaveBeenCalled();
  expect(screen.getByText(text).tagName).toBe("PRE"); fireEvent.click(fallback); expect(ordinary).toHaveBeenCalledOnce(); expect(ordinary).toHaveBeenCalledWith(text);
});
it("an uncertain result offers inspection and never retries or offers an immediate fallback Send", async () => {
  uncertain = true; render(<View />); fireEvent.click(screen.getByText("Message coins")); fireEvent.click(screen.getByLabelText("Review message coins on Send")); fireEvent.click(screen.getByText("Send draft"));
  await screen.findByText(/submission result is uncertain/);
  expect(screen.queryByRole("button", { name: "Send without a message grant" })).toBeNull();
  expect(calls.filter(call => call.method === MESSAGE_CONFIRM)).toHaveLength(1); expect(ordinary).not.toHaveBeenCalled();
});
it("shows a native spoken proposal but waits for the owner's separate review", async () => {
  status = { mode: "message", paused: false, pendingDeliveries: 0, receipt: { id: "receipt", text, accountId: "owner", server: "https://gearzero.ai" }, proposal: { receiptId: "receipt", words: "use fifty coins", limit: 50 } };
  render(<View />); fireEvent.click(screen.getByText("Message coins"));
  await screen.findByText(/Spoken proposal:/); expect(calls.some(call => call.method === MESSAGE_CONFIRM)).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Review spoken grant" }));
  await waitFor(() => expect(confirmPluginAction).toHaveBeenCalledOnce());
  expect(calls.find(call => call.method === MESSAGE_QUOTE)?.params).toEqual({ words: "use fifty coins", limit: 50, environment: "https://gearzero.ai" });
});

it("cancels an old chat's pending exact review when the native destination changes", async () => {
  const runtime = pluginHostRuntime()!;
  let release: (() => void) | undefined;
  setPluginHostRuntime({ ...runtime, call: async (target, method, params) => {
    if (method === MESSAGE_QUOTE) return new Promise(resolve => { release = () => { void runtime.call(target, method, params).then(resolve); }; });
    return runtime.call(target, method, params);
  } });
  const view = render(<View />);
  fireEvent.click(screen.getByText("Message coins")); fireEvent.click(screen.getByLabelText("Review message coins on Send"));
  fireEvent.change(screen.getByLabelText("Proposed coins per message"), { target: { value: "50" } }); fireEvent.click(screen.getByText("Send draft"));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  view.rerender(<View target={{ ...identity, sessionId: "other-chat" }} />);
  await act(async () => { release!(); await Promise.resolve(); });
  expect(confirmPluginAction).not.toHaveBeenCalled();
  expect(calls.some(call => call.method === MESSAGE_CONFIRM)).toBe(false);
  expect(ordinary).not.toHaveBeenCalled();
});

it("does not refresh an old chat after a delayed revoke completes in a new chat", async () => {
  let release: (() => void) | undefined;
  const reads: string[] = [];
  const runtime = pluginHostRuntime()!;
  setPluginHostRuntime({ ...runtime, call: async (target, method, params) => {
    if (method === MESSAGE_STATUS) {
      reads.push(target.sessionId!);
      return { ok: true, value: target.sessionId === identity.sessionId ? { mode: "message", paused: false, pendingDeliveries: 0, receipt: { id: "receipt", text, accountId: "owner", server: "https://gearzero.ai" } } : { mode: "standing", paused: false, pendingDeliveries: 0 } };
    }
    if (method === MESSAGE_REVOKE) return new Promise(resolve => { release = () => resolve({ ok: true, value: { revoked: true } }); });
    return runtime.call(target, method, params);
  } });
  const view = render(<View />); fireEvent.click(screen.getByText("Message coins"));
  fireEvent.click(await screen.findByRole("button", { name: "Revoke message allowance" }));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  view.rerender(<View target={{ ...identity, sessionId: "other-chat" }} />);
  await waitFor(() => expect(reads).toContain("other-chat"));
  const oldReads = reads.filter(id => id === identity.sessionId).length;
  await act(async () => { release!(); await Promise.resolve(); });
  expect(reads.filter(id => id === identity.sessionId)).toHaveLength(oldReads);
  expect(screen.queryByText(text)).toBeNull();
});

it("keeps an overlapping second draft when the first review succeeds", async () => {
  const runtime = pluginHostRuntime()!;
  let release: (() => void) | undefined;
  setPluginHostRuntime({ ...runtime, call: async (target, method, params) => {
    if (method === MESSAGE_QUOTE) return new Promise(resolve => { release = () => { void runtime.call(target, method, params).then(resolve); }; });
    return runtime.call(target, method, params);
  } });
  const view = render(<View />);
  fireEvent.click(screen.getByText("Message coins")); fireEvent.click(screen.getByLabelText("Review message coins on Send"));
  fireEvent.click(screen.getByText("Send draft"));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  view.rerender(<View draft="Second distinct draft" />);
  fireEvent.click(screen.getByText("Send draft"));
  await act(async () => { release!(); await Promise.resolve(); });
  await screen.findByRole("button", { name: "Send without a message grant" });
  expect(screen.getByText("Second distinct draft").tagName).toBe("PRE");
  expect(calls.filter(call => call.method === MESSAGE_CONFIRM)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Send without a message grant" }));
  expect(ordinary).toHaveBeenCalledWith("Second distinct draft");
});

it("retains pending text at its original destination when a delayed review is aborted", async () => {
  const runtime = pluginHostRuntime()!;
  let release: (() => void) | undefined;
  setPluginHostRuntime({ ...runtime, call: async (target, method, params) => {
    if (method === MESSAGE_QUOTE) return new Promise(resolve => { release = () => { void runtime.call(target, method, params).then(resolve); }; });
    return runtime.call(target, method, params);
  } });
  const view = render(<View />);
  fireEvent.click(screen.getByText("Message coins")); fireEvent.click(screen.getByLabelText("Review message coins on Send"));
  fireEvent.click(screen.getByText("Send draft"));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  view.rerender(<View target={{ ...identity, sessionId: "other-chat" }} />);
  expect(screen.queryByText(text)).toBeNull();
  await act(async () => { release!(); await Promise.resolve(); });
  view.rerender(<View />);
  expect(screen.getByText(text).tagName).toBe("PRE");
  expect(screen.getByRole("button", { name: "Send without a message grant" })).toBeTruthy();
  expect(calls.some(call => call.method === MESSAGE_CONFIRM)).toBe(false);
  expect(ordinary).not.toHaveBeenCalled();
});

it.each([false, true])("retains cancelled or uncertain text across pane unmounts (uncertain=%s)", async lost => {
  uncertain = lost;
  vi.mocked(confirmPluginAction).mockResolvedValue(false);
  const view = render(<View />);
  fireEvent.click(screen.getByText("Message coins")); fireEvent.click(screen.getByLabelText("Review message coins on Send"));
  if (!lost) fireEvent.change(screen.getByLabelText("Proposed coins per message"), { target: { value: "50" } });
  fireEvent.click(screen.getByText("Send draft"));
  await screen.findByText(lost ? /submission result is uncertain/ : /Review cancelled/);
  view.unmount();
  render(<View target={{ ...identity, sessionId: "other-chat" }} />).unmount();
  render(<View />);
  expect(screen.getByText(text).tagName).toBe("PRE");
  expect(screen.queryByRole("button", { name: "Send without a message grant" }) !== null).toBe(!lost);
  expect(calls.filter(call => call.method === MESSAGE_CONFIRM)).toHaveLength(lost ? 1 : 0);
  expect(ordinary).not.toHaveBeenCalled();
});

it("retains the exact draft if the native host becomes unavailable before Send", async () => {
  render(<View />);
  fireEvent.click(screen.getByText("Message coins")); fireEvent.click(screen.getByLabelText("Review message coins on Send"));
  resetPluginHostRuntime();
  fireEvent.click(screen.getByText("Send draft"));
  expect(screen.getByText(text).tagName).toBe("PRE");
  expect(screen.getByRole("alert").textContent).toContain("nothing was submitted");
  expect(ordinary).not.toHaveBeenCalled();
});

it("does not let an older status reply overwrite the newer post-confirm receipt state", async () => {
  const runtime = pluginHostRuntime()!;
  let release: (() => void) | undefined;
  let reads = 0;
  setPluginHostRuntime({ ...runtime, call: async (target, method, params) => {
    if (method === MESSAGE_STATUS && ++reads === 1) return new Promise(resolve => { release = () => resolve({ ok: true, value: { mode: "message", paused: false, pendingDeliveries: 0 } }); });
    return runtime.call(target, method, params);
  } });
  render(<View />);
  await waitFor(() => expect(release).toBeTypeOf("function"));
  fireEvent.click(screen.getByText("Message coins")); fireEvent.click(screen.getByLabelText("Review message coins on Send"));
  fireEvent.click(screen.getByText("Send draft"));
  await screen.findByText(/Funding paused; 1 unresolved deliveries/);
  await act(async () => { release!(); await Promise.resolve(); });
  expect(screen.getByText(/Funding paused; 1 unresolved deliveries/)).toBeTruthy();
  expect(calls.filter(call => call.method === MESSAGE_CONFIRM)).toHaveLength(1);
});
