import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { pluginHostRuntime } from "../plugins/hostRuntime.js";
import type { PluginIdentity } from "../plugins/pluginClient.js";
import { MESSAGE_REVOKE, MESSAGE_STATUS, messageResult, reviewMessageCoins } from "../plugins/gearZeroMessageCoins.js";
type Status = { automaticEnabled?: boolean; mode: string; paused: boolean; pendingDeliveries: number; receipt?: { id: string; text: string; status: string; server: string; accountId: string }; proposal?: { receiptId: string; words: string; limit: number }; allowance?: { limit: number; spent: number; held: number; remaining: number } };
const DEFAULT_KEY = "cadre.messageCoins.default";
const readDefault = (): string => { try { const n = Number(localStorage.getItem(DEFAULT_KEY)); return Number.isInteger(n) && n >= 0 && n <= 200 ? String(n) : "0"; } catch { return "0"; } };
// Draft custody outlives an individual pane and stays bound to its original destination.
type Draft = { id: number; text: string; uncertain: boolean; pending: boolean };
const draftsByDestination = new Map<string, Draft[]>();
const emptyDrafts: Draft[] = [];
const draftListeners = new Set<() => void>();
let nextDraft = 0;
const subscribeDrafts = (notify: () => void): (() => void) => { draftListeners.add(notify); return () => { draftListeners.delete(notify); }; };
function updateDrafts(key: string, action: (drafts: Draft[]) => Draft[]) {
  const next = action(draftsByDestination.get(key) ?? emptyDrafts);
  if (next.length) draftsByDestination.set(key, next); else draftsByDestination.delete(key);
  for (const notify of draftListeners) notify();
}
export function useGearZeroMessageCoins(options: { identity: PluginIdentity | undefined; available: boolean; disabled: boolean; ordinary(text: string): void; messageOptions?(): Record<string, unknown> }) {
  const { identity, available, disabled, ordinary, messageOptions } = options;
  const [selected, setSelected] = useState(false), [limit, setLimit] = useState(readDefault);
  const [status, setStatus] = useState<Status>(), [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const [words, setWords] = useState(""), [spokenLimit, setSpokenLimit] = useState("50");
  const active = useRef(false), abort = useRef(new AbortController()), proposal = useRef("");
  const key = JSON.stringify(identity) ?? "unavailable";
  const retained = useSyncExternalStore(subscribeDrafts, () => draftsByDestination.get(key) ?? emptyDrafts);
  const retain = useCallback((text: string, pending = false): number => {
    const id = ++nextDraft;
    updateDrafts(key, drafts => [...drafts, { id, text, uncertain: false, pending }]);
    return id;
  }, [key]);
  const target = identity;
  const statusRequest = useRef(0);
  useEffect(() => { const controller = new AbortController(); abort.current = controller; active.current = false; setBusy(false); setStatus(undefined); return () => { controller.abort(); }; }, [key]);
  const refresh = useCallback(async () => {
    const runtime = pluginHostRuntime(); if (!runtime || !target || !available || abort.current.signal.aborted) return;
    const signal = abort.current.signal;
    const request = ++statusRequest.current;
    let raw: unknown;
    try { raw = await runtime.call(target, MESSAGE_STATUS, {}); }
    catch (error) { if (signal.aborted || request !== statusRequest.current) return; throw error; }
    if (signal.aborted || request !== statusRequest.current) return;
    const next = messageResult<Status>(raw);
    setStatus(next);
    if (next.proposal && JSON.stringify(next.proposal) !== proposal.current) { proposal.current = JSON.stringify(next.proposal); setWords(next.proposal.words); setSpokenLimit(String(next.proposal.limit)); }
  }, [target, available]);
  useEffect(() => {
    if (!available || !target) return;
    let disposed = false;
    const update = (): void => { void refresh().catch(() => { /* Opening the control reports a native availability error. */ }); };
    update();
    const timer = selected || status?.mode === "message" ? setInterval(() => { if (!disposed) update(); }, 2000) : undefined;
    return () => { disposed = true; clearInterval(timer); };
  }, [available, target, refresh, selected, status?.mode]);
  const review = useCallback(async (params: Record<string, unknown>, text?: string) => {
    const runtime = pluginHostRuntime(); if (!runtime || !target || active.current || disabled) return;
    active.current = true; setBusy(true); setProblem(""); let dispatched = false; const signal = abort.current.signal;
    const draftId = text ? retain(text, true) : undefined;
    const finishDraft = (uncertain: boolean) => { if (draftId !== undefined) updateDrafts(key, drafts => drafts.map(draft => draft.id === draftId ? { ...draft, pending: false, uncertain } : draft)); };
    const onAbort = () => finishDraft(dispatched);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await reviewMessageCoins(runtime, target, params, signal, () => { dispatched = true; });
      if (signal.aborted) return;
      if (result === undefined) { finishDraft(false); setProblem("Review cancelled. Nothing was sent or granted."); }
      else {
        if (draftId !== undefined) updateDrafts(key, drafts => drafts.filter(draft => draft.id !== draftId));
        await refresh().catch(() => { if (!signal.aborted) setProblem("Native submission was confirmed. Receipt refresh is unavailable; inspect the chat before sending again."); });
      }
    } catch (error) {
      if (signal.aborted) return;
      finishDraft(dispatched);
      setProblem(dispatched ? "The submission result is uncertain. Check the chat and receipt before sending again. Cadre will not resend it." : error instanceof Error ? error.message : "Message review failed.");
    } finally { signal.removeEventListener("abort", onAbort); if (!signal.aborted) { active.current = false; setBusy(false); } }
  }, [target, disabled, refresh, key, retain]);
  const send = useCallback((text: string): boolean => {
    if (!available || !selected || !target) return false;
    if (active.current || disabled) { retain(text); return true; }
    if (!pluginHostRuntime()) { retain(text); setProblem("Native review is unavailable. The exact draft was retained; nothing was submitted."); return true; }
    if (!/^\d+$/.test(limit) || Number(limit) > 200) { retain(text); setProblem("Choose a default from 0 to 200 coins."); return true; }
    void review({ ...messageOptions?.(), text, limit: Number(limit) }, text); return true;
  }, [available, selected, disabled, limit, review, messageOptions, target, retain]);
  const revoke = useCallback(async () => {
    const runtime = pluginHostRuntime();
    if (!runtime || !target || !status?.receipt || active.current || disabled) return;
    const signal = abort.current.signal;
    active.current = true; setBusy(true); setProblem("");
    try {
      messageResult(await runtime.call(target, MESSAGE_REVOKE, { receiptId: status.receipt.id, environment: status.receipt.server }));
      if (!signal.aborted) await refresh();
    } catch (error) {
      if (!signal.aborted) setProblem(error instanceof Error ? error.message : "Revoke failed.");
    } finally {
      if (!signal.aborted) { active.current = false; setBusy(false); }
    }
  }, [target, status?.receipt, disabled, refresh]);
  const control = !available || !target ? null : <details className="max-w-full text-xs" onToggle={event => { if (event.currentTarget.open) void refresh().catch(error => setProblem(error instanceof Error ? error.message : "Message receipts unavailable.")); }}>
    <summary className="cursor-pointer">Message coins{status?.mode === "message" ? ` · ${status.paused ? "paused" : `${status.allowance?.remaining ?? 0} remaining`}` : ""}</summary>
    <div className="flex max-w-md flex-col gap-2 rounded border p-2">
      <label><input type="checkbox" checked={selected} disabled={disabled || busy} onChange={event => setSelected(event.target.checked)} /> Review message coins on Send</label>
      <label>Proposed coins per message (0–200)<input aria-label="Proposed coins per message" className="ml-2 w-16 rounded border bg-background px-1" type="number" min={0} max={200} value={limit} disabled={disabled || busy} onChange={event => { setLimit(event.target.value); if (/^\d+$/.test(event.target.value) && Number(event.target.value) <= 200) { try { localStorage.setItem(DEFAULT_KEY, event.target.value); } catch { /* This saved proposal is optional. */ } } }} /></label>
      {status?.automaticEnabled ? <p>Automatic spending is enabled in Settings → Account. This finite message purse does not impose a total cap while that setting is enabled.</p> : null}
      <p>This saves a proposal. Each nonzero Send needs a spending review. Zero coins records the exact accepted words for a later spoken grant. Attachments, mentions and terminal input use ordinary Send.</p>
      <p role="status">{busy ? "Waiting for native review or submission…" : status?.mode === "message" ? `${status.paused ? "Funding paused" : "Accepted message"}; ${status.pendingDeliveries} unresolved deliveries. Ordinary Send grants no message coins. Review a standing chat allowance in Asset Library to leave message mode.` : "Standing chat mode. Message mode starts with the next reviewed Send."}</p>
      {status?.receipt ? <><blockquote className="max-h-28 overflow-auto whitespace-pre-wrap break-words">{status.receipt.text}</blockquote><p>Account: {status.receipt.accountId} · {status.receipt.server}</p>
        {status.proposal ? <p>Spoken proposal: “{status.proposal.words}” · {status.proposal.limit} coins. Owner review required.</p> : null}
        <label>Exact words from this accepted message<input aria-label="Exact spoken allowance words" className="w-full rounded border bg-background px-1" maxLength={200} value={words} disabled={disabled || busy} onChange={event => setWords(event.target.value)} /></label>
        <label>Total spoken allowance<input aria-label="Total spoken allowance" className="ml-2 w-16 rounded border bg-background px-1" type="number" min={0} max={200} value={spokenLimit} disabled={disabled || busy} onChange={event => setSpokenLimit(event.target.value)} /></label>
        <button type="button" disabled={disabled || busy || !words || !/^\d+$/.test(spokenLimit) || Number(spokenLimit) > 200 || status.pendingDeliveries > 0} onClick={() => void review({ words, limit: Number(spokenLimit), environment: status.receipt!.server })}>Review spoken grant</button>
        <button type="button" disabled={disabled || busy} onClick={() => void revoke()}>Revoke message allowance</button>
      </> : null}
      {problem ? <p role="alert">{problem}</p> : null}
      {retained.map(draft => <div key={draft.id}><p>{draft.pending ? "Review pending for this draft." : draft.uncertain ? "Submission uncertain. Inspect this text before sending again." : "Unsent message draft."}</p><pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words">{draft.text}</pre>{!draft.uncertain && !draft.pending ? <button type="button" disabled={disabled || busy} onClick={() => { ordinary(draft.text); updateDrafts(key, drafts => drafts.filter(entry => entry.id !== draft.id)); }}>Send without a message grant</button> : null}<button type="button" disabled={draft.pending || busy} onClick={() => updateDrafts(key, drafts => drafts.filter(entry => entry.id !== draft.id))}>Discard retained copy</button></div>)}
    </div>
  </details>;
  return { send, control, busy };
}
