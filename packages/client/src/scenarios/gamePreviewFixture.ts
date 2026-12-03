import { spotFixtureCapture } from "./spotEvidenceFixture.js";
import type { StaticEvidenceHostDeps } from "../plugins/imageEvidenceHost.js";
import type {BuildStatus,Run} from "@cadre/game-preview-plugin/contract";
import {registerGamePreviewBridge} from "../plugins/gamePreviewBridge.js";
import type {GodotNativeApi} from "../plugins/godotPlayNative.js";
import {pluginHostRuntime,setPluginHostRuntime,type PluginHostRuntime} from "../plugins/hostRuntime.js";

/** Real packaged frame/bridge; daemon and native rendering are explicit test doubles. */
export function installGamePreviewFixture(unsupported=false,evidence?:StaticEvidenceHostDeps):void {
  const previous=pluginHostRuntime(),runs=new Map<string,Run>();
  let revision=1,counter=0,paceCounter=0,buildReady=false; const phones=new Map<string,Record<string,unknown>>();
  const measurements=new Map<string,{id:string;state:string;result?:unknown}>();
  const targets={file:"data/pace.json",moments:[{id:"first_lap",name:"First lap",seconds:30,from:"start"},{id:"checkpoint",name:"Round checkpoint",seconds:10,from:"round"},{id:"missing",name:"Finish course",seconds:120,from:"start"}]};
  const calls:{method:string;params:unknown}[]=[],nativeCalls:{method:string;runId:string;visible?:boolean}[]=[];
  const capture=()=>({revision:String(revision).repeat(64),directory:"dist",entry:"index.html",files:3,bytes:18320});
  const descriptor={version:1,schemaRevision:"fixture-1",lastSequence:0,
    sourceValues:undefined as {path:string;version:string}|undefined,
    capabilities:{pause:true,rates:[1,2,4],starts:true,values:true,reset:true,clearRuntimeSaves:true},
    saveScope:{id:"fixture-progress",revision:"scope-1",label:"Temporary sample progress"},
    simulation:{paused:false,rate:1,tick:120,timeMs:2000,seed:123,startId:null as string|null,faulted:false,droppedMs:0},
    starts:[{id:"near-finish",label:"Near the finish"}],
    values:[{id:"speed",label:"Movement speed",kind:"number",value:60,min:0,max:240,step:5}],
    moments:[{id:"first-lap",label:"Reach the finish",targetMs:8000,observedMs:null,source:"game-reported"}],
  };
  const buildId="12345678-1234-4234-8234-123456789abc";
  const builtRunId="22345678-1234-4234-8234-123456789abc";
  const build=(ready=false):BuildStatus=>({id:buildId,state:ready?"ready":"running",output:{text:"<img src=x onerror=alert(1)>\nFixture project output",truncated:false},error:null,exitCode:ready?0:null,capture:ready?{...capture(),revision:"2".repeat(64)}:null});
  const runtime:PluginHostRuntime={
    canWrite:(...scope)=>previous?.canWrite(...scope)??true,
    async call(identity,method,params){
      if(identity.pluginId!=="cadre.game-preview"){if(previous)return previous.call(identity,method,params);throw new Error("No scenario service")}
      calls.push({method,params});const input=params as Record<string,unknown>;
      if(method==="build.prepare")return {ok:true,value:{token:buildId,project:"/games/puzzle-garden",expiresInSeconds:60,plan:{command:"npm run build",script:`node build.mjs ${"--fixture-check ".repeat(120)}END OF FIXTURE BUILD SCRIPT`,executable:"/usr/local/bin/npm",directory:input.directory,entry:input.entry,fingerprint:"a".repeat(64)}}};
      if(method==="build.poll")return {ok:true,value:{build:build(buildReady)}};
      if(method==="build.cancel")return {ok:true,value:{}};
      if(method==="build.finish"){const run:Run={id:builtRunId,state:"running",capture:build(true).capture!,stale:false};runs.set(run.id,run);return {ok:true,value:{run}};}
      if(method==="pace.inspect")return {ok:true,value:{capture:{...capture(),directory:String(input.directory),entry:"project.godot"},targets,profiles:["busy","normal","casual"],capSeconds:600,seed:123}};
      if(method==="pace.start"){const measurement={id:`pace-${++paceCounter}`,state:"measuring"};measurements.set(measurement.id,measurement);return {ok:true,value:{measurement:{...measurement}}};}
      if(method==="pace.poll"||method==="pace.cancel"){
        const measurement=measurements.get(String(input.measurementId));if(!measurement)throw new Error("Unknown fixture measurement");
        measurement.state=method==="pace.cancel"?"cancelled":"completed";
        if(measurement.state==="completed")measurement.result={revision:capture().revision,engineVersion:"4.7.2.stable.official.fixture",seed:123,capSeconds:600,profiles:["busy","normal","casual"].map((profile,index)=>({profile,capped:index===2,frames:36000,moments:targets.moments.map((moment,n)=>({id:moment.id,observedSeconds:n===2?null:n===1?10:[20,30,45][index],verdict:n===2?"unreached":n===1?"met":["early","met","late"][index]}))}))};
        return {ok:true,value:{measurement:{...measurement}}};
      }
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
  let sourceToken:string|undefined;
  registerGamePreviewBridge({native,...(evidence?{evidenceScope:evidence.scopeFor,prepareEvidence:evidence.prepare,phone:{store:evidence.store,scopeFor:evidence.scopeFor}}:{}),start:async(identity)=>{calls.push({method:"fixture.build.start",params:identity});return {build:build(buildReady)};},isLocal:()=>!unsupported,confirmPacing:async(directory,revision)=>{calls.push({method:"fixture.pacing.confirm",params:{directory,revision}});return true;},
    sourcePrepare:async runId=>{
      calls.push({method:"game.source.prepare",params:{runId}});
      if(runs.get(runId)?.stale)throw new Error("Rebuild and reload before saving again");
      sourceToken="12345678-1234-1234-1234-123456789abc";
      return {status:"prepared",path:"data/values.json",version:"a".repeat(64),token:sourceToken,changes:[{id:"motion.speed",before:60,after:descriptor.values[0]!.value}]};
    },
    sourceSave:async(runId,token)=>{
      calls.push({method:"game.source.save",params:{runId,token}});
      if(token!==sourceToken)throw new Error("Preview changed");sourceToken=undefined;
      runs.get(runId)!.stale=true;
      return {status:"saved",path:"data/values.json",version:"b".repeat(64),durable:true,stale:true};
    },
    observe:async()=>({source:"untrusted-game",loaded:true,observation:{schemaVersion:1,contract:"available",gameReady:false,state:{score:12,note:"<img src=x onerror=alert(1)>"}}}),
    capture:async()=>evidence ? spotFixtureCapture() : ({mime:"image/png",width:1,height:1,base64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDxQAAAAASUVORK5CYII="}),
    controls:async(runId)=>{calls.push({method:"game.controls",params:{runId}});return {status:"available",descriptor:structuredClone(descriptor)}},
    control:async(runId,command)=>{
      calls.push({method:"game.control",params:{runId,command}});
      if(command.schemaRevision!==descriptor.schemaRevision)throw new Error("The fixture schema changed");
      if(command.kind==="pause")descriptor.simulation.paused=command.paused as boolean;
      if(command.kind==="rate")descriptor.simulation.rate=command.rate as number;
      if(command.kind==="start")descriptor.simulation.startId=command.startId as string;
      if(command.kind==="setValues")for(const change of command.changes as {id:string;value:number}[])descriptor.values.find(item=>item.id===change.id)!.value=change.value;
      return {status:"applied",descriptor:structuredClone(descriptor)};
    },
  });
  window.__cadreGamePreviewFixture={calls,nativeCalls,completeBuild(){buildReady=true},enableSourceBinding(){descriptor.sourceValues={path:"data/values.json",version:"a".repeat(64)};descriptor.values[0]!.id="motion.speed";},changeSource(){revision++;for(const run of runs.values())run.stale=true}};
}
declare global {interface Window{__cadreGamePreviewFixture?:{calls:readonly{method:string;params:unknown}[];nativeCalls:readonly{method:string;runId:string;visible?:boolean}[];completeBuild():void;enableSourceBinding():void;changeSource():void}}}
