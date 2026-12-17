import { computed, effect, signal } from "nsh";
import { QueueState, SessionCommands, type QueueEntry, type SlashCommand } from "../../packages/protocol/src/events";
import { CONTINUE_WAIT_MS } from "../../packages/client/src/components/transcript/stallTiming";
import type { SessionSummary } from "./types";

type Operation = "clear" | "flush" | "remove" | "steer" | "defer";
type Snapshot = { entries: QueueEntry[]; commands:SlashCommand[]; steer: boolean; owner:string; scope:string; chat:SessionSummary };

export function messageQueue(options: {
  active: () => SessionSummary | null;
  roster: () => SessionSummary[];
  key: (s:SessionSummary) => string;
  writable: (s:SessionSummary) => boolean;
  mine: (s:SessionSummary) => string | null | undefined;
  account: (s:SessionSummary) => string;
  disconnected: (s:SessionSummary) => boolean;
  online: (origin:"local"|"relay", machine:string) => boolean;
  busy: () => boolean;
  flush: () => void;
  send: (s:SessionSummary, action:Operation, id:string|null) => void;
}) {
  const snapshots = signal(new Map<string,Snapshot>());
  const stranded = signal(new Map<string,QueueEntry[]>());
  const scope = (s:SessionSummary) => JSON.stringify([options.key(s),options.account(s)]);
  const recovery = computed(()=>{
    const s = options.active();
    if (!s?.origin) return null;
    const key = scope(s);
    const held = stranded().get(key);
    if (!held?.length) return null;
    const text = held.filter(e=>!e.pluginOrigin).map(e=>e.text).join("\n\n");
    const plugins = new Set(held.flatMap(e=>e.pluginOrigin ? [e.pluginOrigin.name ?? e.pluginOrigin.pluginId] : []));
    const reason = "Connection lost while queued."+(text ? " Check the conversation before sending again." : "")+
      (plugins.size ? " Output from "+[...plugins].join(", ")+" cannot be resent here." : "");
    return {sessionId:s.sessionId,machineId:s.machineId,origin:s.origin,text,reason,requestId:key,queueKey:key};
  });
  function clearRecovery(key:string) {
    stranded.update(prev=>{
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }
  const live = computed(() => options.roster().filter(s=>s.state==="alive"));
  const current = computed(() => {
    const s = options.active();
    return s ? snapshots().get(options.key(s)) : undefined;
  });
  const entries = computed(() => current()?.entries ?? []);
  const commands = computed(() => current()?.commands ?? []);
  const canSteer = (s:SessionSummary) => snapshots().get(options.key(s))?.steer === true;

  // Keep the watch with the connection, not the mounted conversation. A
  // continuation delivered directly must never be interrupted by a late flush.
  const pending=signal(new Map<string,{prompt:string;seq:number;before:Set<string>;timer:ReturnType<typeof setTimeout>}>());
  function cancel(key:string) {
    const item=pending().get(key);
    if (!item) return;
    clearTimeout(item.timer);
    pending.update(prev=>{const next=new Map(prev); next.delete(key); return next;});
  }
  function continueTurn(s:SessionSummary,prompt:string,seq:number,dispatch:()=>boolean) {
    const key=options.key(s);
    if (pending().has(key)) return false;
    const before=new Set(snapshots().get(key)?.entries.map(e=>e.id));
    pending.update(prev=>new Map(prev).set(key,{prompt,seq,before,timer:setTimeout(()=>cancel(key),CONTINUE_WAIT_MS)}));
    const sent=dispatch();
    if (!sent) cancel(key);
    return sent;
  }
  function delivered(key:string,text:unknown,seq=Infinity) {
    const watch=pending().get(key);
    if (watch && seq>watch.seq && watch.prompt===text) cancel(key);
  }
  // Queues and advertised commands belong to a live connection, never transcript replay.
  effect(() => {
    const prev = snapshots();
    const keys = new Set(live().map(options.key));
    for (const key of pending().keys()) if (!keys.has(key)) cancel(key);
    if (!prev.size) return;
    const next = new Map([...prev].filter(([key])=>keys.has(key)));
    if (next.size === prev.size) return;
    for (const [key,snapshot] of prev) {
      if (next.has(key) || !options.disconnected(snapshot.chat)) continue;
      const mine = snapshot.entries.filter(e=>e.userId === snapshot.owner);
      if (mine.length) stranded.update(old=>new Map(old).set(snapshot.scope,[...old.get(snapshot.scope) ?? [],...mine]));
    }
    snapshots.set(next);
  });

  // Attach events can race the first roster. Only retain the newest snapshot of
  // each type, scoped to its source, until the machine identifies the session.
  const early = new Map<string,{origin:"local"|"relay";machine:string;msg:Record<string,unknown>}>();
  const earlyVersion = signal(0);
  effect(()=>{
    earlyVersion();
    const rows = live();
    for (const [key,{origin,machine,msg}] of early) {
      if (!options.online(origin,machine)) early.delete(key);
      else if (rows.some(s=>s.origin===origin && s.sessionId===msg.sessionId &&
          (origin==="local" || s.machineId===machine))) {
        early.delete(key);
        receive(origin,msg);
      }
    }
  });
  function receive(origin:"local"|"relay",msg:Record<string,unknown>) {
    if (msg.type !== "queue.state" && msg.type !== "session.commands") return false;
    const s = live().find(row=>row.origin === origin && row.sessionId === msg.sessionId &&
      (origin === "local" || row.machineId === msg.sourceMachineId));
    if (!s) {
      const machine = origin==="local" ? "local" : String(msg.sourceMachineId ?? "");
      if (options.online(origin,machine)) {
        early.set(JSON.stringify([origin,machine,msg.sessionId,msg.type]),{origin,machine,msg});
        if (early.size>128) early.delete(early.keys().next().value!);
        earlyVersion.update(n=>n+1);
      }
      return msg.type === "queue.state";
    }
    const result = (msg.type === "queue.state" ? QueueState : SessionCommands).safeParse(msg);
    if (!result.success) return true;
    const event = result.data;
    const key = options.key(s);
    const account = scope(s);
    if (event.type === "queue.state") {
      const lost = stranded().get(account);
      if (lost) {
        const remaining = lost.filter(e=>!event.entries.some(row=>row.id===e.id && row.userId===e.userId && row.text===e.text));
        if (remaining.length) stranded.update(old=>new Map(old).set(account,remaining));
        else clearRecovery(account);
      }
    }
    snapshots.update(prev => {
      const was = prev.get(key);
      return new Map(prev).set(key,{
        chat:s,owner:options.mine(s) ?? "",scope:account,
        entries:event.type === "queue.state" ? event.entries : was?.entries ?? [],
        commands:event.type === "session.commands" ? event.commands : was?.commands ?? [],
        steer:event.type === "session.commands" ? event.canSteer === true : was?.steer ?? false,
      });
    });
    const watch=pending().get(key);
    if (watch && event.type==="queue.state" && event.entries.some(row=>
      !watch.before.has(row.id) && row.text===watch.prompt && row.userId===options.mine(s))) {
      cancel(key);
      if (s.mode!=="pty" && options.writable(s)) options.send(s,"flush",null);
    }
    return event.type === "queue.state";
  }

  function allowed(action:Operation, entry?:QueueEntry) {
    const s = options.active();
    if (!s || !options.writable(s)) return false;
    const user = options.mine(s);
    if (action === "clear" || action === "flush") return entries().some(e=>e.userId === user);
    if (!entry || entry.userId !== user || !entries().includes(entry)) return false;
    if (action === "defer") return !!entry.steering;
    if (action === "steer") return !entry.steering && options.busy() && canSteer(s);
    return true;
  }
  function act(action:Operation, entry?:QueueEntry) {
    const before = current();
    options.flush();
    const s = options.active();
    if (s && before === current() && allowed(action,entry)) options.send(s,action,entry?.id ?? null);
  }
  return { entries, commands, continueTurn, delivered, continuing:(key:string)=>pending().has(key), allowed, act, canSteer, receive, recovery, clearRecovery, busy:options.busy };
}
