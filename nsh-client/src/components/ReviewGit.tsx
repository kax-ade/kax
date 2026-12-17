import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, MenuItem, MenuSeparator, Popover, Submenu, Tooltip } from "nsh/base";
import { diffToFileDiffs } from "../../../packages/client/src/components/git/gitModel";
import type { VcsRepoSummary } from "../../../packages/protocol/src/vcs";
import type { KaxStore } from "../store";
import type { ReviewReferenceTab } from "../workspace";
import { sessionCatalog } from "../locale";
import { summaryCatalog } from "./summary/panel";
import { Input } from "../ui/Input";
import { Icon } from "../ui/icons";
import { formatRelativeTime, MENU_ITEM_CLASS, MENU_POPUP_CLASS, MENU_SEP_CLASS, TOOLTIP_CLASS } from "../ui/tokens";

type Labels=()=>ReturnType<typeof sessionCatalog>["review"];

function tip(value:string) {
  return <Tooltip class={TOOLTIP_CLASS}><Text class="text-xs text-popover-foreground">{value}</Text></Tooltip>;
}

function BranchPicker(props:{id:string;value:string;refs:()=>string[]|undefined;label:()=>string;pick:(ref:string)=>void;t:Labels}) {
  const open=signal(false),query=signal("");
  const short=(ref:string)=>ref.replace(/^refs\/(heads|remotes)\//u,"");
  const matches=computed(()=>[...new Set([props.value,...(props.refs()??[])])].filter(ref=>
    short(ref).toLowerCase().includes(query().trim().toLowerCase())));
  return <Popover placement="bottom" align="end" open={open()} onOpenChange={e=>{if(e.open)query.set(""); open.set(e.open);}}
    popupClass={MENU_POPUP_CLASS+" w-72"} trigger={
      <Button testID={"review-"+props.id} accessibilityLabel={props.label()} tooltip={tip(short(props.value))}
        class="flex-row items-center max-w-40 shrink rounded-full hover:bg-accent px-2 py-1 gap-1">
        <Text class="text-xs text-foreground shrink truncate">{short(props.value)}</Text><Icon name="chevronDown" size={14}/>
      </Button>}>
    <View class="flex-row items-center gap-2 px-2"><Icon name="search" size={14}/>
      <Input testID="branch-query" class="flex-1 h-8 text-sm text-popover-foreground" autoFocus value={query()}
        placeholder={props.t().searchBranches} accessibilityLabel={props.t().searchBranches} onChange={e=>query.set(e.value)}/>
    </View>
    <Scroll class="max-h-64">
      {!matches().length?<Text class="text-xs text-muted-foreground p-2">{props.t().noBranches}</Text>:null}
      {matches().map(ref=><Button testID={"branch-"+ref} tooltip={tip(ref)} class={MENU_ITEM_CLASS}
        selected={props.value===ref} onPress={()=>{open.set(false);props.pick(ref);}}>
        <Icon name="gitBranch" size={14}/><Text class="text-sm flex-1 truncate text-popover-foreground">{short(ref)}</Text>
        {props.value===ref?<Icon name="check" size={14}/>:null}
      </Button>)}
    </Scroll>
  </Popover>;
}

export function reviewGit(store:KaxStore,tab:ReviewReferenceTab,t:Labels) {
  const target=tab.scope.kind==="diff"?tab.scope.target:"";
  const revision=signal(target?1:0);
  const repo=signal<VcsRepoSummary|undefined>(undefined);
  const loading=signal(false);
  let loadedFor:string|null=null;
  const result=signal<Awaited<ReturnType<KaxStore["readReviewDiff"]>>|undefined>(undefined);
  const error=signal("");
  const owner=computed(()=>store.reviewIsCurrent(tab)?store.gitSummaryTarget():null);
  effect(()=>{
    const key=owner();
    if(key!==loadedFor) {
      loadedFor=key;
      repo.set(undefined);
    }
    if(!key || !revision()){loading.set(false);return;}
    loading.set(true);
    const request=new AbortController();
    const valid=()=>!request.signal.aborted && owner()===key;
    void store.readGitSummary(request.signal).then(reply=>{
      if(valid())repo.set(reply.error?undefined:reply.repo);
    }).catch(()=>{if(valid())repo.set(undefined);}).finally(()=>{if(valid())loading.set(false);});
    return ()=>request.abort();
  });
  effect(()=>{
    result.set(undefined);
    error.set("");
    const key=owner();
    if(!key || !target)return;
    let live=true;
    const valid=()=>live && owner()===key;
    void store.readReviewDiff(target).then(reply=>{
      if(valid()) result.set(reply);
    }).catch(err=>{if(valid()) error.set(err instanceof Error?err.message:String(err));});
    return ()=>{live=false;};
  });
  const refs=()=>repo()?.comparisonRefs;
  const commits=computed(()=>[...new Map([...(repo()?.commits??[]),...(repo()?.sessionCommits??[])]
    .map(commit=>[commit.sha,commit])).values()].sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)));
  const choose=(next:string)=>{if(owner()) store.openReview({kind:"diff",target:next});};
  const compare=(base:string,head:string)=>choose("branch:"+base+":"+head);
  function startComparison(){
    const current="refs/heads/"+repo()?.branch;
    const head=refs()?.includes(current)?current:"HEAD";
    compare(repo()?.comparisonBase??refs()?.find(ref=>ref!==head)??"HEAD",head);
  }
  const [kind,base,head]=target.split(":");
  const label=()=>kind==="branch"?t().branch:kind==="commit"?t().committed:kind==="staged"?t().staged:
    kind==="unstaged"?t().unstaged:t().uncommitted;
  const menu=()=> <>
    <MenuSeparator class={MENU_SEP_CLASS}/>
    {(["uncommitted","unstaged","staged"] as const).map(id=>
      <MenuItem testID={"review-"+id} disabled={!refs()} class={MENU_ITEM_CLASS+" disabled:opacity-50"} onSelect={()=>choose(id+":")}>
        <Text class="text-xs flex-1 text-popover-foreground">{id==="uncommitted"?t().uncommittedScope:t()[id]}</Text>
        {kind===id?<Icon name="check" size={14}/>:null}
      </MenuItem>)}
    <MenuSeparator class={MENU_SEP_CLASS}/>
    <Submenu trigger={<View testID="review-commits" class={MENU_ITEM_CLASS}>
      <Text class="text-xs flex-1 text-popover-foreground">{t().committed}</Text><Icon name="chevronRight" size={14}/>
    </View>}>
      {!commits().length?<MenuItem disabled class={MENU_ITEM_CLASS}><Text class="text-xs text-muted-foreground">{loading()?summaryCatalog(store.settings().locale).git.loading:t().noCommits}</Text></MenuItem>:null}
      {commits().map(c=><MenuItem class={MENU_ITEM_CLASS} testID={"review-commit-"+c.sha} onSelect={()=>choose("commit:"+c.sha)}>
        <Text tooltip={tip(c.subject||c.shortSha)} class="text-xs flex-1 truncate text-popover-foreground">{c.subject||c.shortSha}</Text>
        <Text testID={"review-date-"+c.sha} tooltip={tip(c.at)} class="text-xs shrink-0 text-muted-foreground">{formatRelativeTime(c.at)}</Text>
        {target==="commit:"+c.sha?<Icon name="check" size={14}/>:null}
      </MenuItem>)}
    </Submenu>
    <MenuItem testID="review-branch" class={MENU_ITEM_CLASS+" disabled:opacity-50"} disabled={!refs()?.length}
      onSelect={()=>kind==="branch"?choose(target):startComparison()}>
      <Text class="text-xs flex-1 text-popover-foreground">{t().branch}</Text>
      {kind==="branch"?<Icon name="check" size={14}/>:null}
    </MenuItem>
  </>;
  const branches=()=>kind==="branch" && base && head ? <View class="flex-row items-center gap-1 border border-divider rounded-full p-0.5 shrink">
    <BranchPicker id="base" t={t} label={()=>t().baseBranch} value={base} refs={refs} pick={ref=>compare(ref,head)}/>
    <Text class="text-xs text-muted-foreground">→</Text>
    <BranchPicker id="head" t={t} label={()=>t().headBranch} value={head} refs={refs} pick={ref=>compare(base,ref)}/>
  </View>:null;
  const files=computed(()=>{const reply=result();return reply?diffToFileDiffs(reply):[];});
  return {target,label,menu,branches,files,result,error,owner,activate:()=>revision.update(n=>n+1)};
}
