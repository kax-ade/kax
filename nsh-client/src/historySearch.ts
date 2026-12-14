import { cleanup, computed, effect, signal } from "nsh";
import { parseQuery, planSearch } from "../../packages/client/src/search/query";
import { SearchClient } from "../../packages/client/src/search/searchClient";
import { sortHits, type SortMode } from "../../packages/client/src/search/results";
import { search } from "../../packages/client/src/i18n/catalogs/en/search";
import type { KaxStore } from "./store";
import type { SessionSummary } from "./types";

type Hit=Awaited<ReturnType<SearchClient["searchOne"]>>["hits"][number];
type Host={id:string;name:string;origin:"local"|"relay";ids:string[]};
const t=search.panel;

export function historySearch(store:KaxStore,query:()=>string,sort:()=>SortMode,eligible:()=>SessionSummary[]) {
  const running=signal(false);
  const submitted=signal(false);
  const answered=signal(false);
  const stopped=signal(false);
  const searched=signal("");
  const notices=signal<string[]>([]);
  const hits=signal<Hit[]>([]);
  const sorted=computed(()=>sortHits(hits(),sort()));
  const hosts=computed(()=>{
    const machines=new Map<string,Host>();
    for (const s of eligible()) {
      if (!s.origin) continue;
      const key=JSON.stringify([s.origin,s.machineId]);
      let host=machines.get(key);
      if (!host) {
        host={id:s.machineId,name:store.machineDisplayName(s.machineId,s.origin),origin:s.origin,ids:[]};
        machines.set(key,host);
      }
      host.ids.push(s.sessionId);
    }
    return [...machines.values()];
  });
  const roster=computed(()=>({
    machines:hosts(),
    sessions:eligible().map(s=>({id:s.sessionId,name:s.title,machineId:s.machineId})),
  }));
  // Never reuse excerpts after the account or the set of visible chats has changed.
  const scope=computed(()=>JSON.stringify([query(),store.relayAccountId(),store.relayUrl(),store.shared.selected(),
    store.settings().showAutomatedSessions,hosts().map(h=>[h.origin,h.id,h.ids,store.searchOffline(h.origin,h.id)])]));
  const clients=new Set<SearchClient>();
  let generation=0;
  function cancel() {
    generation++;
    for (const client of clients) client.dispose();
    clients.clear();
    running.set(false);
  }
  function reset() {
    cancel();
    submitted.set(false);
    answered.set(false);
    stopped.set(false);
    hits.set([]);
    notices.set([]);
  }
  effect(()=>{scope();reset();});
  cleanup(cancel);
  const notify=(text:string)=>notices.update(old=>[...old,text]);
  function run(text:string,hasFacet:boolean,invalid?:string) {
    reset();
    submitted.set(true);
    searched.set(query());
    if (invalid) return notify("Unknown or incomplete filter: "+invalid);
    const current=generation;
    const all=hosts();
    const parsed=parseQuery(text);
    // Resolve the local-only shortcut by transport, even if the local daemon
    // also appears through a relay under the same machine ID.
    const local=parsed.tokens.filter(p=>p.key==="machine" && p.value.toLowerCase()==="local");
    if (local.length && !all.some(h=>h.origin==="local")) return notify(t.noMachines);
    const plan=planSearch({...parsed,tokens:parsed.tokens.filter(p=>!local.includes(p))},{
      ...roster(),nowMs:Date.now(),
    });
    const problem=plan.unresolved[0]?.token??parsed.tokens.find(token=>!token.value);
    if (problem) return notify("Unknown or incomplete filter: "+problem.text);
    if (plan.empty && !hasFacet && !local.length) return notify(t.needQuery);
    const targets=all.filter(h=>local.length && h.origin==="local" ||
      (plan.machineIds?plan.machineIds.includes(h.id):!local.length));
    if (!targets.length) return notify(t.noMachines);
    store.rememberSearch(query());
    for (const host of targets) {
      const {origin,id,name}=host;
      const ids=host.ids.filter(s=>!plan.command.sessionIds || plan.command.sessionIds.includes(s));
      if (!ids.length) continue;
      if (store.searchOffline(origin,id)) {notify(name+" is offline.");continue;}
      const client=new SearchClient({
        send:command=>store.searchHistory(origin,JSON.stringify({...command,machineId:id})),
        onEvent:receive=>store.onSearchResult((source,msg)=>{
          if (source===origin && (source==="local" || msg.sourceMachineId===id))
            receive(msg as Parameters<typeof receive>[0]);
        }),
      });
      clients.add(client);
      running.set(true);
      const allowed=new Set(ids);
      void client.searchOne(id,{...plan.command,sessionIds:ids,excludeAutomated:!store.settings().showAutomatedSessions})
        .then(result=>{
          if (current!==generation) return;
          if (result.error) {notify(name+": "+result.error);return;}
          answered.set(true);
          if (result.truncated) notify(name+": only part of the history was searched.");
          hits.update(old=>[...old,...result.hits.filter(hit=>hit.machineId===id && allowed.has(hit.sessionId))]);
        }).catch(err=>{if (current===generation) notify(name+": "+String(err));})
        .finally(()=>{
          if (current!==generation) return;
          client.dispose();
          clients.delete(client);
          running.set(clients.size>0);
        });
    }
  }
  return {run,roster,submitted,running,answered,stopped,searched,notices,sorted,stop:()=>{
    cancel();
    answered.set(false);
    stopped.set(true);
  }};
}
