import {afterEach, describe, expect, it, vi} from "vitest";
import type {BuildStatus} from "@cadre/game-preview-plugin/contract";
import {PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeCallRequest} from "../workbench/pluginBridge.js";
import {setPluginHostRuntime, resetPluginHostRuntime, type PluginHostRuntime} from "./hostRuntime.js";
import {registerGamePreviewBuildBridge} from "./gamePreviewBuildBridge.js";
import {registerGamePreviewFrame, resetGamePreviewFrames} from "./gamePreviewNative.js";
import {BUILD_CONFIRM_EFFECT, resetPluginConfirm} from "./pluginConfirm.js";
import type {GodotNativeApi} from "./godotPlayNative.js";

const identity = {pluginId:"cadre.game-preview", contributionId:"cadre.game-preview.editor", machineId:"mac", sessionId:"chat", instanceId:"tab", contextId:"local"};
const token = "12345678-1234-4234-8234-123456789abc", runId = "22345678-1234-4234-8234-123456789abc", oldId = "32345678-1234-4234-8234-123456789abc";
const source = {directory:"dist", entry:"index.html"};
const capture = {revision:"a".repeat(64), ...source, files:2, bytes:120};
const quote = () => ({token, project:"/games/sample", expiresInSeconds:60, plan:{...source, command:"npm run build", executable:"/usr/local/bin/npm", script:"node build.mjs", fingerprint:"b".repeat(64)}});
const status = (state: BuildStatus["state"] = "running"): BuildStatus => ({id:token, state, output:{text:"<img src=x onerror=alert(1)>\nproject output", truncated:false}, error:null, exitCode:state === "ready" ? 0 : null, capture:state === "ready" ? {...capture} : null});
const run = () => ({id:runId, state:"running", capture:{...capture}, stale:false});
const ok = (value:unknown) => ({ok:true, value});
const deferred = <T,>() => {let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done});return {promise, resolve};};
const cleanups:(()=>void)[] = [];
let nonce = 0;
function fixture() {
  let writable = true, local = true, build = status(), rawQuote:unknown = quote();
  const watchers = new Set<()=>void>();
  const call = vi.fn(async (_scope:unknown, method:string, _params:unknown):Promise<unknown> => {
    if (method === "build.prepare") return ok(rawQuote);
    if (method === "build.poll") return ok({build});
    if (method === "build.finish") return ok({run:run()});
    if (method === "build.cancel" || method === "run.stop") return ok({cancelled:true});
    throw new Error(method);
  });
  const runtime:PluginHostRuntime = {call, canWrite:()=>writable, currentContextId:()=>"local", onAnchorStateChanged:listener=>{watchers.add(listener);return ()=>{watchers.delete(listener);};}, upload:async()=>null, download:async()=>({filename:"", mime:"", bytes:new Uint8Array()}), sendInput:()=>false};
  setPluginHostRuntime(runtime);
  const native:GodotNativeApi = {supported:()=>true, attach:vi.fn(async()=>{}), detach:vi.fn(async()=>{}), viewport:vi.fn(async()=>{}), onError:vi.fn(async()=>()=>{})};
  const start = vi.fn(async ():Promise<unknown> => ({build}));
  const confirm = vi.fn(async (..._args:Parameters<typeof import("./pluginConfirm.js").confirmPluginAction>) => true);
  const pane = document.createElement("div"), iframe = document.createElement("iframe");pane.append(iframe);document.body.append(pane);
  const rect = {x:0,y:0,width:600,height:500,top:0,left:0,right:600,bottom:500,toJSON:()=>({})} as DOMRect;
  for (const element of [pane,iframe]) {vi.spyOn(element,"getBoundingClientRect").mockReturnValue(rect);vi.spyOn(element,"getClientRects").mockReturnValue([rect] as unknown as DOMRectList);}
  const frame = registerGamePreviewFrame(iframe,pane,identity)!;
  const off = registerGamePreviewBuildBridge({isLocal:()=>local,native,start,confirm});cleanups.push(off);
  const session = new PluginBridgeSession(identity,()=>writable);cleanups.push(()=>session.dispose());
  const handle = (method:string, params:unknown = {}) => session.handle({type:"cadre-plugin-bridge.call",nonce:`build-${++nonce}`,ts:Date.now(),...identity,method,params} as PluginBridgeCallRequest);
  return {frame,handle,call,runtime,native,start,confirm,session,setBuild:(value:BuildStatus)=>{build=value;},setQuote:(value:unknown)=>{rawQuote=value;},
    revoke(){writable=false;for(const watcher of watchers)watcher();},restore(){writable=true;for(const watcher of watchers)watcher();},remote(){local=false;},local(){local=true;},
    async playOld(){frame.bind(oldId,native,()=>true,id=>call(identity,"run.stop",{runId:id}));await vi.waitFor(()=>expect(frame.nativeAttached).toBe(true));}};
}
afterEach(()=>{for(const off of cleanups.splice(0))off();resetPluginConfirm();resetGamePreviewFrames();resetPluginBridgeMethods();resetPluginHostRuntime();document.body.replaceChildren();vi.useRealTimers();vi.restoreAllMocks();});

describe("explicit Game Preview builds",()=>{
  it("binds the explicit private-checkout request to the quoted source commit",async()=>{
    const f=fixture(), q={...quote(),exactSource:"c".repeat(40)};f.setQuote(q);
    await f.handle("host.build",{...source,exactSource:true});
    expect(f.call).toHaveBeenCalledWith(identity,"build.prepare",{...source,exactSource:true});
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.confirm.mock.calls)).toContain("private detached checkout");
    expect(JSON.stringify(f.confirm.mock.calls)).toContain(q.exactSource);
  });
  it.each([undefined,"f".repeat(39),"g".repeat(40)])("rejects an unbound exact-source quote %s",async exactSource=>{
    const f=fixture();f.setQuote({...quote(),...(exactSource===undefined?{}:{exactSource})});
    await f.handle("host.build",{...source,exactSource:true});
    expect(f.confirm).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
  });

  it("shows the complete host quote as a single-use gesture and denial executes nothing",async()=>{
    const f=fixture(), q=quote();q.plan.script="<script>untrusted</script>"+"x".repeat(3000);f.setQuote(q);f.confirm.mockResolvedValue(false);
    expect(await f.handle("host.build",source)).toMatchObject({result:{ok:false,error:{code:"BUILD_DECLINED"}}});
    expect(f.start).not.toHaveBeenCalled();expect(f.native.attach).not.toHaveBeenCalled();
    expect(f.call).toHaveBeenLastCalledWith(identity,"build.cancel",{buildId:token});
    const [request,label] = f.confirm.mock.calls[0]!;
    expect(request.effect).toBe("gesture");expect(label.effectLabel).toBe(BUILD_CONFIRM_EFFECT);
    const text=(request.params as {text:string}).text;
    expect(text).toContain(q.plan.script);expect(text).toContain('"npm run build"');expect(text).toContain('"/games/sample"');
    expect(text).toContain(q.plan.fingerprint);expect(text).toMatch(/your access.*modify files.*network.*not sandboxed/);
  });
  it.each(["host.build.poll","host.build.cancel","host.build.finish"])("refuses plugin-supplied ownership in %s",async method=>{
    const f=fixture();
    for(const params of [{token},{buildId:token},{replaceRunId:oldId},{command:"npm install"}])expect(await f.handle(method,params)).toMatchObject({type:"cadre-plugin-bridge.error"});
    expect(f.call).not.toHaveBeenCalled();
  });
  it("refuses extra start fields, read-only callers and remote hosts before preparing",async()=>{
    const f=fixture();expect(await f.handle("host.build",{...source,command:"evil"})).toMatchObject({type:"cadre-plugin-bridge.error"});
    f.remote();await f.handle("host.build",source);f.revoke();await f.handle("host.build",source);
    expect(f.call).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
  });
  it.each(["manager","directory","expiry","fingerprint","extra"])("refuses an invalid %s quote and cancels the known token",async kind=>{
    const f=fixture(), q=quote();
    if(kind==="manager")q.plan.command="npm install";
    if(kind==="directory")q.plan.directory="secret";
    if(kind==="expiry")q.expiresInSeconds=300;
    if(kind==="fingerprint")q.plan.fingerprint="bad";
    if(kind==="extra")Object.assign(q,{command:"bypass"});
    f.setQuote(q);await f.handle("host.build",source);
    expect(f.confirm).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();expect(f.call).toHaveBeenLastCalledWith(identity,"build.cancel",{buildId:token});
  });
  it("starts once through main IPC, then polls and attaches only the reviewed frozen capture",async()=>{
    const f=fixture();
    expect(await f.handle("host.build",source)).toMatchObject({result:{ok:true,value:{build:{id:token,state:"running"}}}});
    expect(f.start).toHaveBeenCalledWith({machineId:"mac",sessionId:"chat",instanceId:"tab",runId:token},expect.any(Function));
    expect(f.call.mock.calls.some(([,method])=>method==="build.start")).toBe(false);
    expect(f.native.attach).not.toHaveBeenCalled();f.setBuild(status("ready"));
    await f.handle("host.build.poll");
    expect(await f.handle("host.build.finish")).toMatchObject({result:{ok:true,value:{run:{id:runId},native:"attaching"}}});
    expect(f.frame.captureBinding).toMatchObject({runId,revision:capture.revision,directory:source.directory,entry:source.entry});
    expect(f.call).toHaveBeenCalledWith(identity,"build.finish",{buildId:token,replaceRunId:null});
    await vi.waitFor(()=>expect(f.native.attach).toHaveBeenCalledWith({machineId:"mac",sessionId:"chat",instanceId:"tab",runId}));
  });
  it("retains published cancellation custody when the finish reply is lost",async()=>{
    const f=fixture();f.setBuild(status("ready"));await f.handle("host.build",source);
    await f.handle("host.build.finish");await vi.waitFor(()=>expect(f.frame.nativeAttached).toBe(true));
    f.call.mockClear();await f.handle("host.build.cancel");
    expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
    expect(f.call).toHaveBeenCalledWith(identity,"run.stop",{runId});expect(f.frame.nativeActive).toBe(false);
  });
  it("a settling old cancellation cannot claim a newer published slot",async()=>{
    const f=fixture(), cancellation=deferred<unknown>();await f.handle("host.build",source);
    f.call.mockImplementationOnce(()=>cancellation.promise);const cancelling=f.handle("host.build.cancel");
    f.setBuild(status("ready"));await f.handle("host.build",source);await f.handle("host.build.finish");
    await vi.waitFor(()=>expect(f.frame.nativeAttached).toBe(true));cancellation.resolve(ok({cancelled:true}));await cancelling;
    expect(f.frame.nativeActive).toBe(true);expect(f.frame.runId).toBe(runId);
  });
  it("invalidates an observed authority failure even if authority returns before the monitor",async()=>{
    const f=fixture();delete f.runtime.onAnchorStateChanged;
    let authorized=true;f.runtime.canWrite=()=>authorized;
    await f.handle("host.build",source);authorized=false;await f.handle("host.build.poll");authorized=true;
    f.setBuild(status("ready"));await f.handle("host.build.poll");await f.handle("host.build.finish");
    expect(f.native.attach).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it("cancels the existing slot on observed locality loss before returning an error",async()=>{
    const f=fixture();await f.handle("host.build",source);f.remote();await f.handle("host.build.poll");f.local();
    f.setBuild(status("ready"));await f.handle("host.build.poll");await f.handle("host.build.finish");expect(f.native.attach).not.toHaveBeenCalled();
    expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it("a malformed runtime context getter returning undefined cannot retain approval",async()=>{
    const f=fixture(), approval=deferred<boolean>();f.confirm.mockImplementation(()=>approval.promise);
    const pending=f.handle("host.build",source);await vi.waitFor(()=>expect(f.confirm).toHaveBeenCalled());
    // Deliberately violate the typed runtime contract to check fail-closed boundary handling.
    Object.assign(f.runtime,{currentContextId:()=>undefined});approval.resolve(true);await pending;
    expect(f.start).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it("uses null replacement for a stopped frame's retained run id",async()=>{
    const f=fixture();f.frame.runId=oldId;f.setBuild(status("ready"));await f.handle("host.build",source);await f.handle("host.build.finish");
    expect(f.call).toHaveBeenCalledWith(identity,"build.finish",{buildId:token,replaceRunId:null});
  });
  it.each(["failed","cancelled","uncertain"] as const)("keeps the current player after build %s",async state=>{
    const f=fixture();await f.playOld();f.setBuild({...status(state),error:"Build output refused"});await f.handle("host.build",source);
    expect(f.frame.runId).toBe(oldId);expect(f.frame.nativeActive).toBe(true);expect(f.native.detach).not.toHaveBeenCalled();
  });
  it("cancels a build without stopping the old player and replaces it only at successful finish",async()=>{
    const f=fixture();await f.playOld();await f.handle("host.build",source);await f.handle("host.build.cancel");
    expect(f.frame.runId).toBe(oldId);expect(f.native.detach).not.toHaveBeenCalled();
    f.setBuild(status("ready"));await f.handle("host.build",source);await f.handle("host.build.finish");
    expect(f.call).toHaveBeenCalledWith(identity,"build.finish",{buildId:token,replaceRunId:oldId});
    expect(f.frame.runId).toBe(runId);expect(f.native.detach).toHaveBeenCalledWith(oldId);
  });
  it("cancels a pending quote before start, including permission loss followed by restoration",async()=>{
    const f=fixture(), approval=deferred<boolean>();f.confirm.mockImplementation(()=>approval.promise);
    const pending=f.handle("host.build",source);await vi.waitFor(()=>expect(f.confirm).toHaveBeenCalled());
    f.revoke();f.restore();approval.resolve(true);await pending;
    expect(f.start).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it.each(["visibility","context","cleanup","pagehide"])("rejects late approval after %s changes",async kind=>{
    const f=fixture(), approval=deferred<boolean>();f.confirm.mockImplementation(()=>approval.promise);
    const pending=f.handle("host.build",source);await vi.waitFor(()=>expect(f.confirm).toHaveBeenCalled());
    if(kind==="visibility"){f.frame.setVisible(false);f.frame.setVisible(true);}
    if(kind==="context")setPluginHostRuntime({...f.runtime});
    if(kind==="cleanup")f.session.dispose();
    if(kind==="pagehide")window.dispatchEvent(new Event("pagehide"));
    approval.resolve(true);await pending;expect(f.start).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it("expires the quote and its confirmation after sixty seconds",async()=>{
    vi.useFakeTimers();const f=fixture(), approval=deferred<boolean>();f.confirm.mockImplementation(()=>approval.promise);
    const pending=f.handle("host.build",source);await Promise.resolve();await Promise.resolve();await Promise.resolve();
    expect(f.confirm).toHaveBeenCalled();await vi.advanceTimersByTimeAsync(60_001);
    expect(f.confirm.mock.calls[0]![2]!.aborted).toBe(true);approval.resolve(true);await pending;
    expect(f.start).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it("rejects a prepare result that arrived after the total quote deadline",async()=>{
    vi.useFakeTimers();const f=fixture(), preparation=deferred<unknown>();f.call.mockImplementationOnce(()=>preparation.promise);
    const pending=f.handle("host.build",source);await vi.advanceTimersByTimeAsync(60_001);preparation.resolve(ok(quote()));await pending;
    expect(f.confirm).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it("cleans up a prepare result arriving after the frame was disposed",async()=>{
    const f=fixture(), preparation=deferred<unknown>();f.call.mockImplementationOnce(()=>preparation.promise);
    const pending=f.handle("host.build",source);f.session.dispose();preparation.resolve(ok(quote()));await pending;
    expect(f.confirm).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it.each(["throw","wrong-id","oversized"])("cancels unknown native result %s without replaying execution",async kind=>{
    const f=fixture();
    if(kind==="throw")f.start.mockRejectedValue(new Error("IPC timed out"));
    if(kind==="wrong-id")f.start.mockResolvedValue({build:{...status(),id:runId}});
    if(kind==="oversized")f.start.mockResolvedValue({build:{...status(),output:{text:"x".repeat(65_537),truncated:false}}});
    expect(await f.handle("host.build",source)).toMatchObject({type:"cadre-plugin-bridge.error"});
    await f.handle("host.build.finish");expect(f.start).toHaveBeenCalledTimes(1);expect(f.native.attach).not.toHaveBeenCalled();
    expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it("cannot attach a completion returned after a hidden tab returns",async()=>{
    const f=fixture(), finishing=deferred<unknown>();f.setBuild(status("ready"));await f.handle("host.build",source);
    f.call.mockImplementationOnce(()=>finishing.promise);const pending=f.handle("host.build.finish");
    f.frame.setVisible(false);f.frame.setVisible(true);finishing.resolve(ok({run:run()}));await pending;
    expect(f.native.attach).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
    expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
  it.each(["previous","foreign"])("never stops a rejected %s run id from a malformed finish response",async kind=>{
    const f=fixture();await f.playOld();f.setBuild(status("ready"));await f.handle("host.build",source);
    const rejected=kind==="previous"?oldId:"42345678-1234-4234-8234-123456789abc";
    f.call.mockImplementationOnce(async()=>ok({run:{id:rejected,state:"not-running"}}));
    await f.handle("host.build.finish");
    expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
    expect(f.call).not.toHaveBeenCalledWith(identity,"run.stop",{runId:rejected});
    expect(f.frame.runId).toBe(oldId);expect(f.frame.nativeActive).toBe(true);
  });
  it("cancels a returned run with another capture before it can reach native attach",async()=>{
    const f=fixture();f.setBuild(status("ready"));await f.handle("host.build",source);
    f.call.mockImplementationOnce(async()=>ok({run:{...run(),capture:{...capture,revision:"c".repeat(64)}}}));
    await f.handle("host.build.finish");expect(f.native.attach).not.toHaveBeenCalled();expect(f.call).toHaveBeenCalledWith(identity,"build.cancel",{buildId:token});
  });
});
