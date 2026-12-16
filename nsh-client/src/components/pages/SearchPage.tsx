import { shortcut } from "../../keybindings";
import { cleanup, computed, effect, keymap, Scroll, signal, Text, View, type InputRef, type ViewRef } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { Input } from "../../ui/Input";
import type { KaxStore } from "../../store";
import type { SessionSummary } from "../../types";
import { Icon } from "../../ui/icons";
import { EYEBROW, formatRelativeTime, TOOLTIP_CLASS } from "../../ui/tokens";
import { basenameOf } from "../../workspace";
import { historySearch, searchCatalog } from "../../historySearch";
import { computeFacets, groupBySession } from "../../../../packages/client/src/search/results";
import { highlightParts, hitSnippet } from "../../../../packages/client/src/search/highlight";
import { parseQuery, slices, removeToken, tokenAtCaret, wordAtCaret, replaceRange } from "../../../../packages/client/src/search/query";
import { FILTER_KEYS, chipLabel, insertion, suggestionsFor } from "../../../../packages/client/src/search/completion";

export type SearchSortMode = "relevant" | "newest" | "oldest";

export interface ParsedSearchQuery {
  vendor?: string;
  machine?: string;
  status?: string;
  terms: string[];
}

export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const out: ParsedSearchQuery = { terms: [] };
  for (const {text:part,quoted} of slices(raw)) {
    const colon = quoted?-1:part.indexOf(":");
    if (colon > 0) {
      const key = part.slice(0, colon).toLowerCase();
      const val = part.slice(colon + 1).replace(/^"|"$/g, "").toLowerCase();
      if (key === "vendor" && val) {
        out.vendor = val;
        continue;
      }
      if (key === "machine" && val) {
        out.machine = val;
        continue;
      }
      if (key === "status" && val) {
        out.status = val;
        continue;
      }
    }
    out.terms.push(part.toLowerCase());
  }
  return out;
}

/**
 * Mirrors `packages/client/src/components/GlobalSearch/SearchPanel.tsx`:
 * Single query box carrying token grammar (`vendor:`, `machine:`, `status:`),
 * clickable facet chips that append/remove tokens, client-side sorting, recent searches,
 * and snippet hits jumping directly into sessions.
 */
export function SearchPage(props: { store: KaxStore; onReady: (focus:()=>void)=>void }) {
  const { store } = props;
  const query = signal<string>("");
  const sortMode = signal<SearchSortMode>("relevant");
  const filters=computed(()=>parseSearchQuery(query()));
  const eligible=computed(()=>store.listed().filter(s=>{
    const f=filters();
    return (!f.vendor || f.vendor===s.vendor.toLowerCase()) &&
      (f.status!=="archived" || store.isSessionArchived(s)) &&
      (f.status!=="approval" || !!store.transcripts()[s.sessionId]?.approvals.length);
  }));
  const history=historySearch(store,query,sortMode,eligible);
  const showHints=()=>!history.running() && !history.sorted().length &&
    (!query().trim() || history.submitted());
  const search=()=>searchCatalog(store.settings().locale);
  const hints=()=>search().tokens;
  const empty=()=>search().empty;
  function submit() {
    dismiss();
    const raw=query();
    const parts=slices(raw);
    const invalid=parts.find(p=>!p.quoted && /^(vendor|status):/i.test(p.text) &&
      !/^(vendor:[^\s]+|status:(approval|archived))$/i.test(p.text));
    const text=parts.filter(p=>p.quoted || !/^(vendor|status):.+/i.test(p.text))
      .map(p=>raw.slice(p.start,p.end)).join(" ");
    history.run(text,!!(filters().vendor || filters().status),invalid?.text);
  }
  const groups=computed(()=>groupBySession(history.sorted()));
  const rows=computed(()=>groups().flatMap(group=>group.hits));
  type Row=ReturnType<typeof rows>[number];
  const refs=new WeakMap<Row,ViewRef>();
  const inputFocused=signal(false);
  let input:InputRef|undefined;
  // Windows can leave focus in the editor behind a freshly opened dialog.
  props.onReady(()=>{if (!blocked() && !inputFocused()) input?.focus();});
  const caret=signal<number|undefined>(undefined);
  const dismissed=signal(false);
  const choice=signal(-1);
  const chips=computed(()=>parseQuery(query()).tokens);
  const suggestions=computed(()=>{
    if (!inputFocused() || dismissed()) return [];
    const value=query(), at=caret();
    const token=at===undefined?undefined:tokenAtCaret(value,at);
    if (token) return suggestionsFor(token,history.roster()).map(s=>({
      label:s.label,hint:s.hint,id:"value-"+s.insert,
      edit:()=>replaceRange(value,token.start,token.end,insertion(token.key,s.insert)),
    }));
    const word=at===undefined?{text:"",start:0,end:0}:wordAtCaret(value,at);
    const prefix=word.text.toLowerCase();
    const named=FILTER_KEYS.filter(key=>prefix && key.startsWith(prefix));
    return (named.length?named:FILTER_KEYS).map(key=>({
      label:key+":",hint:search().options[key],id:"option-"+key,
      edit:()=>{
        if (named.length) return replaceRange(value,word.start,word.end,key+":");
        const lead=value.trimEnd();
        const next=(lead?lead+" ":"")+key+":";
        return {text:next+" ",caret:next.length};
      },
    }));
  });
  const highlight=()=>Math.max(0,Math.min(choice(),suggestions().length-1));
  let placement:ReturnType<typeof setTimeout>|undefined;
  cleanup(()=>clearTimeout(placement));
  const blocked=()=>store.commandPaletteOpen() || store.settingsOpen() || store.machineSettingsTarget() ||
    store.projectDialog() || store.pluginsOpen();
  const pendingSelection=signal<string|null>(null);
  effect(()=>{
    const value=pendingSelection();
    if (blocked() || (value!==null && value!==query())) {
      clearTimeout(placement);
      pendingSelection.set(null);
      return;
    }
    if (!inputFocused() || value===null) return;
    pendingSelection.set(null);
    placement=setTimeout(()=>{
      if (!blocked() && query()===value && inputFocused()) input?.setSelection(0,value.length);
    },0);
  });
  effect(()=>{
    if (blocked()) return;
    return keymap.bind(shortcut(store.settings(),"openSearch"),()=>{
      clearTimeout(placement);
      input?.focus();
      pendingSelection.set(query());
      choice.set(-1);
      dismissed.set(false);
    },{when:"always",forFocus:true});
  });
  function dismiss(){dismissed.set(true);choice.set(-1);}
  function accept(index:number){
    const row=suggestions()[index];
    if (!row) return;
    const next=row.edit();
    query.set(next.text);
    caret.set(next.caret);
    choice.set(-1);
    input?.focus();
    clearTimeout(placement);
    placement=setTimeout(()=>{
      if (!blocked() && query()===next.text && inputFocused()) input?.setSelection(next.caret);
    },0);
  }
  effect(()=>{
    if (blocked()) return;
    const escape=()=>{
      if (suggestions().length) dismiss();
      else if (query()) {dismiss();query.set("");}
      else store.closeWorkspaceDialog();
    };
    // Keep Escape installed across focus, caret and roster changes. Only
    // arrow navigation needs to be rebound when the suggestions change.
    return keymap.bind("escape",escape,{when:"always",forFocus:true});
  });
  effect(()=>{
    if (blocked()) return;
    const count=suggestions().length;
    if (!count) return;
    const moveBy=(step:number)=>choice.set((highlight()+step+count)%count);
    return keymap.bind({down:()=>moveBy(1),up:()=>moveBy(-1)},{when:"always",forFocus:true});
  });
  const activeRow=signal<Row|null>(null);
  function move(index:number) {
    const row=rows()[index];
    if (!row) return;
    const target=refs.get(row);
    activeRow.set(row);
    target?.focus();
    target?.reveal({vertical:"nearest",animated:false});
  }
  effect(()=>{
    const visible=rows();
    const selected=activeRow();
    if (suggestions().length || !visible.length || blocked()) return;
    if (!selected || !visible.includes(selected))
      return keymap.bind("down",()=>move(0),{when:inputFocused()?"always":"notEditing",forFocus:true});
    const index=visible.indexOf(selected);
    return keymap.bind({down:()=>move(index+1),up:()=>move(index-1),
      enter:()=>activate(selected),space:()=>activate(selected)},{when:"notEditing",forFocus:true});
  });
  function activate(hit:Row) {
    if (store.listed().some(s=>s.machineId===hit.machineId && s.sessionId===hit.sessionId)) store.selectSession(hit.sessionId);
  }
  const facets=computed(()=>computeFacets(history.sorted(),{machineName:store.machineDisplayName}));
  const narrow=(key:string,value:string)=>{
    const text=key+":"+(/\s/.test(value)?'"'+value+'"':value);
    if (parseQuery(query()).tokens.some(t=>t.key===key && t.value.toLowerCase()===value.toLowerCase())) return;
    const suffix=query().split('"').length%2===0?'"':"";
    query.set((query()+suffix+" "+text).trim());
    submit();
  };
  const facetGroups=()=>[
    {key:"machine",label:search().facets.machines,values:()=>facets().machines},
    {key:"in",label:search().facets.sessions,values:()=>facets().sessions},
    {key:"from",label:search().facets.authors,values:()=>facets().authors},
  ];
  const author=(id:string)=>id==="user"?search().results.authorUser:id==="agent"?search().results.authorAgent:
    id==="tool"?search().results.authorTool:search().results.authorSystem;

  const parts=computed(()=>slices(query()));
  const hasQuickToken=(token:string)=>parts().some(p=>!p.quoted && p.text.toLowerCase()===token);
  function toggleToken(token:string) {
    const cur=query();
    if (hasQuickToken(token)) {
      const keep=parts().filter(p=>p.quoted || p.text.toLowerCase()!==token);
      query.set(keep.map(p=>cur.slice(p.start,p.end)).join(" "));
    } else {
      const suffix=cur.split('"').length%2===0?'"':"";
      query.set((cur+suffix+" "+token).trim());
    }
  }

  const results = computed<{ session: SessionSummary; snippet: string; score: number }[]>(() => {
    if (!query().trim()) return [];
    const parsed = parseSearchQuery(query());
    const matches: { session: SessionSummary; snippet: string; score: number }[] = [];

    for (const s of store.listed()) {
      if (parsed.vendor && s.vendor.toLowerCase() !== parsed.vendor) continue;
      const machineLabel = store.machineDisplayName(s.machineId, s.origin).toLowerCase();
      if (
        parsed.machine &&
        !machineLabel.includes(parsed.machine) &&
        s.machineId.toLowerCase() !== parsed.machine
      ) {
        continue;
      }
      const tr = parsed.status === "approval" || parsed.terms.length
        ? store.transcripts()[s.sessionId] : undefined;
      if (parsed.status === "approval" && (!tr || tr.approvals.length === 0)) continue;
      if (parsed.status === "archived" && !store.isSessionArchived(s)) continue;

      const title = store.sessionTitle(s);
      const hayHeader = `${title} ${s.cwd} ${s.vendor} ${machineLabel}`.toLowerCase();
      const matchedEntry =
        tr?.entries.find((e) =>
          parsed.terms.every((term) => e.text.toLowerCase().includes(term)),
        ) ?? null;

      let score = 1;
      if (parsed.terms.length > 0) {
        const headerHit = parsed.terms.every((t) => hayHeader.includes(t));
        if (!headerHit && !matchedEntry) continue;
        if (headerHit) score += 2;
        if (matchedEntry) score += 1;
      }

      const snippet = matchedEntry
        ? matchedEntry.text.slice(0, 140)
        : s.cwd
          ? `${s.vendor} · ${s.cwd}`
          : s.vendor;
      matches.push({ session: s, snippet, score });
    }

    const mode = sortMode();
    matches.sort((a, b) => {
      if (mode === "relevant" && b.score !== a.score) return b.score - a.score;
      const at = Date.parse(a.session.modifiedAt || a.session.startedAt || "") || 0;
      const bt = Date.parse(b.session.modifiedAt || b.session.startedAt || "") || 0;
      return mode === "oldest" ? at - bt : bt - at;
    });

    return matches;
  });

  const quickFacets = () => [
    { label: "Claude", token: "vendor:claude" },
    { label: "Codex", token: "vendor:codex" },
    { label: "Gemini", token: "vendor:gemini" },
    { label: search().quick.local, token: "machine:local" },
    { label: search().quick.approval, token: "status:approval" },
    { label: search().quick.archived, token: "status:archived" },
  ];

  return (
    <Scroll class="flex-1 bg-background" contentClass="p-6 items-center">
      <View class="w-full max-w-3xl gap-4">
        <View class="gap-1">
          <Text class="text-muted-foreground text-xs">
            {search().quick.hint}
          </Text>
        </View>

        {/* Query Bar + Sort */}
        <View class="relative flex-row items-center gap-2 z-20">
          <View class="flex-1 flex-row items-center gap-2 px-3 py-1.5 rounded-lg bg-card border border-input/60">
            <Icon name="search" size={14} tone="muted" />
            <Input
              testID="global-search-input"
              ref={node=>{input=node;}}
              onFocus={()=>{
                if (inputFocused()) return;
                choice.set(-1);
                dismissed.set(false);
                inputFocused.set(true);
              }}
              onBlur={()=>{inputFocused.set(false);caret.set(undefined);}}
              autoFocus
              class="flex-1 bg-transparent text-foreground text-sm"
              placeholder={search().panel.placeholder}
              accessibilityLabel={search().panel.inputAria}
              value={query()}
              onSelectionChange={e=>{caret.set(e.end);choice.set(-1);}}
              onChange={(e) => {query.set(e.value);dismissed.set(false);choice.set(-1);}}
              onSubmit={()=>choice()>=0 && suggestions().length?accept(highlight()):submit()}
            />
            {query().trim() ? (
              <Button testID="search-clear" accessibilityLabel={search().panel.clearAria} class="px-1.5 py-0.5 rounded hover:bg-row-hover" onPress={() => query.set("")}>
                <Icon name="x" size={12} tone="muted" />
              </Button>
            ) : null}
          </View>

          <Button testID="search-submit" class="px-3 py-1.5 rounded-md bg-accent hover:bg-row-selected"
            onPress={()=>history.running()?history.stop():submit()}>
            <Text class="text-foreground text-xs">{history.running()?search().panel.cancel:search().panel.submit}</Text>
          </Button>
          <View class="flex-row items-center gap-1">
            {(["relevant", "newest", "oldest"] as SearchSortMode[]).map((mode) => (
              <Button
                testID={`search-sort-${mode}`}
                class={
                  sortMode() === mode
                    ? "px-2.5 py-1.5 rounded-md bg-row-selected"
                    : "px-2.5 py-1.5 rounded-md hover:bg-row-hover"
                }
                onPress={() => sortMode.set(mode)}
              >
                <Text
                  class={
                    sortMode() === mode
                      ? "text-foreground text-xs font-medium"
                      : "text-muted-foreground text-xs"
                  }
                >
                  {search().sort[mode]}
                </Text>
              </Button>
            ))}
          </View>
        {suggestions().length?<Scroll role="listbox" accessibilityLabel={suggestions()[0]?.id.startsWith("option-")?search().options.heading:search().tokens.suggestionsAria}
          class="absolute top-full left-0 right-0 mt-1 z-20 max-h-72 rounded-md border border-border bg-card shadow-sm" contentClass="p-1">
          {suggestions()[0]?.id.startsWith("option-")?<Text class={EYEBROW}>{search().options.heading}</Text>:null}
          {suggestions().map((item,index)=><View role="option" focusable={false} testID={"search-"+item.id} accessibilityState={{selected:index===highlight()}}
            class={"h-7 px-2 flex-row items-center gap-3 rounded "+(index===highlight()?"bg-accent":"hover:bg-row-hover")}
            onPress={()=>accept(index)}>
            <Text class="text-xs font-medium text-foreground">{item.label}</Text>
            <Text class="text-xs text-muted-foreground truncate flex-1">{item.hint||""}</Text>
          </View>)}
        </Scroll>:null}
        </View>
        {chips().length?<View class="flex-row flex-wrap gap-1">
          {chips().map((chip,index)=>{
            const problem=()=>history.problems().get(chip.start);
            const label=()=>chip.key+":"+(chipLabel(chip,history.roster())||"…");
            const remove=()=>hints().removeAria.replace("{{token}}",()=>chip.text);
            return <View class={"flex-row items-center pl-2 h-6 rounded-full max-w-full "+(problem()?"bg-destructive/15":"bg-secondary")}>
              <View testID={"search-chip-"+index} class="shrink" tooltip={<Tooltip class={TOOLTIP_CLASS}>
                <Text class="text-xs text-popover-foreground">{problem()||label()}</Text>
              </Tooltip>}>
                <Text class={"text-xs truncate "+(problem()?"text-destructive":"text-secondary-foreground")}>{label()}</Text>
              </View>
              <Button testID={"search-remove-"+index} accessibilityLabel={remove()}
                tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{remove()}</Text></Tooltip>}
                class="w-6 h-6 items-center justify-center rounded-full hover:bg-row-hover"
                onPress={()=>{dismiss();query.set(removeToken(query(),chip));}}>
                <Icon name="x" size={12} tone="muted"/>
              </Button>
            </View>;
          })}
        </View>:null}
        {/* Facet Chips */}
        <View class="flex-row flex-wrap items-center gap-1.5">
          {quickFacets().map((f) => {
            const active = () => hasQuickToken(f.token);
            return (
              <Button
                testID={`search-facet-${f.token}`}
                class={
                  active()
                    ? "px-2.5 py-1 rounded-full bg-primary"
                    : "px-2.5 py-1 rounded-full bg-card border border-border hover:bg-row-hover"
                }
                onPress={() => toggleToken(f.token)}
              >
                <Text
                  class={
                    active()
                      ? "text-primary-foreground text-[11px] font-medium"
                      : "text-foreground text-[11px]"
                  }
                >
                  {f.label}
                </Text>
              </Button>
            );
          })}
        </View>

        {(() => {
          const summary=history.coverage();
          if(!summary)return null;
          const labels=search().coverage;
          const text="text-xs "+(summary.partial?"text-destructive":"text-muted-foreground");
          return <View testID="search-coverage" accessibilityLabel={labels.partialAria} accessibilityLiveRegion="polite"
            class={"gap-0.5 rounded-md border px-2 py-1 "+(summary.partial?"border-destructive/40 bg-destructive/10":"border-border")}>
            <Text class={text}>{labels.complete.replace("{{answered}}",String(summary.answered)).replace("{{total}}",String(summary.total))}</Text>
            {summary.failed.length?<Text class={text}>{labels.failed.replace("{{machines}}",()=>summary.failed.join(", "))}</Text>:null}
            {summary.truncated.length?<Text class={text}>{labels.truncated.replace("{{machines}}",()=>summary.truncated.join(", "))}</Text>:null}
            <Text class={text}>{labels.scanned.replace("{{count}}",String(summary.scannedSessions))}</Text>
          </View>;
        })()}
        {!query().trim()&&!history.submitted()?<View class="gap-1">
          <Text class="text-sm text-foreground">{empty().idle}</Text>
          <Text class="text-xs text-muted-foreground">{empty().idleHint}</Text>
        </View>:null}
        {history.stopped()?<View class="gap-1">
          <Text class="text-sm text-foreground">{empty().stopped}</Text>
          {!history.sorted().length?<Text class="text-xs text-muted-foreground">
            {empty().stoppedHint.replace("{{query}}",history.searched)}
          </Text>:null}
        </View>:null}
        {showHints()&&history.answered()?<View class="gap-1">
          <Text class="text-sm text-foreground">{empty().noResults.replace("{{query}}",history.searched)}</Text>
          <Text class="text-xs text-muted-foreground">{empty().noResultsHint}</Text>
        </View>:null}
        {store.recentSearches().length > 0 && showHints() ? (
          <View class="gap-1.5">
            <View class="flex-row items-center justify-between">
              <Text class={EYEBROW}>{empty().recentHeading}</Text>
              <Button testID="recent-clear" accessibilityLabel={empty().recentClearAria}
                class="px-1.5 py-0.5 rounded hover:bg-row-hover" onPress={() => store.clearRecentSearches()}>
                <Text class="text-muted-foreground text-[11px]">{empty().recentClear}</Text>
              </Button>
            </View>
            <View class="gap-0.5">
              {store.recentSearches().map((recent,i) => (
                <Button testID={"recent-query-"+i} accessibilityLabel={empty().recentApplyAria.replace("{{query}}",()=>recent)}
                  class="px-2 py-1 rounded-md hover:bg-row-selected"
                  onPress={() => {query.set(recent);submit();}}
                >
                  <Text class="text-foreground font-mono text-xs truncate">{recent}</Text>
                </Button>
              ))}
            </View>
          </View>
        ) : null}

        {showHints()?<View class="gap-1">
          <Text class={EYEBROW}>{hints().heading}</Text>
          {[hints().machine,hints().session,hints().from,hints().date,hints().has,hints().kind,hints().phrase].map(text=>
            <Text class="text-xs text-muted-foreground">{text}</Text>)}
        </View>:null}
        {/* Results */}
        {history.submitted()?<View class="gap-2">
          {history.running()?<Text class="text-xs text-muted-foreground">{search().panel.searching}</Text>:null}
          {history.notices().map(text=><Text class="text-xs text-muted-foreground">{text}</Text>)}
          {history.sorted().length&&!history.running()?<Text class={EYEBROW}>{history.sorted().length===1?search().panel.resultCountOne:
            search().panel.resultCount.replace("{{count}}",String(history.sorted().length))}</Text>:null}
          {history.sorted().length?<View class="gap-1">
            <Text class="text-xs font-medium text-foreground">{search().facets.heading}</Text>
            {facetGroups().map(f=><View class="flex-row flex-wrap items-center gap-1">
              <Text class="text-xs text-muted-foreground w-24">{f.label}</Text>
              {f.values().slice(0,6).map(item=><Button testID={"narrow-"+f.key+"-"+item.value}
                class="max-w-[160px] flex-row items-center gap-1 px-2 py-1 rounded-full bg-accent hover:bg-row-selected"
                disabled={item.value.includes('"')}
                accessibilityLabel={search().facets.applyAria.replace("{{label}}",()=>item.label)}
                tooltip={<Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{item.label}</Text></Tooltip>}
                onPress={()=>narrow(f.key,item.value)}>
                <Text class="shrink truncate text-xs text-foreground">{item.label}</Text>
                <Text class="text-xs text-muted-foreground">{String(item.count)}</Text>
              </Button>)}
            </View>)}
            <Text class="text-xs text-muted-foreground">{search().facets.scopeNote}</Text>
          </View>:null}
          {groups().map(group=><View class="p-3 rounded-lg bg-card border border-border gap-1">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="flex-1 truncate text-xs font-semibold text-foreground">{group.sessionName||search().results.unnamedSession}</Text>
              <Text class="text-xs text-muted-foreground">{store.machineDisplayName(group.machineId)+" · "+group.vendor}</Text>
            </View>
            {group.cwd?<Text class="text-xs text-muted-foreground">{group.cwd}</Text>:null}
            {group.hits.map((hit,i)=><View testID={"history-hit-"+group.sessionId+"-"+i}
              role="button" focusable ref={node=>{if (node) refs.set(hit,node);}}
              onFocus={()=>activeRow.set(hit)}
              onBlur={()=>{if (activeRow()===hit) activeRow.set(null);}}
              accessibilityLabel={search().results.openHitAria.replace(/{{(session|n|excerpt)}}/g,(_,key)=>
                key==="session"?group.sessionName||group.sessionId:key==="n"?String(i+1):hitSnippet(hit))}
              class="p-2 rounded-md hover:bg-row-hover focus-visible:bg-accent gap-1" onPress={()=>activate(hit)}>
              <Text class="text-xs text-muted-foreground">{[author(hit.author),formatRelativeTime(hit.ts),...hit.has].join(" · ")}</Text>
              <Text class="text-xs text-foreground">{highlightParts(hit.excerpt,hit.ranges).map(part=>
                <Text class={part.hit?"bg-primary/25 font-semibold":""}>{part.text}</Text>)}</Text>
            </View>)}
          </View>)}
        </View>:query().trim() ? <View class="gap-1.5">
          <Text class={EYEBROW}>{search().quick.matches.replace("{{count}}",String(results().length))}</Text>

          {results().length === 0 ? (
            <View class="p-6 rounded-lg bg-card border border-border items-center gap-1">
              <Text class="text-foreground text-sm font-medium">{search().quick.none}</Text>
              <Text class="text-muted-foreground text-xs">
                {empty().noResultsHint}
              </Text>
            </View>
          ) : (
            results().map(({ session, snippet }) => (
              <Button
                testID={`search-hit-${session.sessionId}`}
                class="p-3 rounded-lg bg-card border border-border hover:bg-row-hover gap-1"
                onPress={() => {
                  if (query().trim()) store.rememberSearch(query());
                  store.selectSession(session.sessionId);
                }}
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-foreground text-xs font-semibold truncate flex-1">
                    {store.sessionTitle(session)}
                  </Text>
                  <View class="flex-row items-center gap-2">
                    <Text class="text-muted-foreground text-[11px]">{session.vendor}</Text>
                    <Text class="text-muted-foreground text-[11px]">
                      {formatRelativeTime(session.modifiedAt || session.startedAt)}
                    </Text>
                  </View>
                </View>
                <Text class="text-muted-foreground text-xs line-clamp-2">{snippet}</Text>
                {session.cwd ? (
                  <Text class="text-muted-foreground text-[11px] font-mono truncate">
                    {`${store.machineDisplayName(session.machineId, session.origin)} · ${basenameOf(session.cwd)}`}
                  </Text>
                ) : null}
              </Button>
            ))
          )}
        </View> : null}
      </View>
    </Scroll>
  );
}
