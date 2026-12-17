import { cleanup, effect, signal, Text, View, WebView, type WebViewRef } from "nsh";
import type { KaxStore } from "../store";
import type { ReferenceTab } from "../workspace";
import { sidebarCatalog } from "../locale";
import { StudioTask } from "./StudioTask";
import {syncId,type SyncTab} from "../sync";
import {assetsId,type AssetTab} from "../assetLibrary";

type StudioTab=Extract<ReferenceTab,{kind:"studio"}>;
const pluginId="kax.ui-studio";

// A language switch must not reload a frame holding unsaved work. Wait for
// the child port before forwarding changes, including changes during startup.
export function pluginLanguage(store:KaxStore,instanceId:string,current:()=>boolean,post:(data:string)=>void) {
  const language=()=>sidebarCatalog(store.settings().locale).language;
  const ready=signal(false);
  let sent="";
  effect(()=>{
    if (!ready() || !current()) return;
    const locale=language();
    if(locale===sent)return;
    sent=locale;
    post(JSON.stringify({instanceId,type:"kax-plugin-bridge.locale.changed",locale}));
  });
  return {
    initial(){sent=language();return sent;},
    receive(message:{instanceId?:unknown;languageReady?:unknown}){
      if(message.instanceId!==instanceId || message.languageReady!==true)return false;
      ready.set(true);
      return true;
    },
  };
}

// Never interpolate a package document into the host markup. Only the
// sandboxed child sees it, and only its first document receives a port.
export function studioPage(source:string,tab:StudioTab|SyncTab|AssetTab,instanceId:string,locale:string) {
  const id=tab.kind==="sync"?syncId:tab.kind==="assets"?assetsId:pluginId;
  const identity={pluginId:id,contributionId:id+".editor",instanceId,machineId:tab.machineId,workspacePath:tab.root};
  return pluginPage(source,identity,locale,tab.kind);
}

export function pluginPage(source:string,identity:{pluginId:string;contributionId:string;instanceId:string;
  machineId?:string;sessionId?:string;workspacePath?:string},locale:string,surface:"studio"|"sync"|"assets"|"summary"="summary") {
  const literal=(value:unknown)=>JSON.stringify(value).replaceAll("<","\\u003c");
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline' blob:;style-src 'unsafe-inline';img-src blob: data:;font-src data:;frame-src 'self' about:;base-uri 'none';form-action 'none'">
<style>body{margin:0}iframe{width:100%;height:100vh;border:none;display:block}</style>
<iframe sandbox="allow-scripts"></iframe>
<script>
const frame=document.querySelector("iframe");
const surface=${literal(surface)};
const identity=${literal(identity)};
let port;
frame.onload=()=>{
  if(port){
    port.close();
    frame.remove();
    window.nsh.postMessage(JSON.stringify({instanceId:identity.instanceId,ended:true}));
    return;
  }
  const channel=new MessageChannel();
  port=channel.port1;
  port.onmessage=event=>{
    const m=event.data;
    if(m?.type!=="kax-plugin-bridge.call" || Object.keys(identity).some(k=>identity[k]!==m[k]) || m.sessionId!==identity.sessionId || m.machineId!==identity.machineId || m.workspacePath!==identity.workspacePath || m.bytes!=null) return;
    let payload=surface!=="studio"?m.params:m.method==="host.sendAgent"?m.params?.text:m.params?.payload;
    if(surface==="studio" && m.method==="host.sendAgent" && (typeof payload!=="string" || new TextEncoder().encode(payload).length>65536)) payload=null;
    window.nsh.postMessage(JSON.stringify({instanceId:identity.instanceId,nonce:m.nonce,ts:m.ts,method:m.method,payload}));
  };
  frame.contentWindow.postMessage({...identity,type:"kax-plugin-bridge.init",locale:${literal(locale)}},"*",[channel.port2]);
  window.nsh.postMessage(JSON.stringify({instanceId:identity.instanceId,languageReady:true}));
};
addEventListener("message",event=>{
  if(surface==="summary" && event.source===frame.contentWindow && event.data?.type==="kax-plugin-bridge.frame.height"){
    const height=event.data.height;
    if(Number.isFinite(height) && height>0)window.nsh.postMessage(JSON.stringify({instanceId:identity.instanceId,autoHeight:height}));
    return;
  }
  if((event.source && event.source!==window) || typeof event.data!=="string")return;
  let reply;
  try {reply=JSON.parse(event.data)} catch {return}
  if(reply?.instanceId!==identity.instanceId)return;
  if(reply.type==="kax-plugin-bridge.tokens"){port?.postMessage({type:reply.type,tokens:reply.tokens});return;}
  if(reply.type==="kax-plugin-bridge.locale.changed"){
    port?.postMessage({type:reply.type,locale:reply.locale});
    return;
  }
  if(reply.type==="kax-plugin-bridge.panel.action"){port?.postMessage({type:reply.type,id:reply.id});return;}
  if(surface==="assets" && typeof reply.result?.assetBytes==="string"){
    const raw=atob(reply.result.assetBytes);
    const bytes=new Uint8Array(raw.length);
    for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
    reply.result={bytes:bytes.buffer,mime:reply.result.mime};
    port?.postMessage(reply,[bytes.buffer]);
  }else port?.postMessage(reply);
});
frame.srcdoc=${literal(source)};
</script>`;
}

export function StudioPane(props:{store:KaxStore;tab:StudioTab}) {
  const store=props.store;
  const tab=props.tab;
  const instanceId=store.studioInstanceId();
  const document=signal("");
  const error=signal("");
  let view:WebViewRef|undefined;
  let disposed=false;
  const pending=new Map<string,{nonce:string;timer:ReturnType<typeof setTimeout>}>();
  const seen=new Set<string>();
  type Task={nonce:string;text:string;timer:ReturnType<typeof setTimeout>;expires:number};
  const task=signal<Task|null>(null);
  function finish(request:Task,id?:string) {
    if (task()!==request) return;
    clearTimeout(request.timer);
    task.set(null);
    const sent=!!id && active() && Date.now()<request.expires && store.sendStudioTask(tab,id,request.text);
    reply(request.nonce,{sent});
  }
  const active=()=>!disposed && store.studioCurrent(tab);
  const language=pluginLanguage(store,instanceId,active,data=>view?.postMessage(data));
  function revoke() {
    if (disposed) return;
    disposed=true;
    off();
    const request=task();
    if (request) finish(request);
    for (const job of pending.values()) clearTimeout(job.timer);
    pending.clear();
    document.set("");
    error.set("UI Studio is unavailable. Close this tab and reopen it from the Plugin Store.");
  }
  function reply(nonce:string,result:unknown,message?:string) {
    if (active()) view?.postMessage(JSON.stringify({instanceId,nonce,result,message,
      type:message?"kax-plugin-bridge.error":"kax-plugin-bridge.result"}));
  }
  function receive(data:string) {
    if (!active() || data.length>300000) return;
    let request;
    try {request=JSON.parse(data);} catch {return;}
    if (!request || request.instanceId!==instanceId) return;
    if (language.receive(request)) return;
    if (request.ended===true) return revoke();
    const {nonce,method,payload,ts}=request;
    if (typeof nonce!=="string" || !nonce || nonce.length>128 || seen.has(nonce) ||
        typeof method!=="string" || !Number.isFinite(ts) || Math.abs(Date.now()-ts)>30000) return;
    if (seen.size>=10000) return revoke();
    seen.add(nonce);
    if (method==="kax-plugin-bridge.end") return revoke();
    if (method==="host.sendAgent") {
      if (task() || typeof payload!=="string" || !payload.trim() || payload.length>65536)
        return reply(nonce,{sent:false});
      const expires=Date.now()+125000;
      const request:Task={nonce,text:payload,expires,timer:setTimeout(()=>finish(request),125000)};
      task.set(request);
      return;
    }
    try {
      if (pending.size>=32 || !payload || typeof payload!=="object") throw Error();
      const id=store.studioRead(tab,method,JSON.stringify(payload));
      const timer=setTimeout(()=>{
        pending.delete(id);
        reply(nonce,null,"UI Studio timed out.");
      },125000);
      pending.set(id,{nonce,timer});
    } catch {reply(nonce,null,"This operation is unavailable in the read-only editor.");}
  }
  const off=store.onPluginResult((origin,msg)=>{
    if (!active() || origin!==tab.origin || typeof msg.requestId!=="string" ||
        (origin==="relay" && msg.sourceMachineId!==tab.machineId)) return;
    const job=pending.get(msg.requestId);
    const ref=msg.context as {machineId?:string;workspacePath?:string;sessionId?:string}|undefined;
    if (!job || ref?.machineId!==tab.machineId || ref.workspacePath!==tab.root || ref.sessionId!==undefined ||
        msg.pluginId!==pluginId || msg.contributionId!==pluginId+".service") return;
    clearTimeout(job.timer);
    pending.delete(msg.requestId);
    if (msg.type==="plugin.result") reply(job.nonce,msg.result);
    else reply(job.nonce,null,"UI Studio could not complete the request.");
  });
  cleanup(revoke);
  effect(()=>{if (!store.studioCurrent(tab)) revoke();});
  void WebView.available().then(ok=>ok && active()?store.studioDocument(tab):null).then(html=>{
    if (active() && html) document.set(studioPage(html,tab,instanceId,language.initial()));
    else revoke();
  },revoke);
  return <View class="flex-1">
    <Text class="px-3 py-1 text-xs text-muted-foreground truncate">{"Read only · "+tab.root}</Text>
    {document()?<WebView class="flex-1" incognito allowNavigation={[]} html={document()} ref={node=>{view=node;}}
      onMessage={e=>receive(e.data)} onError={revoke}/>:<Text class="p-3 text-sm text-muted-foreground">{error() || "Loading UI Studio…"}</Text>}
    {(() => {
      const request=task();
      return request?<StudioTask store={store} tab={tab} text={request.text} finish={id=>finish(request,id)}/>:null;
    })()}
  </View>;
}
