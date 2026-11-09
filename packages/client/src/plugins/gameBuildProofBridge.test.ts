import {afterEach,expect,it,vi} from "vitest";
import {webcrypto} from "node:crypto";
import {PluginBridgeSession,resetPluginBridgeMethods,type PluginBridgeCallRequest,type PluginBridgeIdentity} from "../workbench/pluginBridge.js";
import {registerGamePreviewBridge} from "./gamePreviewBridge.js";
import {registerGameBuildProofBridge} from "./gameBuildProofBridge.js";
import {resetPluginHostRuntime,setPluginHostRuntime,type PluginHostRuntime} from "./hostRuntime.js";
import {registerGamePreviewFrame,resetGamePreviewFrames} from "./gamePreviewNative.js";
import type {GodotNativeApi} from "./godotPlayNative.js";
import {id,frameId,png,digest,judgment} from "../../../../plugins/game-build/proof-fixture.js";
const quoteHash=judgment().promptSha256;
const identity={pluginId:"cadre.game-build",contributionId:"cadre.game-build.execution-editor",instanceId:"build",machineId:"mac",workspacePath:"/game",contextId:"local"};
const preview={...identity,pluginId:"cadre.game-preview",contributionId:"cadre.game-preview.editor",instanceId:"preview"};
let nonce=0;
const disposers: (() => void)[] = [];
const req=(method:string,params:unknown,scope:PluginBridgeIdentity=identity):PluginBridgeCallRequest=>({type:"cadre-plugin-bridge.call",...scope,nonce:`proof-${++nonce}`,ts:Date.now(),method,params});
const result=(raw:unknown)=>{const value=raw as {result:{bytes:ArrayBuffer}};return JSON.parse(new TextDecoder().decode(value.result.bytes));};
function setup(options:{allowed?:boolean;changedImage?:boolean;wrongReceipt?:boolean}={}) {
 vi.stubGlobal("crypto",webcrypto);vi.stubGlobal("ResizeObserver",class {observe(){} disconnect(){}}); let writable=true,authority="owner/project";const watchers=new Set<()=>void>(), deniedSessions=new Set<string>();
 const quote={...judgment(),state:"quoted",appraisal:null,rawReply:"",rawReplySha256:"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"};
const handoff={runId:id,receiptId:id,artifactId:id,gitCommit:"a".repeat(40),sourceSha256:"b".repeat(64),workspacePath:"/game",sessionId:null};
 const call=vi.fn(async(_identity:unknown,method:string,_params?:unknown):Promise<{ok:boolean;value:Record<string,unknown>}> =>({ok:true,value:method==="run.read"?{id,revision:1,judgments:[quote]}:method==="proof.frame"?{receiptId:id,frameId,sha256:options.changedImage?"0".repeat(64):digest,png}:method==="proof.play"?handoff:method==="run.receipt"?{run:{id:frameId,receiptId:options.wrongReceipt?frameId:id,state:"running",capture:{revision:handoff.sourceSha256,directory:"/private/dist",entry:"index.html",files:1,bytes:20}}}:{id,revision:2}}));
 const open=vi.fn(async()=>{}),confirm=vi.fn<Parameters<typeof import("./pluginConfirm.js").confirmPluginAction>,Promise<boolean>>(async()=>options.allowed!==false);
 const runtime:PluginHostRuntime={call,buildProofScope:()=>authority,canWrite:(_machine,session)=>writable && !deniedSessions.has(session ?? ""),currentContextId:()=>"local",openBuildProofPlayer:open,upload:async()=>null,download:async()=>({filename:"",mime:"",bytes:new Uint8Array()}),sendInput:()=>false,pluginConfirmationsOff:()=>true,onAnchorStateChanged:listener=>{watchers.add(listener);return()=>watchers.delete(listener);}};setPluginHostRuntime(runtime);
 const native:GodotNativeApi={supported:()=>true,attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),viewport:vi.fn(async()=>{}),onError:vi.fn(async()=>()=>{})};
 disposers.push(registerGameBuildProofBridge({confirm,native}));const session=new PluginBridgeSession(identity,()=>writable);
 const handle=(method:string,params:unknown)=>session.handle(req(method,params));return {call,open,confirm,runtime,native,session,handle,changeSession:(session:string,allowed:boolean)=>{if(allowed)deniedSessions.delete(session);else deniedSessions.add(session);watchers.forEach(listener=>listener());},changeAuthority:(next:string)=>{authority=next;watchers.forEach(listener=>listener());},revoke:()=>{writable=false;watchers.forEach(listener=>listener());},restore:()=>{writable=true;watchers.forEach(listener=>listener());}};
}
afterEach(()=>{disposers.splice(0).forEach(dispose=>dispose());resetGamePreviewFrames();resetPluginBridgeMethods();resetPluginHostRuntime();document.body.replaceChildren();vi.restoreAllMocks();vi.unstubAllGlobals();});
it("requires the exact two PNGs and one nonreusable host gesture even when generic confirmations are disabled",async()=>{const {handle,call,confirm}=setup();expect((await handle("judge.start",{id,revision:1,judgeId:id,promptSha256:quoteHash}))?.type).toBe("cadre-plugin-bridge.result");expect(confirm).toHaveBeenCalledOnce();expect(confirm.mock.calls[0][0]).toMatchObject({effect:"gesture",method:"judge.start"});expect(confirm.mock.calls[0][1]).toMatchObject({vision:{images:[{label:"Exact target image",png},{label:"Exact build image",png}]}});expect(call).toHaveBeenLastCalledWith(identity,"judge.start",{id,revision:1,judgeId:id,promptSha256:quoteHash,confirmation:"I accept this exact paid vision appraisal"});});
it.each([{allowed:false},{changedImage:true}])("does not start a paid turn after denial or corrupt images: %j",async options=>{const {handle,call}=setup(options);expect((await handle("judge.start",{id,revision:1,judgeId:id,promptSha256:quoteHash}))?.type).toBe("cadre-plugin-bridge.error");expect(call.mock.calls.some(c=>c[1]==="judge.start")).toBe(false);});
it("does not publish a delayed consent after the local owner loses access",async()=>{const {handle,call,confirm,revoke}=setup();confirm.mockImplementationOnce(async()=>{revoke();return true;});await handle("judge.start",{id,revision:1,judgeId:id,promptSha256:quoteHash});expect(call.mock.calls.some(c=>c[1]==="judge.start")).toBe(false);});
 it("keeps selection empty until an exact native receipt is attached and clears it on detach",async()=>{const {handle,call,open,native}=setup();const handoffResult=await handle("proof.play",{id,receiptId:id});expect(result(handoffResult).value.state).toBe("requested");expect(JSON.stringify(result(handoffResult))).not.toContain("http:");expect(open).toHaveBeenCalledOnce();expect(result(await handle("proof.selection",{id})).value).toBeNull();const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);for(const el of [pane,iframe]){const rect={x:0,y:0,width:600,height:400,top:0,left:0,right:600,bottom:400,toJSON:()=>({})} as DOMRect;vi.spyOn(el,"getBoundingClientRect").mockReturnValue(rect);vi.spyOn(el,"getClientRects").mockReturnValue([rect] as unknown as DOMRectList);}const frame=registerGamePreviewFrame(iframe,pane,preview)!;frame.setHint({x:0,y:0,width:600,height:400,visible:true});const player=new PluginBridgeSession(preview,()=>true);const answer=await player.handle(req("host.receipt.play",{},preview));expect(answer).toMatchObject({result:{ok:true,value:{run:{receiptId:id}}}});await vi.waitFor(()=>expect(native.attach).toHaveBeenCalled());expect(frame.captureBinding).toMatchObject({runId:frameId,revision:"b".repeat(64),directory:"/private/dist",entry:"index.html"});expect(result(await handle("proof.selection",{id})).value).toMatchObject({state:"playing",receiptId:id,nativeRunId:frameId});expect(call).toHaveBeenCalledWith(preview,"run.receipt",{receiptId:id});frame.stopAndDetach();expect(result(await handle("proof.selection",{id})).value).toBeNull();player.dispose();});
it("keeps an authorized native attachment alive when selection is polled before attach completes",async()=>{
 const {handle,native}=setup();let finish!:()=>void;const attaching=new Promise<void>(resolve=>{finish=resolve;});vi.mocked(native.attach).mockImplementationOnce(()=>attaching);
 await handle("proof.play",{id,receiptId:id});const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!;
 const player=new PluginBridgeSession(preview,()=>true);await player.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(native.attach).toHaveBeenCalledOnce());
 expect(frame.nativeActive).toBe(true);expect(frame.nativeAttached).toBe(false);expect(result(await handle("proof.selection",{id})).value).toBeNull();
 finish();await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));expect(result(await handle("proof.selection",{id})).value).toMatchObject({state:"playing",nativeRunId:frameId});expect(frame.nativeActive).toBe(true);player.dispose();
});
it("stops a displaced player whose native attachment is still pending",async()=>{
 const {handle,call,native,revoke}=setup();let finish!:()=>void;const attaching=new Promise<void>(resolve=>{finish=resolve;});vi.mocked(native.attach).mockImplementationOnce(()=>attaching);
 const mount=(scope:PluginBridgeIdentity)=>{const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);return registerGamePreviewFrame(iframe,pane,scope)!;};
 await handle("proof.play",{id,receiptId:id});const first=mount(preview),firstPlayer=new PluginBridgeSession(preview,()=>true);await firstPlayer.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(native.attach).toHaveBeenCalledOnce());
 const original=call.getMockImplementation()!,otherRun="cccccccc-cccc-4ccc-8ccc-cccccccccccc";call.mockImplementation(async(...args)=>{const answer=await original(...args);if(args[1]==="proof.play")return {...answer,value:{...answer.value,sessionId:frameId}};if(args[1]==="run.receipt")return {...answer,value:{run:{...(answer.value.run as object),id:otherRun}}};return answer;});
 await handle("proof.play",{id,receiptId:id});const target={...preview,instanceId:"replacement-preview",sessionId:frameId},second=mount(target),secondPlayer=new PluginBridgeSession(target,()=>true);await secondPlayer.handle(req("host.receipt.play",{},target));
 expect(first.nativeActive).toBe(false);expect(call).toHaveBeenCalledWith(preview,"run.stop",{runId:frameId});finish();await vi.waitFor(()=>expect(native.detach).toHaveBeenCalledWith(frameId));await vi.waitFor(()=>expect(second.nativeAttached).toBe(true));
 expect(result(await handle("proof.selection",{id})).value).toMatchObject({state:"playing",nativeRunId:otherRun});revoke();expect(second.nativeActive).toBe(false);expect(call).toHaveBeenCalledWith(target,"run.stop",{runId:otherRun});secondPlayer.dispose();firstPlayer.dispose();
});
it("reserves one receipt admission per frame before the native call",async()=>{
 const {handle,call}=setup(),original=call.getMockImplementation()!;let finish!:(value:Awaited<ReturnType<typeof original>>)=>void;
 let receipts=0;call.mockImplementation(async(...args)=>args[1]==="run.receipt"?(++receipts===1?await new Promise(resolve=>{finish=resolve;}):{ok:false,value:{},error:{code:"ALREADY_RUNNING"}}):await original(...args));
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!,player=new PluginBridgeSession(preview,()=>true);
 await handle("proof.play",{id,receiptId:id});const first=player.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
 await handle("proof.play",{id,receiptId:id});expect((await player.handle(req("host.receipt.play",{},preview)))?.type).toBe("cadre-plugin-bridge.error");expect(call.mock.calls.filter(c=>c[1]==="run.receipt")).toHaveLength(1);
 finish(await original(preview,"run.receipt"));await first;await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));expect(result(await handle("proof.selection",{id})).value).toMatchObject({nativeRunId:frameId});player.dispose();
});
it("releases a cancelled adoption without revoking its replacement or stopping it on the late reply",async()=>{
 const {handle,call,native}=setup(),original=call.getMockImplementation()!;let finish!:(value:Awaited<ReturnType<typeof original>>)=>void;let receipts=0;const otherRun="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
 call.mockImplementation(async(...args)=>{const answer=await original(...args);if(args[1]!=="run.receipt")return answer;if(++receipts===1)return await new Promise(resolve=>{finish=resolve;});return {...answer,value:{run:{...(answer.value.run as object),id:otherRun}}};});
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!,loser=new PluginBridgeSession(preview,()=>true),winner=new PluginBridgeSession(preview,()=>true);
 await handle("proof.play",{id,receiptId:id});const first=loser.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));loser.dispose();expect(frame.revoked).toBe(false);
 await handle("proof.play",{id,receiptId:id});await winner.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));finish(await original(preview,"run.receipt"));await first;
 expect(call).toHaveBeenCalledWith(preview,"run.stop",{runId:frameId});expect(frame.runId).toBe(otherRun);expect(frame.nativeActive).toBe(true);expect(native.attach).toHaveBeenCalledOnce();expect(result(await handle("proof.selection",{id})).value).toMatchObject({state:"playing",nativeRunId:otherRun});winner.dispose();
});
it.each(["run.start","host.receipt.play"])("shares the frame reservation when %s starts before the other bridge",async firstMethod=>{
 const {handle,call,native}=setup(),original=call.getMockImplementation()!,nativeAnswer=await original(preview,"run.receipt");disposers.push(registerGamePreviewBridge({isLocal:()=>true,native}));let finish!:(value:typeof nativeAnswer)=>void;
 const firstRemote=firstMethod==="run.start"?"run.start":"run.receipt";call.mockImplementation(async(...args)=>args[1]===firstRemote?await new Promise(resolve=>{finish=resolve;}):["run.start","run.receipt"].includes(args[1])?{ok:false,value:{},error:{code:"ALREADY_RUNNING"}}:await original(...args));
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!,player=new PluginBridgeSession(preview,()=>true);await handle("proof.play",{id,receiptId:id});
 const params=(method:string)=>method==="run.start"?{directory:"dist",entry:"index.html"}:{};const first=player.handle(req(firstMethod,params(firstMethod),preview));await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));const secondMethod=firstMethod==="run.start"?"host.receipt.play":"run.start";
 expect((await player.handle(req(secondMethod,params(secondMethod),preview)))?.type).toBe("cadre-plugin-bridge.error");expect(call.mock.calls.filter(c=>c[1]==="run.start"||c[1]==="run.receipt")).toHaveLength(1);finish(nativeAnswer);await first;await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));expect(frame.nativeActive).toBe(true);player.dispose();
});
it("a cancelled ordinary start cannot revoke a receipt player or overwrite it on its late reply",async()=>{
 const {handle,call,native}=setup(),original=call.getMockImplementation()!,nativeAnswer=await original(preview,"run.receipt");disposers.push(registerGamePreviewBridge({isLocal:()=>true,native}));let finish!:(value:typeof nativeAnswer)=>void;const otherRun="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
 call.mockImplementation(async(...args)=>{if(args[1]==="run.start")return await new Promise(resolve=>{finish=resolve;});const answer=await original(...args);return args[1]==="run.receipt"?{...answer,value:{run:{...(answer.value.run as object),id:otherRun}}}:answer;});
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!,ordinary=new PluginBridgeSession(preview,()=>true),player=new PluginBridgeSession(preview,()=>true);
 const starting=ordinary.handle(req("run.start",{directory:"dist",entry:"index.html"},preview));await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));ordinary.dispose();expect(frame.revoked).toBe(false);await handle("proof.play",{id,receiptId:id});await player.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));finish(nativeAnswer);await starting;
 expect(call).toHaveBeenCalledWith(preview,"run.stop",{runId:frameId});expect(frame.nativeActive).toBe(true);expect(frame.runId).toBe(otherRun);expect(result(await handle("proof.selection",{id})).value).toMatchObject({nativeRunId:otherRun});player.dispose();
});
it.each([false,true])("reuses a stopped frame without stopping the replacement (selection already refreshed: %s)",async refreshed=>{
 const {handle,call,native}=setup();const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!,player=new PluginBridgeSession(preview,()=>true);
 await handle("proof.play",{id,receiptId:id});await player.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));frame.stopAndDetach();if(refreshed)expect(result(await handle("proof.selection",{id})).value).toBeNull();
 const original=call.getMockImplementation()!,otherRun="cccccccc-cccc-4ccc-8ccc-cccccccccccc";call.mockImplementation(async(...args)=>{const answer=await original(...args);return args[1]==="run.receipt"?{...answer,value:{run:{...(answer.value.run as object),id:otherRun}}}:answer;});
 await handle("proof.play",{id,receiptId:id});expect((await player.handle(req("host.receipt.play",{},preview)))?.type).toBe("cadre-plugin-bridge.result");await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));expect(frame.nativeActive).toBe(true);expect(native.attach).toHaveBeenCalledTimes(2);expect(call.mock.calls.some(c=>c[1]==="run.stop"&&(c[2] as {runId?:string})?.runId===otherRun)).toBe(false);expect(result(await handle("proof.selection",{id})).value).toMatchObject({state:"playing",nativeRunId:otherRun});player.dispose();
});
it.each([undefined,null,[]])("stops a returned native run when capture parsing fails: %j",async capture=>{
 const {handle,call,native}=setup(),original=call.getMockImplementation()!;call.mockImplementation(async(...args)=>{const answer=await original(...args);return args[1]==="run.receipt"?{...answer,value:{run:{...(answer.value.run as object),capture}}}:answer;});
 await handle("proof.play",{id,receiptId:id});const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);registerGamePreviewFrame(iframe,pane,preview);const player=new PluginBridgeSession(preview,()=>true);expect((await player.handle(req("host.receipt.play",{},preview)))?.type).toBe("cadre-plugin-bridge.error");expect(call).toHaveBeenCalledWith(preview,"run.stop",{runId:frameId});expect(native.attach).not.toHaveBeenCalled();player.dispose();
});

it("remembers transient permission loss while preparing the authoritative image consent",async()=>{const {handle,call,confirm,revoke,restore}=setup();const original=call.getMockImplementation()!;call.mockImplementationOnce(async(...args)=>{revoke();restore();return await original(...args);});await handle("judge.start",{id,revision:1,judgeId:id,promptSha256:quoteHash});expect(confirm).not.toHaveBeenCalled();expect(call.mock.calls.some(c=>c[1]==="judge.start")).toBe(false);});
it("stops a mismatched native receipt before adopting it as a playable",async()=>{
 const {handle,call,native}=setup({wrongReceipt:true});await handle("proof.play",{id,receiptId:id});
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!;
 const player=new PluginBridgeSession(preview,()=>true);const answer=await player.handle(req("host.receipt.play",{},preview));
 expect(answer?.type).toBe("cadre-plugin-bridge.error");expect(call).toHaveBeenCalledWith(preview,"run.stop",{runId:frameId});expect(native.attach).not.toHaveBeenCalled();expect(frame.runId).toBeUndefined();expect(result(await handle("proof.selection",{id})).value).toBeNull();player.dispose();
});

it("remembers a transient viewer or registered-project change even if write access stays available",async()=>{const {handle,call,confirm,changeAuthority}=setup();const original=call.getMockImplementation()!;call.mockImplementationOnce(async(...args)=>{changeAuthority("other-viewer-or-project");changeAuthority("owner/project");return await original(...args);});await handle("judge.start",{id,revision:1,judgeId:id,promptSha256:quoteHash});expect(confirm).not.toHaveBeenCalled();expect(call.mock.calls.some(c=>c[1]==="judge.start")).toBe(false);});

it.each(["proof.read", "proof.play", "judge.start"])("does not publish %s across transient authority loss in its native reply", async method => {
 const {handle,call,changeAuthority,open}=setup(); const original=call.getMockImplementation()!;
 call.mockImplementation(async(...args)=> { const answer=await original(...args); if(args[1]===method){changeAuthority("other-owner");changeAuthority("owner/project");} return answer; });
 const answer=await handle(method,method==="judge.start"?{id,revision:1,judgeId:id,promptSha256:quoteHash}:{id,receiptId:id});
 expect(answer?.type).toBe("cadre-plugin-bridge.error");expect(open).not.toHaveBeenCalled();
});
it("revokes a pending player handoff permanently across a restored authority",async()=>{
 const {handle,call,changeAuthority}=setup();await handle("proof.play",{id,receiptId:id});
 changeAuthority("other-owner");changeAuthority("owner/project");
 const player=new PluginBridgeSession(preview,()=>true);await player.handle(req("host.receipt.play",{},preview));
 expect(call.mock.calls.some(c=>c[1]==="run.receipt")).toBe(false);player.dispose();
});
it("stops an exact native run returned after transient authority loss during player adoption",async()=>{
 const {handle,call,changeAuthority,native}=setup();await handle("proof.play",{id,receiptId:id});
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);registerGamePreviewFrame(iframe,pane,preview)!;
 const original=call.getMockImplementation()!;call.mockImplementation(async(...args)=>{const answer=await original(...args);if(args[1]==="run.receipt"){changeAuthority("other-owner");changeAuthority("owner/project");}return answer;});
 const player=new PluginBridgeSession(preview,()=>true);expect((await player.handle(req("host.receipt.play",{},preview)))?.type).toBe("cadre-plugin-bridge.error");
 expect(call).toHaveBeenCalledWith(preview,"run.stop",{runId:frameId});expect(native.attach).not.toHaveBeenCalled();player.dispose();
});
it("rechecks authority after asynchronous PNG verification",async()=>{
 const {handle,changeAuthority}=setup();const digest=crypto.subtle.digest.bind(crypto.subtle);
 vi.spyOn(crypto.subtle,"digest").mockImplementation(async(...args)=>{const answer=await digest(...args);changeAuthority("other-owner");changeAuthority("owner/project");return answer;});
 expect((await handle("proof.frame",{id,receiptId:id,frameId}))?.type).toBe("cadre-plugin-bridge.error");
});

it("latches permission loss on a different target session during exact player adoption",async()=>{
 const {handle,call,changeSession,native}=setup();const original=call.getMockImplementation()!;
 call.mockImplementation(async(...args)=>{const answer=await original(...args);if(args[1]==="proof.play")return {...answer,value:{...answer.value,sessionId:frameId}};if(args[1]==="run.receipt"){changeSession(frameId,false);changeSession(frameId,true);}return answer;});
 await handle("proof.play",{id,receiptId:id});const target={...preview,sessionId:frameId};
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);registerGamePreviewFrame(iframe,pane,target)!;
 const player=new PluginBridgeSession(target,()=>true);expect((await player.handle(req("host.receipt.play",{},target)))?.type).toBe("cadre-plugin-bridge.error");
 expect(call).toHaveBeenCalledWith(target,"run.stop",{runId:frameId});expect(native.attach).not.toHaveBeenCalled();player.dispose();
});

it.each(["opening", "pending"])("latches target-session revocation while a handoff is %s",async phase=>{
 const {handle,call,open,changeSession,native}=setup();const original=call.getMockImplementation()!;
 call.mockImplementation(async(...args)=>{const answer=await original(...args);return args[1]==="proof.play"?{...answer,value:{...answer.value,sessionId:frameId}}:answer;});
 const revoke=()=>{changeSession(frameId,false);changeSession(frameId,true);};if(phase==="opening")open.mockImplementationOnce(async()=>{revoke();});
 const result=await handle("proof.play",{id,receiptId:id});if(phase==="opening")expect(result?.type).toBe("cadre-plugin-bridge.error");else revoke();
 const target={...preview,sessionId:frameId},player=new PluginBridgeSession(target,()=>true);await player.handle(req("host.receipt.play",{},target));
 expect(call.mock.calls.some(c=>c[1]==="run.receipt")).toBe(false);expect(native.attach).not.toHaveBeenCalled();player.dispose();
});

it("preserves an existing player when a different target adoption is revoked",async()=>{
 const {handle,call,changeSession,native}=setup();await handle("proof.play",{id,receiptId:id});
 const mount=(scope:PluginBridgeIdentity)=>{const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);for(const el of [pane,iframe]){const rect={x:0,y:0,width:600,height:400,top:0,left:0,right:600,bottom:400,toJSON:()=>({})} as DOMRect;vi.spyOn(el,"getBoundingClientRect").mockReturnValue(rect);vi.spyOn(el,"getClientRects").mockReturnValue([rect] as unknown as DOMRectList);}const frame=registerGamePreviewFrame(iframe,pane,scope)!;frame.setHint({x:0,y:0,width:600,height:400,visible:true});return frame;};
 const first=mount(preview),firstPlayer=new PluginBridgeSession(preview,()=>true);await firstPlayer.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(native.attach).toHaveBeenCalledOnce());
 const original=call.getMockImplementation()!,otherRun="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
 call.mockImplementation(async(...args)=>{const answer=await original(...args);if(args[1]==="proof.play")return {...answer,value:{...answer.value,sessionId:frameId}};if(args[1]==="run.receipt"){changeSession(frameId,false);changeSession(frameId,true);return {...answer,value:{run:{...(answer.value.run as object),id:otherRun}}};}return answer;});
 await handle("proof.play",{id,receiptId:id});const target={...preview,instanceId:"other-preview",sessionId:frameId};mount(target);
 const secondPlayer=new PluginBridgeSession(target,()=>true);expect((await secondPlayer.handle(req("host.receipt.play",{},target)))?.type).toBe("cadre-plugin-bridge.error");
 expect(call).toHaveBeenCalledWith(target,"run.stop",{runId:otherRun});expect(first.nativeActive).toBe(true);expect(result(await handle("proof.selection",{id})).value).toMatchObject({state:"playing",nativeRunId:frameId});
 secondPlayer.dispose();firstPlayer.dispose();
});

it.each(["run.poll", "inspect"])("a stale %s session cannot revoke a replacement run",async method=>{
 const {call,native}=setup(),original=call.getMockImplementation()!,otherRun="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
 disposers.push(registerGamePreviewBridge({isLocal:()=>true,native}));
 call.mockImplementation(async(...args)=>args[1]==="run.start"?{ok:true,value:{run:{id:otherRun,state:"running",capture:{revision:"a".repeat(64),directory:"dist",entry:"index.html",files:1,bytes:1},stale:false}}}:args[1]==="run.poll"?{ok:true,value:{run:{id:frameId,state:"running",capture:{revision:"a".repeat(64),directory:"dist",entry:"index.html",files:1,bytes:1},stale:false}}}:await original(...args));
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!;
 frame.bind(frameId,native,()=>true,runId=>call(preview,"run.stop",{runId}));await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
 const stale=new PluginBridgeSession(preview,()=>true);await stale.handle(req(method,method==="inspect"?{directory:"dist",entry:"index.html"}:{runId:frameId},preview));frame.stopAndDetach();
 const replacement=new PluginBridgeSession(preview,()=>true);await replacement.handle(req("run.start",{directory:"dist",entry:"index.html"},preview));await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));stale.dispose();
 expect(frame.runId).toBe(otherRun);expect(frame.revoked).toBe(false);expect(frame.nativeActive).toBe(true);replacement.dispose();
});
it.each(["teardown","authority","replacement"])("a stale proof record does not stop an ordinary run during %s",async phase=>{
 const {handle,call,native,revoke}=setup(),original=call.getMockImplementation()!,otherRun="cccccccc-cccc-4ccc-8ccc-cccccccccccc",thirdRun="dddddddd-dddd-4ddd-8ddd-dddddddddddd";
 disposers.push(registerGamePreviewBridge({isLocal:()=>true,native}));
 const mount=(scope:PluginBridgeIdentity)=>{const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);return registerGamePreviewFrame(iframe,pane,scope)!;};
 const frame=mount(preview),player=new PluginBridgeSession(preview,()=>true);await handle("proof.play",{id,receiptId:id});await player.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));frame.stopAndDetach();
 call.mockImplementation(async(...args)=>{if(args[1]==="run.start")return {ok:true,value:{run:{id:otherRun,state:"running",capture:{revision:"a".repeat(64),directory:"dist",entry:"index.html",files:1,bytes:1},stale:false}}};const answer=await original(...args);if(args[1]==="proof.play")return {...answer,value:{...answer.value,sessionId:frameId}};if(args[1]==="run.receipt")return {...answer,value:{run:{...(answer.value.run as object),id:thirdRun}}};return answer;});
 const ordinary=new PluginBridgeSession(preview,()=>true);await ordinary.handle(req("run.start",{directory:"dist",entry:"index.html"},preview));await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));
 if(phase==="teardown")disposers[0]();else if(phase==="authority")revoke();else {await handle("proof.play",{id,receiptId:id});const target={...preview,instanceId:"other-player",sessionId:frameId};mount(target);const next=new PluginBridgeSession(target,()=>true);await next.handle(req("host.receipt.play",{},target));next.dispose();}
 expect(frame.runId).toBe(otherRun);expect(frame.nativeActive).toBe(true);expect(call.mock.calls.some(c=>c[1]==="run.stop"&&(c[2] as {runId?:string})?.runId===otherRun)).toBe(false);ordinary.dispose();player.dispose();
});
it("does not call run.receipt if cleanup registration synchronously disposes its session",async()=>{
 const {handle,call}=setup();await handle("proof.play",{id,receiptId:id});const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);registerGamePreviewFrame(iframe,pane,preview);
 const player=new PluginBridgeSession(preview,()=>true),cleanupOwner=player as unknown as {registerCleanup(cleanup:()=>void):()=>void};
 vi.spyOn(cleanupOwner,"registerCleanup").mockImplementation(cleanup=>{player.dispose();cleanup();return()=>{};});
 await player.handle(req("host.receipt.play",{},preview));expect(call.mock.calls.some(c=>c[1]==="run.receipt")).toBe(false);
});
it("releases a pending receipt reservation when the proof bridge is torn down",async()=>{
 const {handle,call,native}=setup(),original=call.getMockImplementation()!;let finish!:(value:Awaited<ReturnType<typeof original>>)=>void;
 disposers.push(registerGamePreviewBridge({isLocal:()=>true,native}));call.mockImplementation(async(...args)=>args[1]==="run.receipt"?await new Promise(resolve=>{finish=resolve;}):args[1]==="run.start"?{ok:false,value:{},error:{code:"ALREADY_RUNNING"}}:await original(...args));
 const pane=document.createElement("div"),iframe=document.createElement("iframe");pane.append(iframe);document.body.append(pane);const frame=registerGamePreviewFrame(iframe,pane,preview)!,player=new PluginBridgeSession(preview,()=>true);await handle("proof.play",{id,receiptId:id});const pending=player.handle(req("host.receipt.play",{},preview));await vi.waitFor(()=>expect(finish).toBeTypeOf("function"));
 disposers[0]();const ordinary=new PluginBridgeSession(preview,()=>true);await ordinary.handle(req("run.start",{directory:"dist",entry:"index.html"},preview));
 const attempts=call.mock.calls.filter(c=>c[1]==="run.start").length;finish(await original(preview,"run.receipt"));await pending;
 expect(attempts).toBe(1);expect(frame.nativeActive).toBe(false);expect(call).toHaveBeenCalledWith(preview,"run.stop",{runId:frameId});ordinary.dispose();player.dispose();
});
