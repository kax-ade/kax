import { cleanup, computed, effect, localeSettings, signal } from "nsh";
import { parseQuery, planSearch, type UnresolvedToken } from "../../packages/client/src/search/query";
import { SearchClient, type MachineCoverage } from "../../packages/client/src/search/searchClient";
import { sortHits, summarizeCoverage, type SortMode } from "../../packages/client/src/search/results";
import { search as en } from "../../packages/client/src/i18n/catalogs/en/search";
import { search as ja } from "../../packages/client/src/i18n/catalogs/ja/search";
import { search as zh } from "../../packages/client/src/i18n/catalogs/zh-CN/search";
import { resolveLocale, type LocaleSetting } from "../../packages/client/src/i18n/locale";
import type { KaxStore } from "./store";
import type { SessionSummary } from "./types";

type Hit=Awaited<ReturnType<SearchClient["searchOne"]>>["hits"][number];
type Host={id:string;name:string;origin:"local"|"relay";ids:string[]};
// Quick filters and the local preview precede the shared history results.
const catalogs={
  en:{...en,quick:{local:"Local",approval:"Needs Approval",archived:"Archived",
    hint:"Filter by text or tokens like vendor:claude, machine:local, status:approval.",
    invalid:"Unknown or incomplete filter: ",matches:"{{count}} matching sessions",none:"No matching conversations"}},
  ja:{...ja,quick:{local:"ローカル",approval:"承認待ち",archived:"アーカイブ済み",
    hint:"テキストや vendor:claude、machine:local、status:approval などで絞り込めます。",
    invalid:"不明または未入力のフィルター: ",matches:"一致するセッション {{count}} 件",none:"一致する会話はありません"}},
  "zh-CN":{...zh,quick:{local:"本机",approval:"待审批",archived:"已归档",
    hint:"输入文字或使用 vendor:claude、machine:local、status:approval 等条件筛选。",
    invalid:"未知或不完整的筛选条件：",matches:"匹配到 {{count}} 个会话",none:"没有匹配的对话"}},
};
export function searchCatalog(locale:LocaleSetting){
  return catalogs[resolveLocale(locale,localeSettings().languages)];
}
const reasons={"unknown-machine":"unknownMachine","unknown-session":"unknownSession","bad-date":"badDate",
  "bad-author":"badAuthor","bad-has":"badHas","bad-kind":"badKind"} as const;

export function historySearch(store:KaxStore,query:()=>string,sort:()=>SortMode,eligible:()=>SessionSummary[]) {
  const copy=()=>searchCatalog(store.settings().locale);
  const running=signal(false);
  type CoverageRow=MachineCoverage & {origin:Host["origin"]};
  const coverageRows=signal<CoverageRow[]>([]);
  const coverage=computed(()=>{
    if (!coverageRows().length) return;
    const summary=summarizeCoverage(coverageRows());
    const label=(row:CoverageRow)=>store.machineDisplayName(row.machineId,row.origin);
    return {...summary,failed:coverageRows().filter(r=>r.state==="failed").map(label),
      truncated:coverageRows().filter(r=>r.truncated).map(label)};
  });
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
  const describe=({token,reason}:UnresolvedToken)=>copy().tokens[reasons[reason]].replace("{{value}}",()=>token.value);
  function prepare(text:string) {
    const parsed=parseQuery(text);
    // The local shortcut addresses a transport, not a machine name.
    const local=parsed.tokens.filter(p=>p.key==="machine" && p.value.toLowerCase()==="local");
    const plan=planSearch({...parsed,tokens:parsed.tokens.filter(p=>!local.includes(p))},{
      ...roster(),nowMs:Date.now(),
    });
    return {parsed,local,plan};
  }
  const problems=computed(()=>{
    // Plan against the original text so offsets still match after native-only filters.
    const {local,plan}=prepare(query());
    const byStart=new Map(plan.unresolved.map(issue=>[issue.token.start,describe(issue)]));
    if (!hosts().some(h=>h.origin==="local")) for (const token of local) byStart.set(token.start,copy().panel.noMachines);
    return byStart;
  });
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
    coverageRows.set([]);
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
    if (invalid) return notify(copy().quick.invalid+invalid);
    const t=copy().panel;
    const current=generation;
    const all=hosts();
    const {parsed,local,plan}=prepare(text);
    if (local.length && !all.some(h=>h.origin==="local")) return notify(t.noMachines);
    const unresolved=plan.unresolved[0];
    if (unresolved) {
      const reason=describe(unresolved);
      return notify(t.unresolved.replace("{{problem}}",()=>reason));
    }
    const problem=parsed.tokens.find(token=>!token.value);
    if (problem) return notify(copy().quick.invalid+problem.text);
    if (plan.empty && !hasFacet && !local.length) return notify(t.needQuery);
    // An explicit conversation can itself identify an offline machine. Include
    // it in coverage, but never send a broader query for an empty intersection.
    const requested=plan.command.sessionIds;
    const targets=all.filter(h=>local.length && h.origin==="local" ||
      (plan.machineIds?plan.machineIds.includes(h.id):!local.length &&
        (requested || !store.searchOffline(h.origin,h.id))))
      .map(h=>({...h,ids:requested?h.ids.filter(id=>requested.includes(id)):h.ids}))
      .filter(h=>h.ids.length);
    if (!targets.length) {
      if (requested) return notify(copy().empty.noResults.replace("{{query}}",searched));
      return notify(t.noMachines);
    }
    store.rememberSearch(query());
    for (const {origin,id,name,ids} of targets) {
      // Scope each reply to its own transport as well as its machine. The
      // same host can be reachable both locally and through a relay.
      const row:CoverageRow={origin,machineId:id,state:"pending",hits:0,scannedSessions:0,scannedBytes:0,truncated:false};
      const complete=(answer:Partial<MachineCoverage>)=>coverageRows.update(rows=>rows.map(item=>item===row?{...item,...answer}:item));
      coverageRows.update(rows=>[...rows,row]);
      if (store.searchOffline(origin,id)) {complete({state:"failed"});continue;}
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
          if (result.error!==undefined) {
            complete({state:"failed"});
            if (result.error) notify(name+": "+result.error);
            return;
          }
          const accepted=result.hits.filter(hit=>hit.machineId===id && allowed.has(hit.sessionId));
          complete({state:"ok",hits:accepted.length,
            scannedSessions:result.scannedSessions??0,scannedBytes:result.scannedBytes??0,truncated:result.truncated});
          answered.set(true);
          hits.update(old=>[...old,...accepted]);
        }).catch(err=>{if (current===generation) {complete({state:"failed"});notify(name+": "+String(err));}})
        .finally(()=>{
          if (current!==generation) return;
          client.dispose();
          clients.delete(client);
          running.set(clients.size>0);
        });
    }
  }
  return {run,roster,problems,coverage,submitted,running,answered,stopped,searched,notices,sorted,stop:()=>{
    cancel();
    coverageRows.update(rows=>rows.map(row=>row.state==="pending"?{...row,state:"failed"}:row));
    answered.set(false);
    stopped.set(true);
  }};
}
