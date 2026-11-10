import {afterEach, describe, expect, it, vi} from "vitest";
import {PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeCallRequest, type PluginBridgeIdentity} from "../workbench/pluginBridge.js";
import {resetPluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime} from "./hostRuntime.js";
import {registerGamePreviewBridge} from "./gamePreviewBridge.js";
import {gamePreviewFrame, registerGamePreviewFrame, resetGamePreviewFrames} from "./gamePreviewNative.js";
import type {GodotNativeApi} from "./godotPlayNative.js";
const identity = {pluginId:"cadre.game-preview",contributionId:"cadre.game-preview.editor",instanceId:"tab-1",machineId:"mac-1",sessionId:"session-1",contextId:"local"};
let counter=0;
const request=(method:string,params:unknown={},scope:PluginBridgeIdentity=identity):PluginBridgeCallRequest=>({type:"cadre-plugin-bridge.call",nonce:`game-${++counter}`,ts:Date.now(),...scope,method,params});
const deferred=<T,>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done});return {resolve,promise}};
const reply=(state="running",id="run-1")=>({ok:true,value:{run:{id,state,capture:{revision:"a".repeat(64),directory:"dist",entry:"index.html",files:1,bytes:120},stale:false}}});
function shown(element:HTMLElement){const rect={x:100,y:50,width:600,height:500,top:50,left:100,right:700,bottom:550,toJSON:()=>({})} as DOMRect;vi.spyOn(element,"getBoundingClientRect").mockReturnValue(rect);vi.spyOn(element,"getClientRects").mockReturnValue([rect] as unknown as DOMRectList)}
function setup(options:{confirmPacing?:(directory:string,revision:string)=>Promise<boolean>;scope?:PluginBridgeIdentity;local?:boolean;write?:()=>boolean;native?:Partial<GodotNativeApi>;observe?:(id:string)=>Promise<unknown>;telemetry?:(id:string)=>Promise<unknown>;controls?:(id:string)=>Promise<unknown>;sourcePrepare?:(id:string)=>Promise<unknown>;sourceSave?:(id:string,token:string)=>Promise<unknown>;recordStart?:(id:string)=>Promise<unknown>;recordStop?:(id:string)=>Promise<unknown>;recordReplay?:(id:string,recording:unknown)=>Promise<unknown>}={}){
  const scope=options.scope??identity;
  const call=vi.fn(async(_scope:unknown,method:string,_params:unknown)=>reply(method==="run.stop"?"stopped":"running"));
  const runtime:PluginHostRuntime={call,canWrite:options.write??(()=>true),upload:async()=>null,download:async()=>({filename:"",mime:"",bytes:new Uint8Array()}),sendInput:()=>false};
  setPluginHostRuntime(runtime);
  const native:GodotNativeApi={supported:()=>true,attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),viewport:vi.fn(async()=>{}),onError:vi.fn(async()=>()=>{}),...options.native};
  const observe=options.observe??vi.fn(async()=>({source:"untrusted-game",state:{score:2}}));
  const telemetry=options.telemetry??vi.fn(async()=>({runId:"run-1",loaded:true,created:true,host:{physicalBytes:123,pressure:"normal",admissionBytes:4*1024**3,stopBytes:6*1024**3},guard:null,renderer:{cpuPercent:null,heapBytes:null,pid:null,supported:false,reason:"WebKit does not expose a stable per-view renderer identity"}}));
  const capture=vi.fn(async()=>({source:"untrusted-game",mime:"image/png",width:32,height:32,base64:"iVBORw0KGgo="}));
  const input=vi.fn(async()=>({supported:true,delivered:1,trusted:false}));
  const controls=options.controls??vi.fn(async()=>({status:"available",descriptor:{schemaRevision:"schema-1"}}));
  const control=vi.fn(async()=>({status:"applied"}));
  const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);shown(pane);shown(iframe);
  const frame=registerGamePreviewFrame(iframe,pane,scope)!;
  const dispose=registerGamePreviewBridge({isLocal:()=>options.local!==false,native,observe,telemetry,capture,input,controls,control,sourcePrepare:options.sourcePrepare,sourceSave:options.sourceSave,recordStart:options.recordStart,recordStop:options.recordStop,recordReplay:options.recordReplay,confirmPacing:options.confirmPacing});
  const session=new PluginBridgeSession(scope,options.write??(()=>true));
  const handle=(method:string,params:unknown={})=>session.handle(request(method,params,scope));
  frame.setHint({x:0,y:100,width:600,height:350,visible:true});
  return {frame,session,handle,native,observe,telemetry,capture,input,controls,control,call,runtime,dispose};
}
afterEach(()=>{resetGamePreviewFrames();resetPluginBridgeMethods();resetPluginHostRuntime();document.body.replaceChildren();vi.restoreAllMocks()});
describe("Game Preview host custody",()=>{
  it("returns stopped status and the native failure so the same tab can restart",async()=>{
    const {handle,frame,call}=setup({native:{attach:vi.fn(async()=>{throw new Error("Native attachment failed")})}});
    await handle("run.start",{directory:"dist",entry:"index.html"});
    await vi.waitFor(()=>expect(frame.failure).toBe("Native attachment failed"));
    call.mockResolvedValueOnce(reply("stopped"));
    expect(await handle("run.poll",{runId:"run-1"})).toMatchObject({result:{ok:true,value:{run:{state:"stopped"},native:"detached",nativeError:"Native attachment failed"}}});
    call.mockResolvedValueOnce(reply("stopped"));
    expect(await handle("run.stop",{runId:"run-1"})).toMatchObject({result:{ok:true,value:{run:{state:"stopped"}}}});
  });
  it("starts only the verified context and clips the native viewport to its own stage",async()=>{
    const {handle,native,call,frame}=setup();
    const answer=await handle("run.start",{directory:"dist",entry:"index.html"});
    expect(answer).toMatchObject({result:{ok:true,value:{native:"attaching"}}});
    expect(call).toHaveBeenCalledWith(identity,"run.start",{directory:"dist",entry:"index.html"});
    await vi.waitFor(()=>expect(native.attach).toHaveBeenCalledWith({machineId:"mac-1",sessionId:"session-1",instanceId:"tab-1",runId:"run-1"}));
    expect(frame.captureBinding).toMatchObject({runId:"run-1",revision:"a".repeat(64),directory:"dist",entry:"index.html"});
    await handle("host.viewport",{runId:"run-1",viewport:{x:-100,y:-100,width:10000,height:10000,visible:true}});
    await vi.waitFor(()=>expect(native.viewport).toHaveBeenLastCalledWith("run-1",{x:100,y:50,width:600,height:500,visible:true}));
    expect(await handle("run.poll",{runId:"another"})).toMatchObject({type:"cadre-plugin-bridge.error"});
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("rejects a start that does not return a safe captured revision",async()=>{
    const {handle,call,native}=setup();
    call.mockResolvedValueOnce({ok:true,value:{run:{id:"run-1",state:"running",capture:null,stale:false}}} as unknown as Awaited<ReturnType<typeof call>>);
    expect(await handle("run.start",{directory:"dist",entry:"index.html"})).toMatchObject({type:"cadre-plugin-bridge.error"});
    expect(call).toHaveBeenLastCalledWith(identity,"run.stop",{runId:"run-1"});
    expect(native.attach).not.toHaveBeenCalled();
  });
  it("stops when a later poll changes the captured revision",async()=>{
    const {handle,call,frame}=setup();
    await handle("run.start",{directory:"dist",entry:"index.html"});
    const changed=reply();
    changed.value.run.capture.revision="b".repeat(64);
    call.mockResolvedValueOnce(changed);
    expect(await handle("run.poll",{runId:"run-1"})).toMatchObject({type:"cadre-plugin-bridge.error"});
    expect(frame.nativeActive).toBe(false);
  });
  it("rejects frame-chosen scope, raw native APIs, and invalid input before dispatch",async()=>{
    const {handle,call,input}=setup();
    for(const [method,params] of [
      ["run.start",{directory:"dist",entry:"index.html",url:"http://attacker"}],
      ["run.attach",{runId:"run-1"}], ["run.renew",{runId:"run-1"}], ["game.eval",{script:"secret()"}],
      ["game.input",{runId:"run-1",actions:[{kind:"key",key:"x');secret()",pressed:true}]}],
      ["host.viewport",{viewport:{x:0,y:0,width:-1,height:30,visible:true}}],
    ] as const) expect(await handle(method,params)).toMatchObject({type:"cadre-plugin-bridge.error"});
    expect(call).not.toHaveBeenCalled();expect(input).not.toHaveBeenCalled();
  });
  it.each([{local:false},{write:()=>false}])("refuses a remote or read-only start: %j",async options=>{
    const {handle,call,native}=setup(options);await handle("run.start",{directory:"dist",entry:"index.html"});expect(call).not.toHaveBeenCalled();expect(native.attach).not.toHaveBeenCalled();
  });
  it("rejects concurrent starts and stops the delayed result when ownership is lost",async()=>{
    let allowed=true;const {handle,call,native}=setup({write:()=>allowed});const pending=deferred<ReturnType<typeof reply>>();call.mockImplementationOnce(()=>pending.promise);
    const first=handle("run.start",{directory:"dist",entry:"index.html"});
    expect(await handle("run.start",{directory:"other",entry:"index.html"})).toMatchObject({type:"cadre-plugin-bridge.error"});
    allowed=false;pending.resolve(reply());await first;
    expect(native.attach).not.toHaveBeenCalled();expect(call).toHaveBeenLastCalledWith(identity,"run.stop",{runId:"run-1"});
  });
  it("stops delayed starts after bridge teardown or runtime replacement",async()=>{
    const {handle,call,native,runtime}=setup();const pending=deferred<ReturnType<typeof reply>>();call.mockImplementationOnce(()=>pending.promise);
    const first=handle("run.start",{directory:"dist",entry:"index.html"});setPluginHostRuntime({...runtime});pending.resolve(reply());await first;
    expect(native.attach).not.toHaveBeenCalled();expect(call).toHaveBeenLastCalledWith(identity,"run.stop",{runId:"run-1"});
  });
  it.each(["tab", "tab-return", "document", "document-return", "pagehide"])("stops delayed starts after visibility changes: %s",async change=>{
    const {handle,call,native,frame}=setup();const pending=deferred<ReturnType<typeof reply>>();call.mockImplementationOnce(()=>pending.promise);
    const first=handle("run.start",{directory:"dist",entry:"index.html"});
    if(change.startsWith("tab")){frame.setVisible(false);if(change.endsWith("return"))frame.setVisible(true);}
    else if(change.startsWith("document")){
      const visibility=vi.spyOn(document,"visibilityState","get").mockReturnValue("hidden");document.dispatchEvent(new Event("visibilitychange"));
      if(change.endsWith("return")){visibility.mockReturnValue("visible");document.dispatchEvent(new Event("visibilitychange"));}
    } else window.dispatchEvent(new Event("pagehide"));
    pending.resolve(reply());expect(await first).toMatchObject({type:"cadre-plugin-bridge.error"});
    expect(native.attach).not.toHaveBeenCalled();expect(call).toHaveBeenLastCalledWith(identity,"run.stop",{runId:"run-1"});
  });
  it("stops unobserved tabs and detaches an attachment that finishes after tab close",async()=>{
    const pending=deferred<void>();const {handle,native,frame,call}=setup({native:{attach:vi.fn(()=>pending.promise)}});
    await handle("run.start",{directory:"dist",entry:"index.html"});await vi.waitFor(()=>expect(native.attach).toHaveBeenCalled());
    frame.setVisible(false);pending.resolve();await vi.waitFor(()=>expect(native.detach).toHaveBeenCalledTimes(2));
    expect(call).toHaveBeenLastCalledWith(identity,"run.stop",{runId:"run-1"});expect(native.viewport).not.toHaveBeenCalled();
  });
  it("binds observations, snapshot and validated contract input to the attached run",async()=>{
    const {handle,frame,observe,capture,input}=setup();await handle("run.start",{directory:"dist",entry:"index.html"});await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
    await handle("game.observe",{runId:"run-1"});
    const shot = await handle("game.capture",{runId:"run-1"});
    expect(shot).toMatchObject({result:{mime:"image/png",source:"untrusted-game",width:32,height:32}});
    expect((shot as {result:{bytes:ArrayBuffer}}).result.bytes.byteLength).toBe(8);
    const actions=[{kind:"pointer",phase:"down",x:0.2,y:0.8,button:0}];await handle("game.input",{runId:"run-1",actions});
    expect(observe).toHaveBeenCalledWith("run-1");expect(capture).toHaveBeenCalledWith("run-1");expect(input).toHaveBeenCalledWith("run-1",actions);
    expect(await handle("game.capture",{runId:"another"})).toMatchObject({type:"cadre-plugin-bridge.error"});expect(capture).toHaveBeenCalledTimes(1);
  });
  it("binds bounded native resource telemetry to the attached run",async()=>{
    const {handle,frame,telemetry}=setup();
    await handle("run.start",{directory:"dist",entry:"index.html"});
    await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
    const answer=await handle("game.telemetry",{runId:"run-1"});
    expect(answer).toMatchObject({result:{runId:"run-1",host:{pressure:"normal"},renderer:{supported:false,cpuPercent:null,heapBytes:null,pid:null}}});
    expect(telemetry).toHaveBeenCalledWith("run-1");
    expect(await handle("game.telemetry",{runId:"another"})).toMatchObject({type:"cadre-plugin-bridge.error"});
    expect(telemetry).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed telemetry instead of publishing an untrusted resource claim",async()=>{
    const {handle,frame}=setup({telemetry:async()=>({runId:"run-1",host:{physicalBytes:"huge"},renderer:{supported:true}})});
    await handle("run.start",{directory:"dist",entry:"index.html"});
    await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
    expect(await handle("game.telemetry",{runId:"run-1"})).toMatchObject({type:"cadre-plugin-bridge.error"});
  });
  it("rejects a delayed game result after permission loss",async()=>{
    let allowed=true;const pending=deferred<unknown>();const {handle,frame}=setup({write:()=>allowed,observe:()=>pending.promise});await handle("run.start",{directory:"dist",entry:"index.html"});await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
    const observation=handle("game.observe",{runId:"run-1"});allowed=false;pending.resolve({state:"private old run"});
    expect(await observation).toMatchObject({type:"cadre-plugin-bridge.error"});
  });
  it("does not resolve the same tab identifier through another machine, project or connection",()=>{
    const scope={...identity,sessionId:undefined,workspacePath:"/games/forest"};const {frame}=setup({scope});expect(gamePreviewFrame(scope)).toBe(frame);
    for(const changed of [{machineId:"other"},{workspacePath:"/games/other"},{contextId:"other"}])expect(gamePreviewFrame({...scope,...changed})).toBeUndefined();
  });
});

it("Live controls bind the attached frame and reject frame-chosen sequences, code and malformed commands",async()=>{
  const {handle,frame,controls,control}=setup();
  await handle("run.start",{directory:"dist",entry:"index.html"});await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
  await handle("game.controls",{runId:"run-1"});expect(controls).toHaveBeenCalledWith("run-1");
  const commands=[{kind:"pause",schemaRevision:"schema-1",paused:true},{kind:"rate",schemaRevision:"schema-1",rate:4},{kind:"start",schemaRevision:"schema-1",startId:"finish",seed:42},{kind:"reset",schemaRevision:"schema-1",seed:42,clearRuntimeSaves:true,saveScope:{id:"sample",revision:"v1"}},{kind:"setValues",schemaRevision:"schema-1",changes:[{id:"speed",value:2.5}]}];
  for(const command of commands){await handle("game.control",{runId:"run-1",command});expect(control).toHaveBeenLastCalledWith("run-1",command);}
  for(const command of [{...commands[0],sequence:1},{...commands[0],commandId:"frame-chosen"},{...commands[0],script:"attack()"},{...commands[0],schemaRevision:"bad/revision"},{...commands[1],rate:8},{...commands[2],seed:-1},{...commands[3],saveScope:undefined},{...commands[3],saveScope:{id:"sample",revision:"v1",all:true}},{...commands[4],changes:[{id:"speed",value:Infinity}]},{...commands[4],changes:[{id:"speed",value:2},{id:"speed",value:3}]}])expect(await handle("game.control",{runId:"run-1",command})).toMatchObject({type:"cadre-plugin-bridge.error"});
  expect(await handle("game.control",{runId:"another",command:commands[0]})).toMatchObject({type:"cadre-plugin-bridge.error"});
  expect(control).toHaveBeenCalledTimes(5);
});
it("late controls cannot publish after the native tab is hidden",async()=>{
  const pending=deferred<unknown>();const {handle,frame}=setup({controls:()=>pending.promise});
  await handle("run.start",{directory:"dist",entry:"index.html"});await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
  const answer=handle("game.controls",{runId:"run-1"});frame.setVisible(false);pending.resolve({status:"available",descriptor:{private:"old game"}});
  expect(await answer).toMatchObject({type:"cadre-plugin-bridge.error"});
});

it("records and replays only a bounded tape for the attached run",async()=>{
  const recording={schemaVersion:1,durationMs:20,complete:true,events:[{kind:"key",atMs:1,key:"ArrowLeft",pressed:true}]};
  const recordStart=vi.fn(async()=>({started:true})),recordStop=vi.fn(async()=>({status:"recorded",recording})),recordReplay=vi.fn(async()=>({status:"replayed",delivered:1,trusted:false}));
  const {handle,frame}=setup({recordStart,recordStop,recordReplay});await handle("run.start",{directory:"dist",entry:"index.html"});await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
  await handle("game.record.start",{runId:"run-1"});await handle("game.record.stop",{runId:"run-1"});await handle("game.record.replay",{runId:"run-1",recording});
  expect(recordStart).toHaveBeenCalledWith("run-1");expect(recordStop).toHaveBeenCalledWith("run-1");expect(recordReplay).toHaveBeenCalledWith("run-1",recording);
  expect(await handle("game.record.replay",{runId:"run-1",recording:{...recording,durationMs:20_001}})).toMatchObject({type:"cadre-plugin-bridge.error"});
  expect(recordReplay).toHaveBeenCalledTimes(1);
});

it("source bridge accepts only the attached run and opaque preview token",async()=>{
  const sourcePrepare=vi.fn(async()=>({status:"prepared"})),sourceSave=vi.fn(async()=>({status:"saved"}));
  const {handle,frame}=setup({sourcePrepare,sourceSave});
  expect(await handle("game.source.prepare",{runId:"run-1"})).toMatchObject({type:"cadre-plugin-bridge.error"});
  await handle("run.start",{directory:"dist",entry:"index.html"});await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
  const token="12345678-1234-1234-1234-123456789abc";
  await handle("game.source.prepare",{runId:"run-1"});expect(sourcePrepare).toHaveBeenCalledWith("run-1");
  await handle("game.source.save",{runId:"run-1",token});expect(sourceSave).toHaveBeenCalledWith("run-1",token);
  for(const params of [{runId:"other",token},{runId:"run-1",token:"bad"},{runId:"run-1",token,snapshot:{}},{runId:"run-1",token,path:"/secret"}])expect(await handle("game.source.save",params)).toMatchObject({type:"cadre-plugin-bridge.error"});
  expect(sourceSave).toHaveBeenCalledTimes(1);
});
it("source replies cannot publish after native visibility is lost",async()=>{
  const pending=deferred<unknown>();const {handle,frame}=setup({sourcePrepare:()=>pending.promise});
  await handle("run.start",{directory:"dist",entry:"index.html"});await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
  const answer=handle("game.source.prepare",{runId:"run-1"});frame.setVisible(false);pending.resolve({private:"old source"});
  expect(await answer).toMatchObject({type:"cadre-plugin-bridge.error"});
});

describe("Godot pacing owner confirmation",()=>{
  const inspected={directory:"game",revision:"a".repeat(64)};
  const measurement={ok:true,value:{measurement:{id:"pace-1",state:"measuring"}}};
  it("reads targets without running code and requires confirmation for every start",async()=>{
    const confirm=vi.fn(async()=>false);const {handle,call}=setup({confirmPacing:confirm});
    await handle("pace.inspect",{directory:"game"});expect(confirm).not.toHaveBeenCalled();expect(call).toHaveBeenCalledWith(identity,"pace.inspect",{directory:"game"});call.mockClear();
    expect(await handle("pace.start",inspected)).toMatchObject({type:"cadre-plugin-bridge.error"});expect(confirm).toHaveBeenCalledWith("game",inspected.revision);expect(call).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);call.mockResolvedValueOnce(measurement as never);expect(await handle("pace.start",inspected)).toMatchObject({result:measurement});
    expect(await handle("pace.poll",{measurementId:"another"})).toMatchObject({type:"cadre-plugin-bridge.error"});
    call.mockResolvedValueOnce(measurement as never);await handle("pace.poll",{measurementId:"pace-1"});expect(call).toHaveBeenLastCalledWith(identity,"pace.poll",{measurementId:"pace-1"});
  });
  it("refuses stale dialog authority and concurrent confirmations",async()=>{
    let allowed=true;const pending=deferred<boolean>();const {handle,call}=setup({write:()=>allowed,confirmPacing:()=>pending.promise});
    const first=handle("pace.start",inspected);expect(await handle("pace.start",inspected)).toMatchObject({type:"cadre-plugin-bridge.error"});allowed=false;pending.resolve(true);await first;expect(call).not.toHaveBeenCalled();
  });
  it("cancels a start answered after session disposal and rejects execution parameter smuggling",async()=>{
    const pending=deferred<never>();const {handle,session,call}=setup({confirmPacing:async()=>true});
    expect(await handle("pace.start",{...inspected,command:"evil"})).toMatchObject({type:"cadre-plugin-bridge.error"});expect(call).not.toHaveBeenCalled();
    call.mockImplementationOnce(()=>pending.promise);const started=handle("pace.start",inspected);await vi.waitFor(()=>expect(call).toHaveBeenCalledTimes(1));session.dispose();pending.resolve(measurement as never);await started;expect(call).toHaveBeenLastCalledWith(identity,"pace.cancel",{measurementId:"pace-1"});
  });
});

it("late pacing polls cannot resurrect cancellation or overwrite a replacement",async()=>{
  const {handle,call}=setup({confirmPacing:async()=>true});
  const first={ok:true,value:{measurement:{id:"pace-old",state:"measuring"}}},next={ok:true,value:{measurement:{id:"pace-new",state:"measuring"}}};
  call.mockResolvedValueOnce(first as never);await handle("pace.start",{directory:".",revision:"a".repeat(64)});
  const pending=deferred<never>();call.mockImplementationOnce(()=>pending.promise);const poll=handle("pace.poll",{measurementId:"pace-old"});
  call.mockResolvedValueOnce(first as never);await handle("pace.cancel",{measurementId:"pace-old"});
  call.mockResolvedValueOnce(next as never);expect(await handle("pace.start",{directory:".",revision:"a".repeat(64)})).toMatchObject({result:next});
  pending.resolve(first as never);expect(await poll).toMatchObject({type:"cadre-plugin-bridge.error"});
  call.mockResolvedValueOnce(next as never);expect(await handle("pace.poll",{measurementId:"pace-new"})).toMatchObject({result:next});
});
it.each(["throw","refuse"])("pacing poll %s releases and cancels its exact job so another run can start",async failure=>{
  const {handle,call}=setup({confirmPacing:async()=>true});const measurement={ok:true,value:{measurement:{id:"pace-1",state:"measuring"}}};
  call.mockResolvedValueOnce(measurement as never);await handle("pace.start",{directory:".",revision:"a".repeat(64)});
  if(failure==="throw")call.mockRejectedValueOnce(new Error("lost poll"));else call.mockResolvedValueOnce({ok:false,error:{code:"PREVIEW_BUSY",message:"Busy"}} as never);
  await handle("pace.poll",{measurementId:"pace-1"});expect(call).toHaveBeenLastCalledWith(identity,"pace.cancel",{measurementId:"pace-1"});
  call.mockResolvedValueOnce(measurement as never);expect(await handle("pace.start",{directory:".",revision:"a".repeat(64)})).toMatchObject({result:measurement});
});
it("a terminal pacing poll fences older in-flight measuring responses",async()=>{
  const {handle,call}=setup({confirmPacing:async()=>true});
  const first={ok:true,value:{measurement:{id:"pace-old",state:"measuring"}}};
  call.mockResolvedValueOnce(first as never);await handle("pace.start",{directory:".",revision:"a".repeat(64)});
  const pending=deferred<never>();call.mockImplementationOnce(()=>pending.promise);const older=handle("pace.poll",{measurementId:"pace-old"});
  call.mockResolvedValueOnce({ok:true,value:{measurement:{id:"pace-old",state:"completed"}}} as never);await handle("pace.poll",{measurementId:"pace-old"});
  pending.resolve(first as never);expect(await older).toMatchObject({type:"cadre-plugin-bridge.error"});
  const next={ok:true,value:{measurement:{id:"pace-new",state:"measuring"}}};call.mockResolvedValueOnce(next as never);
  expect(await handle("pace.start",{directory:".",revision:"a".repeat(64)})).toMatchObject({result:next});
});
it("does not execute a confirmation answered after its deadline",async()=>{
  const pending=deferred<boolean>();const clock=vi.spyOn(Date,"now").mockReturnValue(1000);
  try{const {handle,call}=setup({confirmPacing:()=>pending.promise});const started=handle("pace.start",{directory:".",revision:"a".repeat(64)});clock.mockReturnValue(91001);pending.resolve(true);await started;expect(call).not.toHaveBeenCalled();}
  finally{clock.mockRestore();}
});
