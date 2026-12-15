import { PluginPanelDocument, type PluginPanelRow } from "../../../../packages/protocol/src/plugin-panel";
import { summary as en } from "../../../../packages/client/src/i18n/catalogs/en/summary";
import { summary as ja } from "../../../../packages/client/src/i18n/catalogs/ja/summary";
import { summary as zh } from "../../../../packages/client/src/i18n/catalogs/zh-CN/summary";
import type { GitStatusState } from "../../types";
import { basenameOf } from "../../workspace";

export const catalogs={en,ja,"zh-CN":zh};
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

// Native Git only reports branch and working tree. Do not infer commit
// provenance or upstream information from those fields.
export function gitDocument(status:GitStatusState,locale:keyof typeof catalogs="en"){
  const label=(key:string)=>({message:"summary.git."+key});
  const paths=new Map<string,string>();
  const short=(value:string)=>value.length>8192?value.slice(0,8190)+"…":value;
  const rows=status.files.slice(0,256).map((file,i)=>{
    const id="change:"+i;
    paths.set(id,file.path);
    return {id,text:short(basenameOf(file.path)),icon:"file-diff",action:{id},
      tooltip:{...label("openChange"),values:{name:short(file.path)}},suffix:[{text:short(file.code),mono:true}]};
  });
  const count=status.files.length;
  const limit={en:`Showing ${rows.length} of ${count} files.`,ja:`${count} 件中 ${rows.length} 件を表示`,
    "zh-CN":`共 ${count} 个文件，显示 ${rows.length} 个。`};
  const changes={kind:"section",id:"changes",title:label("changesTitle"),rows,
    notes:count>rows.length?[limit[locale]]:undefined,
    empty:rows.length?undefined:label("clean")};
  const branch={kind:"section",id:"branch",heading:"hidden",title:label("branchTitle"),
    lines:[{icon:"git-branch",text:short(status.branch||"HEAD"),mono:true}],
    rows:rows.length?[{id:"diff",text:{en:"Diff",ja:"差分","zh-CN":"差异"}[locale],action:{id:"diff"}}]:undefined};
  const document=PluginPanelDocument.safeParse({version:1,blocks:[{
    kind:"group",id:"git",layout:"flat",title:label("groupTitle"),refresh:{id:"refresh",label:label("refresh")},
    sections:status.error?[{kind:"section",id:"error",heading:"hidden",title:label("branchTitle"),
      empty:{...label("failed"),values:{reason:status.error.slice(0,8192)}},tone:"negative"}]:[branch,changes],
  }]});
  return {document:document.data,paths};
}
