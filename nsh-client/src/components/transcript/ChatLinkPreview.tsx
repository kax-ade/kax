import {cleanup, signal, Text, View} from "nsh";
import {Button, Tooltip, type TextViewBlock, type TextViewDocument, type TextViewInline} from "nsh/base";
import {NativePlugins} from "kax-native";
import {session} from "../../../../packages/client/src/i18n/catalogs/en/session";
import {concealedDestination} from "../../../../packages/client/src/components/markdown/concealedDestination";
import {concealsFileTarget,parseFileRef,segmentPaths,type FileRef} from "../../../../packages/client/src/components/transcript/filePaths";
import {FILE_LINK} from "./ReplyFile";
import {markdownFile,markdownRef} from "../../links";
import type {KaxStore} from "../../store";
import {Icon} from "../../ui/icons";

const t=session.review.linkPreview;
const plugin="kax.github";
const service="kax.github.service";
export const LINK="kax-github-link";
export function previewAvailable(store:KaxStore,machine:string) {
  const rows=store.machinePlugins();
  return Object.hasOwn(rows,machine) && !!rows[machine]?.some(p=>p.manifest.id===plugin && p.enabled && !p.blocked?.length &&
    p.manifest.contributions?.some(c=>c.kind==="service" && c.id===service &&
      c.methods?.some(m=>m.name==="linkPreview" && m.access==="read")));
}

// Convert only plain link labels. Leave linked images and formatted labels native.
export function linkPreviews(doc:TextViewDocument,sessionBound:boolean,cwd?:string) {
  function flatten(nodes:TextViewInline[]):string {
    return nodes.map(n=>"content" in n && n.content ? flatten(n.content) : n.type==="code"?n.code:
      n.type==="image"?n.alt:"text" in n?n.text:"").join("");
  }
  function inline(nodes:TextViewInline[]) {
    const fileNode=(label:string,ref:FileRef,code=false):TextViewInline=>({
      type:"custom",name:FILE_LINK,text:label,
      attributes:{path:ref.path,line:ref.line?String(ref.line):"",code:code?"1":"0"}
    });
    nodes.forEach((node,i)=>{
      if (node.type==="link") {
        if (!/^https?:/i.test(node.url)) {
          // Document previews open only web links; file links are inert there.
          const file=sessionBound?markdownRef(node.url):cwd!==undefined && markdownFile(node.url,cwd);
          if (file && concealsFileTarget(flatten(node.content),file.raw,file.target)) {
            node.content.push({type:"text",text:" ("+file.raw+")"});
          }
          if(sessionBound && file && node.content.every(n=>n.type==="text" || n.type==="code")) {
            nodes[i]=fileNode(flatten(node.content),file.target);
          }
          return;
        }
        const actual=concealedDestination(flatten(node.content),node.url);
        if (actual) {
          node.content.push({type:"text",text:" ("+actual+")"});
          return;
        }
        const label=node.content[0];
        if (!sessionBound || node.content.length!==1 || label?.type!=="text" || !label.text) return;
        const url=NativePlugins.githubTarget(node.url);
        if (url) nodes[i]={type:"custom",name:LINK,text:label.text,attributes:{url,href:node.url}};
      } else if (sessionBound && node.type==="code") {
        const file=parseFileRef(node.code);
        if(file) nodes[i]=fileNode(node.code,file,true);
      } else if ("content" in node && node.content) inline(node.content);
    });
    if(sessionBound) {
      for(let i=nodes.length-1;i>=0;i--) {
        const node=nodes[i]!;
        if(node.type!=="text") continue;
        const parts=segmentPaths(node.text);
        if(parts.some(part=>part.kind==="path")) nodes.splice(i,1,...parts.map((p):TextViewInline=>
          p.kind==="path"?fileNode(p.text,p.ref):{type:"text",text:p.text}));
      }
    }
  }
  function visit(node:TextViewBlock) {
    if (node.type==="paragraph" || node.type==="heading") inline(node.content);
    else if (node.type==="list") for (const item of node.items) item.children.forEach(visit);
    else if (node.type==="blockquote" || node.type==="details") node.children.forEach(visit);
    else if (node.type==="table") for (const row of [node.head,...node.rows??[]]) for (const cell of row) inline(cell.content);
  }
  doc.blocks.forEach(visit);
  return doc;
}

type Preview={title:string;author?:string;summary?:string;state?:string};
function read(raw:unknown):Preview|null {
  if (!raw || typeof raw!=="object") return null;
  const {title,author,summary,state}=raw as Record<string,unknown>;
  if (typeof title!=="string" || !title) return null;
  return {title,author:typeof author==="string"?author:undefined,summary:typeof summary==="string"?summary:undefined,
    state:state==="open"||state==="closed"||state==="merged"||state==="draft"?t[state]:undefined};
}

export function ChatLinkPreview(props:{store:KaxStore;url:string;href:string;label:string;
  origin:"local"|"relay";machine:string;sessionId:string;context:string}) {
  const store=props.store;
  const origin=props.origin;
  const machine=props.machine;
  const [, , , owner,repo,kind,id]=props.url.split("/");
  const reference=owner+"/"+repo+(kind==="commit"?"@"+id!.slice(0,7):"#"+id);
  const result=signal<Preview|null|undefined>(undefined);
  const current=()=>store.pluginContext(origin)===props.context && store.activeSession()?.sessionId===props.sessionId &&
    store.activeSession()?.machineId===machine && store.activeSession()?.origin===origin && previewAvailable(store,machine);
  let stop=()=>{};
  cleanup(()=>stop());
  function show(open:boolean) {
    stop();
    result.set(undefined);
    if (!open || !current()) return;
    if (store.searchOffline(origin,machine)) return result.set(null);
    let request:string;
    const timer=setTimeout(()=>{stop();result.set(null);},10000);
    const off=store.onPluginResult((source,msg)=>{
      const ref=msg.context as {machineId?:string;sessionId?:string}|undefined;
      if (!request || source!==origin || msg.requestId!==request || !current() ||
        (source==="relay" && msg.sourceMachineId!==machine) || ref?.machineId!==machine ||
        ref.sessionId!==props.sessionId || msg.pluginId!==plugin || msg.contributionId!==service) return;
      stop();
      result.set(msg.type==="plugin.result"?read(msg.result):null);
    });
    stop=()=>{clearTimeout(timer);off();};
    try {request=store.githubPreview(origin,machine,props.sessionId,props.url);}
    catch {stop();result.set(null);}
  }
  return <Button role="link" testID={"preview-link-"+reference} onPress={()=>store.openLinkInReference(props.href)}
    tooltip={<Tooltip disabled={!current()} delay={150} placement="bottom" align="start" onOpenChange={e=>show(e.open)}
      class="w-[340px] rounded-md border border-border bg-popover shadow-md p-3 gap-1">
      <View class="flex-row gap-1 items-center"><Icon name={kind==="pull"?"fork":kind==="commit"?"gitBranch":"circleDot"} size={14}/>
        <Text class="text-xs text-muted-foreground">{reference}</Text></View>
      {result()===undefined?<Text class="text-xs text-muted-foreground">{t.loading}</Text>:
        result()===null?<Text class="text-xs text-muted-foreground">{t.unavailable}</Text>:
        <View selectable class="gap-1">
          <Text class="text-xs font-semibold text-popover-foreground">{result()?.title}</Text>
          <View class="flex-row gap-2">
            {result()?.state?<Text class="text-xs text-muted-foreground">{result()?.state}</Text>:null}
            {result()?.author?<Text class="text-xs text-muted-foreground">{result()?.author}</Text>:null}
          </View>
          {result()?.summary?<Text class="text-xs max-h-16 overflow-hidden text-popover-foreground">{result()?.summary}</Text>:null}
        </View>}
    </Tooltip>}>
    <Text class="text-[15px] text-primary underline">{props.label}</Text>
  </Button>;
}
