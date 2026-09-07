import { describe, expect, it, vi } from "vitest";
import { SceneBrowser } from "../../../../plugins/3d-previewer/scene-browser.js";
import type { CadreBridge } from "@cadre/plugin-frame-runtime";

const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return {promise, resolve}; };
const ref = {projectId:".",path:"scene.tscn",isMain:true};
const snapshot = {file:".cadre/preview.glb",fingerprint:"abc",nodes:[{path:"Chest",name:"Chest",type:"Node3D",meshes:1,visible:true,materials:[]}],next:null,total:1,groups:[],scripts:[],warnings:[]};
const ok = (value:unknown) => ({ok:true,value});

describe("scene browser asynchronous selection",()=>{
  it("saves the current card's identity instead of overwriting the previously selected group",async()=>{
    const groups=[{name:"宝箱",nodes:["Chest"],fingerprint:"abc",category:"props"},{name:"庭院树",nodes:["Tree"],fingerprint:"abc",category:"vegetation"}];
    const call=vi.fn((method:string)=>Promise.resolve(method==="scene.capabilities"?{canWrite:true}:ok(method==="scene.list"?{scenes:[ref],truncated:false}:method==="scene.preview"?{...snapshot,nodes:[...snapshot.nodes,{...snapshot.nodes[0],path:"Tree",name:"Tree"}],groups}:method==="scene.group.save"?{groups}:{})));
    const browser=new SceneBrowser({call} as unknown as CadreBridge,document.createElement("main"),vi.fn().mockResolvedValue(true));await browser.activate();
    const saved=browser.host.querySelector<HTMLSelectElement>('[aria-label="已保存资产组"]')!;saved.value="宝箱";saved.dispatchEvent(new Event("change"));
    [...browser.host.querySelectorAll<HTMLButtonElement>(".scene-card-select")].find(b=>b.textContent==="庭院树")!.click();
    [...browser.host.querySelectorAll("button")].find(b=>b.textContent==="保存资产组")!.click();
    await vi.waitFor(()=>expect(call).toHaveBeenCalledWith("scene.group.save",expect.objectContaining({name:"庭院树",category:"vegetation",nodes:["Tree"]})));
    browser.deactivate();
  });
  it.each([true,false])("ignores old preview picks while switching and after a failed load (success=%s)",async success=>{
    const next={...ref,path:"other.tscn",isMain:false};const loading=deferred<boolean>();
    const stage=document.createElement("main");stage._pbrSelect=vi.fn();stage._pbrThumbnail=vi.fn();
    const call=vi.fn((method:string)=>Promise.resolve(method==="scene.capabilities"?{canWrite:true}:ok(method==="scene.list"?{scenes:[ref,next],truncated:false}:method==="scene.preview"?snapshot:{})));
    const preview=vi.fn().mockResolvedValueOnce(true).mockReturnValueOnce(loading.promise);
    const reset=vi.fn();const browser=new SceneBrowser({call} as unknown as CadreBridge,stage,preview,reset);await browser.activate();
    const scenes=browser.host.querySelector<HTMLSelectElement>('[aria-label="Godot 场景"]')!;scenes.value=JSON.stringify([next.projectId,next.path]);scenes.dispatchEvent(new Event("change"));
    await vi.waitFor(()=>expect(preview).toHaveBeenCalledTimes(2));
    const pick=()=>stage.dispatchEvent(new CustomEvent("pbr-object-select",{detail:{path:"Chest",additive:false}}));
    pick();expect(browser.host.querySelector<HTMLElement>(".scene-request")!.hidden).toBe(true);
    loading.resolve(success);
    await vi.waitFor(()=>expect(browser.host.querySelector('[role="status"]')!.textContent).toContain(success?"个场景节点":"加载失败"));
    pick();expect(browser.host.querySelector<HTMLElement>(".scene-request")!.hidden).toBe(!success);
    expect(reset).toHaveBeenCalledTimes(3);
    browser.deactivate();
  });
  it("prefers the main scene over historical garden matches and keeps stale cards disabled",async()=>{
    const historic={...ref,path:"res://evidence/before-garden.tscn",isMain:false};
    const call=vi.fn((method:string)=>Promise.resolve(method==="scene.capabilities"?{canWrite:true}:ok(
      method==="scene.list"?{scenes:[historic,ref],truncated:false}:method==="scene.preview"?{...snapshot,groups:[{name:"Chest old",nodes:["Chest"],fingerprint:"old"}]}:{})));
    const browser=new SceneBrowser({call} as unknown as CadreBridge,document.createElement("main"),vi.fn().mockResolvedValue(true));await browser.activate();
    const args=call.mock.calls as unknown as [string,{scene:string}][];
    expect(args.find(c=>c[0]==="scene.preview")![1].scene).toBe(ref.path);
    expect(browser.host.querySelector('optgroup[label="历史与其他场景"]')!.textContent).toContain("before-garden");
    const stale=[...browser.host.querySelectorAll<HTMLButtonElement>(".scene-card-select")].find(b=>b.textContent==="Chest old")!;
    expect(stale.disabled).toBe(true);expect(browser.host.querySelector<HTMLElement>(".scene-request")!.hidden).toBe(true);
    browser.deactivate();
  });
  it("retries failed thumbnails and does not change the active selection while generating them",async()=>{
    const stage=document.createElement("main");stage._pbrSelect=vi.fn();
    stage._pbrThumbnail=vi.fn().mockImplementationOnce(()=>{throw Error("GPU busy");}).mockReturnValue("data:image/png;base64,AA==");
    const call=vi.fn((method:string)=>Promise.resolve(method==="scene.capabilities"?{canWrite:true}:ok(method==="scene.list"?{scenes:[ref],truncated:false}:method==="scene.preview"?snapshot:{})));
    const browser=new SceneBrowser({call} as unknown as CadreBridge,stage,vi.fn().mockResolvedValue(true));document.body.append(browser.host);await browser.activate();
    await vi.waitFor(()=>expect(browser.host.querySelector(".scene-thumbnail")!.textContent).toBe("重试缩略图"));
    const calls=vi.mocked(stage._pbrSelect).mock.calls.length;
    browser.host.querySelector<HTMLButtonElement>(".scene-thumbnail")!.click();
    await vi.waitFor(()=>expect(browser.host.querySelector(".scene-thumbnail img")).not.toBeNull());
    expect(stage._pbrSelect).toHaveBeenCalledTimes(calls);
    browser.deactivate();browser.host.remove();
  });
  it("does not start extraction when a catalog arrives after deactivation",async()=>{
    const catalog=deferred<unknown>();
    const call=vi.fn((method:string)=>method==="scene.list"?catalog.promise:Promise.resolve(method==="scene.capabilities"?{canWrite:true}:ok({})));
    const preview=vi.fn();const browser=new SceneBrowser({call} as unknown as CadreBridge,document.createElement("main"),preview);
    const activation=browser.activate();browser.deactivate();catalog.resolve(ok({scenes:[ref],truncated:false}));await activation;
    expect(call.mock.calls.map(c=>c[0])).not.toContain("scene.preview");expect(preview).not.toHaveBeenCalled();
  });
  it("captures instructions with the asset and prevents duplicate handoffs while extracting",async()=>{
    const extraction=deferred<unknown>();let reads=0;
    const call=vi.fn((method:string)=>{
      if(method==="scene.list")return Promise.resolve(ok({scenes:[ref],truncated:false}));
      if(method==="scene.capabilities")return Promise.resolve({canWrite:true});
      if(method==="scene.preview")return ++reads===1?Promise.resolve(ok(snapshot)):extraction.promise;
      return Promise.resolve(method==="scene.improve"?{sent:true}:ok({}));
    });
    const browser=new SceneBrowser({call} as unknown as CadreBridge,document.createElement("main"),vi.fn().mockResolvedValue(true));await browser.activate();
    const view=browser.host.querySelector<HTMLSelectElement>('[aria-label="资产浏览方式"]')!;view.value="nodes";view.dispatchEvent(new Event("change"));
    const checkbox=browser.host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;checkbox.checked=true;checkbox.dispatchEvent(new Event("change"));
    const prompt=browser.host.querySelector("textarea")!;prompt.value="wood grain";
    const send=[...browser.host.querySelectorAll("button")].find(b=>b.textContent==="交给 AI 改进")!;send.click();
    prompt.value="new request";checkbox.dispatchEvent(new Event("change"));expect(send.disabled).toBe(true);send.click();
    extraction.resolve(ok(snapshot));await vi.waitFor(()=>expect(call.mock.calls.some(c=>c[0]==="scene.improve")).toBe(true));
    const args=call.mock.calls as unknown as [string,{prompt:string}][];expect(args.find(c=>c[0]==="scene.improve")![1].prompt).toBe("wood grain");expect(reads).toBe(2);
  });
});
