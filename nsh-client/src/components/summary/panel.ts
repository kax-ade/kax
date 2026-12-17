import { localeSettings } from "nsh";
import { resolveLocale, type LocaleSetting } from "../../../../packages/client/src/i18n/locale";
import type { readReviews } from "./reviews";
import type { VcsRepoSummary } from "../../../../packages/protocol/src/vcs";
import { PluginPanelDocument, type PluginPanelRow } from "../../../../packages/protocol/src/plugin-panel";
import { summary as en } from "../../../../packages/client/src/i18n/catalogs/en/summary";
import { summary as ja } from "../../../../packages/client/src/i18n/catalogs/ja/summary";
import { summary as zh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/summary";
import type { GitStatusState } from "../../types";
import { basenameOf } from "../../workspace";

export const catalogs={en,ja,"zh-CN":zh};
export function summaryCatalog(locale:LocaleSetting){
  return catalogs[resolveLocale(locale,localeSettings().languages)];
}
export function panelText(label:PluginPanelRow["text"],locale:keyof typeof catalogs){
  if(typeof label==="string") return label;
  let value:unknown={summary:catalogs[locale]};
  for(const segment of label.message.split(".")){
    if(!value || typeof value!=="object" || !Object.hasOwn(value,segment)) return label.message;
    value=(value as Record<string,unknown>)[segment];
  }
  if(typeof value!=="string") return label.message;
  const args=label.values;
  return value.replace(/\{\{([^{}]+)\}\}/g,(match,key:string)=>args && Object.hasOwn(args,key)?String(args[key]):match);
}

export function panelUrl(value:string){
  try {
    const url=new URL(value);
    if((url.protocol==="https:" || url.protocol==="http:") && !url.username && !url.password) return url.href;
  } catch { /* Invalid actions stay plain text. */ }
}

// Keep basic status until the daemon supplies session-specific provenance.
export function gitDocument(status:GitStatusState,locale:keyof typeof catalogs="en",repo?:VcsRepoSummary,reviews?:Awaited<ReturnType<typeof readReviews>>){
  const label=(key:string)=>({message:"summary.git."+key});
  const paths=new Map<string,string>();
  const short=(value:string)=>value.length>8192?value.slice(0,8190)+"…":value;
  const files=repo?.changes??status.files;
  const rows=files.slice(0,256).map((file,i)=>{
    const id="change:"+i;
    paths.set(id,file.path);
    const suffix="code" in file?[{text:short(file.code),mono:true}]:
      file.binary?[{text:label("binary")}]:file.added===undefined && file.removed===undefined?[]:
      [{text:"+"+(file.added??0),tone:"positive",mono:true},{text:"−"+(file.removed??0),tone:"negative",mono:true}];
    return {id,text:short(basenameOf(file.path)),icon:"file-diff",action:{id},
      tooltip:{...label("openChange"),values:{name:short(file.path)}},suffix};
  });
  const count=files.length;
  const limit={en:`Showing ${rows.length} of ${count} files.`,ja:`${count} 件中 ${rows.length} 件を表示`,
    "zh-CN":`共 ${count} 个文件，显示 ${rows.length} 个。`};
  const changes={kind:"section",id:"changes",title:label("changesTitle"),rows,
    notes:count>rows.length?[limit[locale]]:undefined,
    empty:rows.length?undefined:label("clean")};
  const meta=repo?[short(repo.repoName),
    ...(repo.isWorktree?[{...label("worktreeOf"),values:{repo:short(basenameOf(repo.mainRoot||repo.repoName))}}]:[]),
    repo.upstream?{...label("aheadBehindAgainst"),values:{upstream:short(repo.upstream),ahead:repo.ahead??0,behind:repo.behind??0}}:label("noUpstream")]:undefined;
  const commitRows=(repo?.sessionCommits??[]).slice(0,256).map((commit,index)=>({
    id:"session:"+index,text:short(commit.subject||commit.shortSha),icon:"git-commit",
    tooltip:{...label("openCommit"),values:{sha:commit.shortSha,subject:short(commit.subject)}},
    suffix:[{text:commit.shortSha,mono:true}],action:{id:"commit:"+commit.sha},
  }));
  const commits={kind:"section",id:"commits",title:label("sessionCommitsTitle"),rows:commitRows,
    empty:commitRows.length?undefined:label(repo?.sessionCommitsComplete?"noSessionCommits":"noSessionCommitsFound"),
    help:repo?.sessionCommitsComplete?undefined:label("sessionCommitsPartial")};
  const branch={kind:"section",id:"branch",heading:"hidden",title:label("branchTitle"),
    lines:[{icon:"git-branch",text:repo && !repo.branch?{...label("detached"),values:{sha:repo.detachedSha??""}}:short(repo?.branch||status.branch||"HEAD"),mono:true,meta}],
    rows:!repo && rows.length?[{id:"diff",text:{en:"Diff",ja:"差分","zh-CN":"差异"}[locale],action:{id:"diff"}}]:undefined};
  const document=PluginPanelDocument.safeParse({version:3,blocks:[{
    kind:"group",id:"git",layout:"flat",title:label("groupTitle"),refresh:{id:"refresh",label:label("refresh")},
    sections:[...(!repo && status.error?[{kind:"section",id:"error",heading:"hidden",title:label("branchTitle"),
      empty:{...label("failed"),values:{reason:status.error.slice(0,8192)}},tone:"negative"}]:[branch,...(repo?[commits]:[]),changes]),...(reviews?.prs?[reviews.prs]:[])],
  },...(reviews?.issues?[reviews.issues]:[])]});
  return {document:document.data,paths};
}
