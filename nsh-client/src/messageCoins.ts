import { computed, effect, signal, Storage, untracked } from "nsh";
import type { SessionSummary } from "./types";

type Status={mode:string;paused:boolean;pendingDeliveries:number;automaticEnabled?:boolean;
  allowance?:{remaining:number};receipt?:{id:string;text:string;accountId:string;server:string};
  proposal?:{receiptId:string;words:string;limit:number}};
type Quote={token:string;machineId:string;sessionId:string;project:string;kind:"send"|"spoken";
  limit:number;coins:number;held:number;spent:number;remaining:number;accountId:string;server:string;text:string;words:string|null};
type Action="status"|"quote"|"confirm"|"revoke";
type Params=Record<string,unknown>;
type Retained={text:string;uncertain:boolean};
type Request={key:string;action:Action;params:Params;id:string;timer:ReturnType<typeof setTimeout>};
const preference="kax.messageCoins.default";
const valid=(value:string)=>/^\d+$/.test(value) && Number(value)<=200;
const amount=(n:number)=>Number.isSafeInteger(n) && n>=0;
function validText(value:string) {
  if(typeof value!=="string" || !value.trim()) return false;
  let bytes=0;
  for(const ch of value) {
    const n=ch.codePointAt(0)!;
    bytes+=n<128?1:n<2048?2:n<65536?3:4;
    if(bytes>32768)return false;
  }
  return true;
}

export function messageCoinState(host:{
  chat:()=>SessionSummary|null;blocked:()=>boolean;
  call:(chat:SessionSummary,action:Action,params:Params)=>string;
  ordinary:(chat:SessionSummary,text:string)=>boolean;
}) {
  const key=computed(()=>{
    const c=host.chat();
    return c?JSON.stringify([c.machineId,c.sessionId,c.cwd]):"";
  });
  const expanded=signal(false),selected=signal(false),limit=signal("0");
  const status=signal<Status|null>(null),quote=signal<Quote|null>(null);
  const busy=signal(false),problem=signal(""),words=signal(""),spoken=signal("50");
  const copies=signal(new Map<string,Retained[]>());
  const retained=()=>copies().get(key())??[];
  let changed=false, pending:Request|undefined, draft:string|undefined, owner="",proposal="";
  let reviewTimer:ReturnType<typeof setTimeout>|undefined;
  let expires=0;
  function change(value:string) {
    changed=true;
    limit.set(value);
    if(valid(value)) void Storage.setItem(preference,value).catch(()=>{});
  }
  function forget(row:Retained,send=false) {
    const chat=host.chat();
    if (!chat || busy() || !retained().includes(row) ||
        (send && (row.uncertain || host.blocked() || !host.ordinary(chat,row.text)))) return;
    copies.update(old=>new Map(old).set(key(),retained().filter(r=>r!==row)));
  }
  function clear() {
    clearTimeout(reviewTimer);
    if (pending) clearTimeout(pending.timer);
    pending=undefined;
    busy.set(false);
    quote.set(null);
    draft=undefined;
  }
  function fail(reason:string) {
    const uncertain=pending?.action==="confirm";
    if (draft) {
      const text=draft;
      copies.update(old=>new Map(old).set(owner,[...(old.get(owner)??[]),{text,uncertain}]));
    }
    clear();
    problem.set(uncertain?"Submission uncertain. Check the chat and receipt before sending again. Kax will not resend it.":reason);
    expanded.set(true);
  }
  function request(action:Action,params:Params) {
    const chat=host.chat();
    if (pending && pending.action!=="status") return;
    if (pending) clearTimeout(pending.timer);
    pending=undefined;
    if (!chat || !owner || owner!==key() || (action!=="status" && host.blocked())) return fail("The chat or permission changed.");
    if (action!=="status") {busy.set(true);problem.set("");}
    try {
      const id=host.call(chat,action,params);
      const timer=setTimeout(()=>fail("The message review timed out."),125000);
      pending={action,params,key:owner,id,timer};
    } catch {fail("Message funding is unavailable.");}
  }
  function refresh() {
    if(key() && !busy() && !pending) request("status",{});
  }
  function review(params:Params) {
    if (busy() || !key() || host.blocked()) return;
    expires=Date.now()+300000;
    request("quote",params);
  }
  function intercept(text:string,options:Params) {
    if (!key() || !selected()) return false;
    if (busy() || owner!==key() || host.blocked()) throw Error("Wait for the message review to finish.");
    if (!valid(limit())) throw Error("Choose a default from 0 to 200 coins.");
    draft=text;
    review({...options,text,limit:Number(limit())});
    return true;
  }
  function approve(q:Quote) {
    if (q!==quote()) return;
    if (expires<=Date.now()) return fail("Review expired.");
    clearTimeout(reviewTimer);
    quote.set(null);
    request("confirm",{token:q.token,...(q.kind==="spoken"?{environment:q.server}:{})});
  }
  function receive(origin:string,msg:Params) {
    const job=pending,chat=host.chat();
    if (!chat || !job || job.key!==key() || origin!=="local" || msg.requestId!==job.id ||
        (msg.type!=="plugin.result" && msg.type!=="plugin.error")) return;
    const ref=msg.context as {machineId?:string;sessionId?:string;workspacePath?:string}|undefined;
    if (msg.pluginId!=="kax.gear-zero-assets" || msg.contributionId!=="kax.gear-zero-assets.editor" ||
        msg.instanceId!=="composer-"+chat.sessionId || ref?.machineId!==chat.machineId ||
        ref.sessionId!==chat.sessionId || ref.workspacePath!==chat.cwd) return;
    clearTimeout(job.timer);
    const answer=msg.result as {ok?:boolean;value?:unknown;error?:{message?:string}}|undefined;
    if (msg.type!=="plugin.result" || answer?.ok!==true) {
      if(job.action==="status" && !expanded()) {pending=undefined;return;}
      return fail(answer?.error?.message ?? "Message review failed.");
    }
    pending=undefined;
    if (job.action==="status") {
      const s=answer.value as Status;
      if (!s || !["standing","message"].includes(s.mode) || !amount(s.pendingDeliveries) || typeof s.paused!=="boolean" ||
          (s.proposal && (!s.receipt || s.proposal.receiptId!==s.receipt.id || !amount(s.proposal.limit) ||
            s.proposal.limit>200 || typeof s.proposal.words!=="string" || !s.proposal.words.trim() || s.proposal.words.length>200)) ||
          (s.receipt && [s.receipt.id,s.receipt.server,s.receipt.accountId,s.receipt.text].some(v=>typeof v!=="string" || !v))) {
        status.set(null);
        if(expanded()) fail("Message receipts unavailable.");
        return;
      }
      const newReceipt=s.receipt?.id!==status()?.receipt?.id;
      status.set(s);
      const next=JSON.stringify(s.proposal??null);
      if(newReceipt || (s.proposal && next!==proposal)) {
        words.set(s.proposal?.words??"");
        spoken.set(String(s.proposal?.limit??50));
      }
      proposal=next;
    } else if(job.action==="quote") {
      const q=answer.value as Quote;
      const p=job.params,grant=typeof p.words==="string";
      if (!q || typeof q.token!=="string" || !/^[a-f0-9]{32}$/.test(q.token) ||
          q.machineId!==chat.machineId || q.sessionId!==chat.sessionId || q.project!==chat.cwd ||
          q.kind!==(grant?"spoken":"send") || !validText(q.text) ||
          (grant?q.accountId!==status()?.receipt?.accountId || q.words!==p.words || !q.text.includes(q.words!) || q.server!==p.environment || q.text!==status()?.receipt?.text:
            q.words!==null || q.text!==draft) ||
          q.limit!==p.limit || ![q.limit,q.spent,q.held,q.remaining,q.coins].every(amount) || q.limit>200 ||
          q.remaining!==Math.max(0,q.limit-q.spent-q.held) ||
          [q.server,q.accountId].some(v=>typeof v!=="string" || !v.trim() || v.length>256) || host.blocked())
        return fail("The native message review did not match this input and destination.");
      if (expires<=Date.now()) return fail("Review expired.");
      if (!q.limit && !grant) request("confirm",{token:q.token});
      else {
        quote.set(q);
        reviewTimer=setTimeout(()=>fail("Review expired."),expires-Date.now());
      }
    } else {
      clear();
      refresh();
    }
  }
  effect(()=>{
    const next=key();
    if (owner===next) return;
    if (busy()) fail("Chat changed.");
    clear();
    owner=next;proposal="";
    selected.set(false);status.set(null);problem.set("");words.set("");spoken.set("50");
    expanded.set(!!next && !!untracked(retained).length);
    if (!next) return;
    if(!changed) void Storage.getItem(preference).then(v=>{if(!changed && v && valid(v))limit.set(v);}).catch(()=>{});
    untracked(refresh);
  });
  effect(()=>{
    if (!key() || (!selected() && status()?.mode!=="message")) return;
    const timer=setInterval(refresh,2000);
    return ()=>clearInterval(timer);
  });
  function grant() {
    const s=status();
    if(!busy() && s?.receipt && !s.pendingDeliveries && words().trim() && valid(spoken()))
      review({words:words(),limit:Number(spoken()),environment:s.receipt.server});
  }
  function revoke() {
    const r=status()?.receipt;
    if (!busy() && r) request("revoke",{receiptId:r.id,environment:r.server});
  }
  return {key,expanded,selected,limit,change,status,busy,problem,words,spoken,retained,forget,
    intercept,refresh,grant,revoke,receive,quote,approve,valid,
    cancel:(q:Quote)=>{if(quote()===q)fail("Review cancelled. Nothing was sent or granted.");}};
}
