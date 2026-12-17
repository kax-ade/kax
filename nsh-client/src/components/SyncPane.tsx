import {AssetReview} from "./AssetReview";
import {cleanup,Clipboard,colorScheme,effect,signal,Text,View,WebView,type WebViewRef} from "nsh";
import {Button} from "nsh/base";
import type {KaxStore} from "../store";
import type {SyncTab} from "../sync";
import type {AssetTab} from "../assetLibrary";
import {pluginLanguage,studioPage} from "./StudioPane";
import type {SyncNotice} from "../../../packages/client/src/plugins/gearZeroSyncTasks";

export function SyncPane(props:{store:KaxStore;tab:SyncTab|AssetTab}){
  const store=props.store,tab=props.tab,instanceId=store.studioInstanceId();
  const html=signal(""),problem=signal("");
  const seen=new Set<string>();
  let view:WebViewRef|undefined,closed=false;
  const current=()=>!closed && (tab.kind==="sync"?store.sync.current(tab):store.assetsCurrent(tab));
  const language=pluginLanguage(store,instanceId,current,data=>view?.postMessage(data));
  let receipt:{path:string;generation:number}|undefined;
  let viewGeneration:number|undefined;
  let revision=0;
  function dispose(){
    if(closed)return;
    closed=true;
    if(tab.kind==="assets"){
      store.assets.cancel(instanceId);
      store.cancelAssetPreviews(instanceId);
      if(viewGeneration!==undefined && store.assetsCurrent(tab))
        void store.assets.call(tab,instanceId,"view.reset",{viewGeneration}).catch(()=>{});
    }
  }
  function revoke(){
    dispose();html.set("");
    problem.set(tab.kind==="sync"?"Gear Zero Sync is unavailable. Reopen this folder from the Plugin Store.":
      "Asset Library is unavailable. Reopen it from the project menu.");
  }
  async function library(target:AssetTab,method:string,params:Record<string,unknown>){
    if(method==="host.appearance")return {dark:colorScheme()==="dark",hasProject:true,hasSession:false};
    if(!Number.isSafeInteger(params.viewGeneration) || Number(params.viewGeneration)<0)throw Error();
    if(method!=="view.open" && viewGeneration!==params.viewGeneration)throw Error();
    if(method==="view.open" || method==="view.reset" || method.startsWith("auth.")){
      store.assets.cancelReview(instanceId);
      ++revision;
      receipt=undefined;
      store.cancelAssetPreviews(instanceId);
      if(method==="view.open" || method==="view.reset")viewGeneration=undefined;
    }
    const issued=revision;
    if(method==="host.copyPath" || method==="host.reveal"){
      if(!receipt || receipt.generation!==params.viewGeneration)throw Error();
      if(method==="host.reveal")return store.assets.call(target,instanceId,"assets.reveal",
        {viewGeneration:receipt.generation,path:receipt.path,environment:params.environment});
      if(await Clipboard.writeText(receipt.path)==="failed")throw Error();
      return {ok:true,value:{done:true}};
    }
    if(method==="assets.reveal")throw Error();
    const result=await (method==="assets.purchase" || method==="generation.grant"
      ?store.assets.review(target,instanceId,method,params)
      :store.assets.call(target,instanceId,method,params)) as
      {ok:boolean;value?:{viewGeneration?:number;path?:string;mime?:string}};
    if(!current() || issued!==revision)throw Error();
    if(!result?.ok)return result;
    if(method==="view.open"){
      const generation=result.value?.viewGeneration;
      if(!Number.isSafeInteger(generation) || generation===undefined || generation<0)throw Error();
      viewGeneration=generation;
    }
    if(method==="assets.read"){
      if(!result.value?.mime || params.viewGeneration!==viewGeneration)throw Error();
      const bytes=await store.assetsPreview(target,instanceId,result.value);
      if(bytes===null || !current() || issued!==revision || params.viewGeneration!==viewGeneration)throw Error();
      return {assetBytes:bytes,mime:result.value.mime};
    }
    if(method==="assets.import" && viewGeneration!==undefined && params.viewGeneration===viewGeneration){
      const path=result.value?.path;
      if(typeof path==="string" && !/[\\:]/.test(path) && path.split("/").every(p=>p && p!=="." && p!==".."))
        receipt={path,generation:viewGeneration};
    }
    return result;
  }
  async function receive(data:string){
    if(!current() || data.length>1_110_000)return;
    let m;
    try{m=JSON.parse(data);}catch{return;}
    if(m?.instanceId!==instanceId)return;
    if(language.receive(m))return;
    if(m.ended || seen.size>=10000)return revoke();
    const {nonce,method,ts,payload}=m;
    if(typeof nonce!=="string" || !nonce || nonce.length>128 || seen.has(nonce) ||
       typeof method!=="string" || !Number.isFinite(ts) || Math.abs(Date.now()-ts)>30000)return;
    seen.add(nonce);
    if(method==="kax-plugin-bridge.end")return revoke();
    let result;
    try {
      if(!payload || typeof payload!=="object" || Array.isArray(payload))throw Error();
      result=tab.kind==="sync"?await store.sync.call(tab,instanceId,method,payload,current):await library(tab,method,payload);
    }catch{
      result={ok:false,error:{message:"This action is unavailable in "+tab.title+"."}};
    }
    if(current())view?.postMessage(JSON.stringify({instanceId,nonce,type:"kax-plugin-bridge.result",result}));
  }
  cleanup(dispose);
  effect(()=>{if(!current())revoke();});
  void WebView.available().then(ok=>ok && current()?(tab.kind==="sync"?store.syncDocument(tab):store.assetsDocument(tab)):null).then(source=>{
    if(source && current())html.set(studioPage(source,tab,instanceId,language.initial()));
    else revoke();
  },revoke);
  return <View class="flex-1">
    {html()?<WebView class="flex-1" incognito allowNavigation={[]} html={html()} ref={node=>{view=node;}}
      onMessage={e=>void receive(e.data)} onError={revoke}/>:<Text class="p-3 text-sm text-muted-foreground">{problem()||"Loading "+tab.title+"…"}</Text>}
    {tab.kind==="assets" && store.assets.prompt()?.instance===instanceId?<AssetReview store={store} prompt={store.assets.prompt()!}/>:null}
  </View>;
}

const messages:Record<string,string>={
  "源码已同步":"Source synced","私有版本已就绪，本地同步需要处理":"Private version ready. Local sync needs attention.",
  "私有试玩已就绪":"Private playtest ready","同步已取消":"Sync cancelled","同步需要处理":"Sync needs attention",
};
function description(n:SyncNotice){
  if(messages[n.message])return messages[n.message];
  const action=n.message.startsWith("下载")?"Download":"Pull";
  if(n.messageValues){
    const [added,modified,deleted]=n.messageValues;
    return action+" complete: "+added+" added, "+modified+" modified, "+deleted+" deleted";
  }
  return action+" complete. "+(n.message.includes("历史")?"Historical changes unavailable.":"Files already match.");
}

export function SyncNotices(props:{store:KaxStore}){
  const sync=props.store.sync;
  const error=signal("");
  effect(()=>{
    const rows=sync.notices();
    const next=Math.min(...rows.map(n=>n.expiresAt??Infinity));
    if(!Number.isFinite(next))return;
    let timer:ReturnType<typeof setTimeout>;
    const expire=()=>{
      if(Date.now()<next){timer=setTimeout(expire,next-Date.now());return;}
      for(const n of rows)if(n.expiresAt && n.expiresAt<=Date.now())sync.dismiss(n.key);
    };
    timer=setTimeout(expire,Math.max(0,next-Date.now()));
    return ()=>clearTimeout(timer);
  });
  const line=(n:SyncNotice|undefined)=>n?<View testID={n.expiresAt?"sync-toast":"sync-banner"} accessibilityLiveRegion="polite"
    class={"flex-row flex-wrap items-center gap-2 bg-card px-4 py-3 border-border "+
      (n.expiresAt?"absolute bottom-4 right-4 z-50 w-[448px] max-w-[95%] border rounded-lg shadow-md":"border-b")}>
    <Text class="text-sm text-foreground flex-1">{"Gear Zero Sync · "+n.title+": "+description(n)}</Text>
    <Button testID="sync-show" class="px-2 py-1 border border-border rounded hover:bg-accent" onPress={async()=>{
      error.set(await sync.show(n)?"":n.key);
    }}><Text class="text-xs text-foreground">{n.expiresAt?"View result":"View sync"}</Text></Button>
    <Button testID="sync-dismiss" class="px-2 py-1 rounded hover:bg-accent" onPress={()=>{sync.dismiss(n.key);error.set("");}}>
      <Text class="text-xs text-muted-foreground">Dismiss</Text>
    </Button>
    {error()===n.key?<Text role="alert" class="text-xs text-destructive">Return to this project to view its result.</Text>:null}
  </View>:null;
  return <>{line(sync.notices().find(n=>!n.expiresAt))}{line(sync.notices().filter(n=>n.expiresAt && n.expiresAt>Date.now()).at(-1))}</>;
}
