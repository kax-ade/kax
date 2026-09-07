import { describe, expect, it, vi } from "vitest";
import { SceneBrowser } from "../../../../plugins/3d-previewer/scene-browser.js";
import type { CadreBridge } from "@cadre/plugin-frame-runtime";

const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return {promise, resolve}; };
const ref = {projectId:".",path:"scene.tscn",isMain:true};
const snapshot = {file:".cadre/preview.glb",fingerprint:"abc",nodes:[{path:"Chest",name:"Chest",type:"Node3D",meshes:1,visible:true,materials:[]}],next:null,total:1,groups:[],scripts:[],warnings:[]};
const ok = (value:unknown) => ({ok:true,value});

describe("scene browser asynchronous selection",()=>{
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
    const browser=new SceneBrowser({call} as unknown as CadreBridge,document.createElement("main"),vi.fn());await browser.activate();
    const checkbox=browser.host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;checkbox.checked=true;checkbox.dispatchEvent(new Event("change"));
    const prompt=browser.host.querySelector("textarea")!;prompt.value="wood grain";
    const send=[...browser.host.querySelectorAll("button")].find(b=>b.textContent==="交给 AI 改进")!;send.click();
    prompt.value="new request";checkbox.dispatchEvent(new Event("change"));expect(send.disabled).toBe(true);send.click();
    extraction.resolve(ok(snapshot));await vi.waitFor(()=>expect(call.mock.calls.some(c=>c[0]==="scene.improve")).toBe(true));
    const args=call.mock.calls as unknown as [string,{prompt:string}][];expect(args.find(c=>c[0]==="scene.improve")![1].prompt).toBe("wood grain");expect(reads).toBe(2);
  });
});
