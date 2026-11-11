import { spotFixtureCapture } from "./spotEvidenceFixture.js";
import type { StaticEvidenceHostDeps } from "../plugins/imageEvidenceHost.js";
import type {Run} from "@cadre/game-preview-plugin/contract";
import {registerGamePreviewBridge} from "../plugins/gamePreviewBridge.js";
import type {GodotNativeApi} from "../plugins/godotPlayNative.js";
import {pluginHostRuntime,setPluginHostRuntime,type PluginHostRuntime} from "../plugins/hostRuntime.js";

/** Real packaged frame/bridge; daemon and native rendering are explicit test doubles. */
export function installGamePreviewFixture(unsupported=false,evidence?:StaticEvidenceHostDeps):void {
  const previous=pluginHostRuntime(),runs=new Map<string,Run>();
  let revision=1,counter=0;const phones=new Map<string,Record<string,unknown>>();
  const calls:{method:string;params:unknown}[]=[],nativeCalls:{method:string;runId:string;visible?:boolean}[]=[];
  const capture=()=>({revision:String(revision).repeat(64),directory:"dist",entry:"index.html",files:3,bytes:18320});
  const runtime:PluginHostRuntime={
    canWrite:(...scope)=>previous?.canWrite(...scope)??true,
    async call(identity,method,params){
      if(identity.pluginId!=="cadre.game-preview"){if(previous)return previous.call(identity,method,params);throw new Error("No scenario service")}
      calls.push({method,params});const input=params as Record<string,unknown>;
      if(method==="inspect")return {ok:true,value:{capture:capture()}};
      if(method==="run.start"){const run:Run={id:`preview-${++counter}`,state:"running",capture:capture(),stale:false};runs.set(run.id,run);return {ok:true,value:{run:{...run}}}}
      const run=runs.get(input.runId as string);if(!run)return {ok:false,error:{code:"MISSING",message:"Unknown fixture run"}};
      if(method==="run.stop")run.state="stopped";
      if(method.startsWith("phone.")){
        if(method==="phone.start")phones.set(run.id,{state:"running",url:"http://192.168.1.2:1234/"+"a".repeat(32)+"/__cadre_phone/",qrSvg:'<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="white"/><text x="12" y="120">Explicit fixture QR</text></svg>',expiresAt:Math.floor(Date.now()/1000)+1800,measurement:"browser-reported; unverified device identity; no heat or battery measurement",phones:[{state:"connected",sample:{id:"00000000-0000-4000-8000-000000000001",sequence:1,elapsedMs:2000,frames:118,slowFrames:1,maxFrameMs:55,visible:true,closed:false,width:390,height:844,userAgent:"Explicit phone fixture",errors:["<img src=x onerror=alert(1)>"]}}]});
        const phone=phones.get(run.id);if(method==="phone.stop"&&phone)phone.state="stopped";
        return {ok:true,value:{capture:run.capture,phone:phone?{...phone}:undefined}};
      }
      return {ok:true,value:{run:{...run}}};
    },
    async upload(...args){if(previous)return previous.upload(...args);throw new Error("No fixture uploads")},
    async download(...args){if(previous)return previous.download(...args);throw new Error("No fixture downloads")},
    sendInput:(...args)=>previous?.sendInput(...args)??false,
  };
  setPluginHostRuntime(runtime);
  const native:GodotNativeApi={supported:()=>!unsupported,
    async attach(identity){nativeCalls.push({method:"attach",runId:identity.runId})},
    async viewport(runId,rect){nativeCalls.push({method:"viewport",runId,visible:rect.visible})},
    async detach(runId){nativeCalls.push({method:"detach",runId})},async onError(){return ()=>{}},
  };
  registerGamePreviewBridge({native,...(evidence?{evidenceScope:evidence.scopeFor,prepareEvidence:evidence.prepare,phone:{store:evidence.store,scopeFor:evidence.scopeFor}}:{}),isLocal:()=>!unsupported,
    observe:async()=>({source:"untrusted-game",loaded:true,observation:{schemaVersion:1,contract:"available",gameReady:false,state:{score:12,note:"<img src=x onerror=alert(1)>"}}}),
    capture:async()=>evidence ? spotFixtureCapture() : ({mime:"image/png",width:1,height:1,base64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDxQAAAAASUVORK5CYII="}),
  });
  window.__cadreGamePreviewFixture={calls,nativeCalls,changeSource(){revision++;for(const run of runs.values())run.stale=true},completeBuild(){calls.push({method:"fixture.build.start",params:{}})},enableSourceBinding(){calls.push({method:"game.source.enable",params:{}})}};
}
declare global {interface Window{__cadreGamePreviewFixture?:{calls:readonly{method:string;params:unknown}[];nativeCalls:readonly{method:string;runId:string;visible?:boolean}[];changeSource():void;completeBuild():void;enableSourceBinding():void}}}
