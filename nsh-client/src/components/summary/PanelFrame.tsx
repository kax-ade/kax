import { readSectionData } from "./data";
import { resolveTheme } from "../../../../packages/client/src/theme/resolve";
import { cleanup, colorScheme, effect, signal, Text, View, WebView, type WebViewRef } from "nsh";
import { PLUGIN_PANEL_ACTION, PLUGIN_PANEL_RENDER, PLUGIN_PANEL_RESIZE, PluginPanelDocument, PluginPanelResize,
  type PluginPanelDocumentMsg } from "../../../../packages/protocol/src/plugin-panel";
import { samePluginAnchors } from "../../../../packages/protocol/src/plugin-anchors";
import type { KaxStore } from "../../store";
import { pluginLanguage, pluginPage } from "../StudioPane";
import { sidebarCatalog } from "../../locale";
import type { FrameTarget } from "./sections";

// A sandboxed child is the only place where its DOM can be measured.
// Direct children can shrink below the viewport, unlike body.scrollHeight.
const autoSize=`<script>
(()=>{
  let queued=false,last=0,viewport=0,mutated=true;
  const px=value=>parseFloat(value)||0;
  function measure(){
    queued=false;
    let bottom=0;
    for(const child of document.body.children){
      const box=child.getBoundingClientRect();
      const style=getComputedStyle(child);
      const edge=style.overflowY==="visible"?Math.max(box.bottom,box.top+child.scrollHeight):box.bottom;
      if(edge>box.top)bottom=Math.max(bottom,edge+scrollY+px(style.marginBottom));
    }
    const body=getComputedStyle(document.body);
    const content=bottom?bottom+px(body.paddingBottom)+px(body.borderBottomWidth):document.body.scrollHeight+px(body.marginTop);
    const overflow=Math.max(document.documentElement.scrollHeight,document.body.scrollHeight);
    const height=Math.ceil(Math.max(content+px(body.marginBottom),overflow>innerHeight?overflow:0));
    const growth=innerHeight-viewport;
    viewport=innerHeight;
    const feedback=!mutated && last && growth>0 && Math.abs(height-last-growth)<=2;
    mutated=false;
    if(height===last || feedback)return;
    last=height;
    parent.postMessage({type:"kax-plugin-bridge.frame.height",height},"*");
  }
  function schedule(){if(!queued){queued=true;requestAnimationFrame(measure)}}
  function start(){
    if(!document.body)return;
    new ResizeObserver(schedule).observe(document.body);
    new MutationObserver(()=>{mutated=true;schedule()}).observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});
    schedule();
  }
  if(document.body)start();
  else addEventListener("DOMContentLoaded",start,{once:true});
})();
</script>`;

type Renderer=(document:PluginPanelDocumentMsg,send:(id:string)=>void)=>ReturnType<typeof View>;

// The frame is a controller even when its native document replaces the HTML.
// A collapsed section unmounts the controller, including all subscriptions.
export function PanelFrame(props:{store:KaxStore;target:FrameTarget;current:()=>boolean;compact:boolean;
  heading:()=>ReturnType<typeof View>;render:Renderer}){
  const store=props.store;
  const target=props.target;
  const instanceId=store.studioInstanceId();
  const identity={pluginId:target.pluginId,contributionId:target.contributionId,instanceId,...target.anchors};
  const html=signal("");
  const height=signal(props.compact?150:240);
  const document=signal<PluginPanelDocumentMsg|undefined>(undefined);
  const failed=signal(false);
  const seen=new Map<string,number>();
  const lifetime=new AbortController();
  let reads=0;
  const pending=new Map<string,{nonce:string;contributionId:string;context:FrameTarget["anchors"];timer:ReturnType<typeof setTimeout>}>();
  let closed=false;
  let view:WebViewRef|undefined;
  const active=()=>!closed && props.current();
  const post=(data:string)=>{if(active())view?.postMessage(data);};
  const ready=signal(false);
  let explicitHeight=false;
  effect(()=>{
    if(!ready() || !active())return;
    const mode=colorScheme();
    const palette=resolveTheme(store.palette.active(),mode);
    const colors=Object.fromEntries(Object.entries(palette).map(([name,value])=>[name.slice(2),value]));
    colors.background=colors.popover??colors.background;
    post(JSON.stringify({instanceId,type:"kax-plugin-bridge.tokens",tokens:{mode,colors}}));
  });
  const language=pluginLanguage(store,instanceId,active,post);
  function reply(nonce:string,result:unknown,message?:string){
    post(JSON.stringify({instanceId,nonce,type:message?"kax-plugin-bridge.error":"kax-plugin-bridge.result",result,message}));
  }
  const off=store.onPluginResult((origin,msg)=>{
    if(!active() || origin!==target.origin || typeof msg.requestId!=="string" ||
        (origin==="relay" && msg.sourceMachineId!==target.rosterMachine))return;
    const job=pending.get(msg.requestId);
    if(!job || msg.pluginId!==identity.pluginId || msg.contributionId!==job.contributionId ||
      msg.instanceId!==instanceId || !msg.context || !samePluginAnchors(job.context,msg.context as FrameTarget["anchors"]))return;
    pending.delete(msg.requestId);
    clearTimeout(job.timer);
    if(msg.type==="plugin.result")reply(job.nonce,msg.result);
    else reply(job.nonce,null,"The plugin service refused this request.");
  });
  function stop(){
    if(closed)return;
    closed=true;
    lifetime.abort();
    off();
    for(const job of pending.values())clearTimeout(job.timer);
    pending.clear();
  }
  function revoke(error=true){
    if(closed)return;
    stop();
    html.set("");
    document.set(undefined);
    failed.set(error);
  }
  function receive(data:string){
    if(!active() || data.length>1_100_000)return;
    let msg;
    try{msg=JSON.parse(data);}catch{return;}
    if(msg?.instanceId!==instanceId)return;
    if(language.receive(msg)){ready.set(true);return;}
    if(!explicitHeight && Number.isFinite(msg.autoHeight) && msg.autoHeight>0){
      height.set(Math.max(64,Math.min(600,Math.ceil(msg.autoHeight))));
      return;
    }
    if(msg.ended===true)return revoke(false);
    const {nonce,method,payload,ts}=msg;
    const now=Date.now();
    for(const [key,end] of seen)if(end<now)seen.delete(key);
    if(typeof nonce!=="string" || !nonce || nonce.length>128 || seen.has(nonce) ||
        !Number.isFinite(ts) || Math.abs(now-ts)>30000 || typeof method!=="string")return;
    if(method==="kax-plugin-bridge.end")return revoke(false);
    if(seen.size>=10000)return revoke();
    seen.set(nonce,ts+30000);
    try{
      if(method===PLUGIN_PANEL_RENDER){
        const doc=payload===null?undefined:PluginPanelDocument.parse(payload);
        document.set(doc);
        return reply(nonce,{rendered:!!doc});
      }
      if(method===PLUGIN_PANEL_RESIZE){
        height.set(Math.max(64,Math.min(600,Math.ceil(PluginPanelResize.parse(payload).height))));
        explicitHeight=true;
        return reply(nonce,{height:height()});
      }
      if(reads+pending.size>=32)throw Error();
      if(method.startsWith("plugin.data.")){
        reads++;
        void readSectionData(store,target,instanceId,method,payload,lifetime.signal).then(result=>{
          if(new TextEncoder().encode(JSON.stringify(result??null)).length>64*1024)throw Error();
          reply(nonce,result);
        }).catch(()=>reply(nonce,null,"This Summary request is unavailable.")).finally(()=>{reads--;});
        return;
      }
      const service=target.methods.find(m=>m.name===method);
      if(!service)throw Error();
      const {context,contributionId}=service;
      const id=store.sectionCall(target.origin,JSON.stringify({type:"plugin.call",pluginId:target.pluginId,
        contributionId,context,instanceId,method,params:payload}));
      const timer=setTimeout(()=>{
        pending.delete(id);
        reply(nonce,null,"The plugin request timed out.");
      },30000);
      pending.set(id,{nonce,contributionId,context,timer});
    }catch{reply(nonce,null,"This Summary request is unavailable.");}
  }
  cleanup(stop);
  effect(()=>{if(!props.current())revoke(false);});
  void WebView.available().then(ok=>ok && active()?
    store.sectionDocument(target.origin,target.rosterMachine,target.pluginId,target.entry):null).then(source=>{
    if(!active())return;
    if(!source)return revoke();
    html.set(pluginPage(source+autoSize,identity,language.initial()));
  },()=>revoke());
  function render(doc:PluginPanelDocumentMsg){
    return props.render(doc,id=>{
      if(doc===document())post(JSON.stringify({instanceId,type:PLUGIN_PANEL_ACTION,id}));
    });
  }
  return <View accessibilityLabel={target.pluginId}>
    {!props.compact && !document()?props.heading():null}
    {document()?render(document()!):null}
    {failed()?<Text class="text-xs text-muted-foreground">{sidebarCatalog(store.settings().locale).language==="ja"?
      "このセクションを読み込めません。":sidebarCatalog(store.settings().locale).language==="zh-CN"?
      "无法加载此分区。":"This section could not load."}</Text>:null}
    {html()?<View class="overflow-hidden" style={{height:document()?0:height()}} accessibilityElementsHidden={!!document()}>
      <WebView class="flex-1" incognito allowNavigation={[]} html={html()} ref={node=>{view=node;}}
        onMessage={e=>receive(e.data)} onError={()=>revoke()}/>
    </View>:null}
  </View>;
}
