import { computed, effect, signal } from "nsh";
import { vendorCanRequeryMcp } from "../../packages/protocol/src/binding";
import { summarize, sortForDisplay, type McpStatus } from "../../packages/client/src/components/transcript/mcp";
import type { SessionSummary, VendorName } from "./types";

export function mcpState(options:{
  active:()=>SessionSummary|null;
  key:(s:SessionSummary)=>string;
  status:()=>McpStatus|undefined;
  writable:(s:SessionSummary)=>boolean;
  flush:()=>void;
  send:(s:SessionSummary,restart:boolean)=>boolean;
}) {
  const status = computed(()=>options.active() ? options.status() : undefined);
  const rows = computed(()=>sortForDisplay(status()?.servers ?? []));
  const summary = computed(()=>summarize({servers:rows()}));
  const canRefresh = computed(()=>vendorCanRequeryMcp(options.active()?.vendor as VendorName|undefined));
  const binding = computed(()=>{
    const s = options.active();
    return s && s.state==="alive" && s.vendor && options.writable(s)
      ? JSON.stringify([options.key(s),s.vendor,s.mode,s.model,status()?.seq]) : null;
  });
  const action = signal<{key:string;name:string;confirm:boolean}|null>(null);
  const confirming = computed(()=>action()?.confirm ? action()!.name : null);
  const pending = computed(()=>action()?.confirm ? null : action()?.name ?? null);
  effect(()=>{
    const current = action();
    if (!current) return;
    if (current.key!==binding()) return action.set(null);
    if (current.confirm) return;
    const timer = setTimeout(()=>action.set(null),20_000);
    return ()=>clearTimeout(timer);
  });
  function request(name:string, confirmed?:string) {
    options.flush();
    const s = options.active();
    const key = binding();
    if (!s || !key || action() || !rows().some(row=>row.name===name)) return;
    if (confirmed && (key!==confirmed || canRefresh())) return;
    const confirm = !canRefresh() && !confirmed;
    action.set({key,name,confirm});
    if (!confirm && !options.send(s,!canRefresh())) action.set(null);
  }
  function cancel() {
    if (action()?.confirm) action.set(null);
  }
  function confirm() {
    const target = action();
    if (!target?.confirm) return;
    cancel();
    request(target.name,target.key);
  }
  return {status,rows,summary,canRefresh,confirming,pending,confirm,cancel,
    ask:(name:string)=>request(name), enabled:()=>!!binding() && !action()};
}
