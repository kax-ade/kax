import { expect, open, test } from "nsh/test";
import {assetLibrary,assetsId,type AssetTab} from "./src/assetLibrary";

const tab:AssetTab={kind:"assets",id:"a",root:"C:/art",machineId:"desk",projectKey:"pond",version:"1",origin:"local",title:"Library"};
const buildId="10000000-0000-4000-8000-000000000001";
const common={environment:"https://gearzero.ai",viewGeneration:3};
const purchase={...common,assetId:"genasset_tree",token:"forged",cost:0};
const quote={assetId:purchase.assetId,cost:7,coins:20,accountId:"user",server:common.environment,token:"b".repeat(32)};
function fixture(){
  const sent:{method:string;params:unknown}[]=[];
  let active=true;
  const host=assetLibrary(()=>active,()=>{throw Error("Unexpected frame dispatch");},(_tab,_instance,method,raw)=>{
    sent.push({method,params:JSON.parse(raw)});
    return String(sent.length);
  });
  const answer=(value:unknown)=>host.receive("local",{type:"plugin.result",requestId:String(sent.length),pluginId:assetsId,
    contributionId:assetsId+".editor",instanceId:"editor",context:{machineId:"desk",workspacePath:"C:/art"},result:{ok:true,value}});
  return {host,sent,answer,disable:()=>{active=false;}};
}

test("purchase sends only the fresh daemon token once and never retries a lost response",async()=>{
  const {host,sent,answer}=fixture();
  const result=host.review(tab,"editor","assets.purchase",purchase);
  expect(sent).toEqual([{method:"purchase.quote",params:{...common,assetId:purchase.assetId}}]);
  answer(quote);
  await Promise.resolve();
  const prompt=host.prompt()!;
  expect(prompt.text).toContain("Spend exactly 7 Gear Zero coins");
  expect(prompt.text).toContain("Account: user (user)");
  expect(prompt.text.includes(quote.token)).toBe(false);
  prompt.finish(true);
  prompt.finish(true);
  await Promise.resolve();
  expect(sent[1]).toEqual({method:"purchase.confirm",params:{...common,token:quote.token}});
  host.cancel("editor");
  await expect(result).rejects.toThrow("unavailable");
  expect(sent.length).toBe(2);
});

test("a refused, superseded or revoked purchase cannot submit",async()=>{
  for(const mode of ["decline","closed","revoked","reset"]){
    const {host,sent,answer,disable}=fixture();
    const result=host.review(tab,"editor","assets.purchase",purchase);
    answer(quote);
    await Promise.resolve();
    const prompt=host.prompt()!;
    if(mode==="closed")host.cancel("editor");
    if(mode==="reset")host.cancelReview("editor");
    if(mode==="revoked")disable();
    prompt.finish(mode!=="decline");
    expect((await result as {ok:boolean}).ok).toBe(false);
    expect(host.prompt()).toBeNull();
    expect(sent.length).toBe(1);
  }
});

test("allowance rejects a mismatched native build before asking",async()=>{
  const {host,sent,answer}=fixture();
  const result=host.review(tab,"editor","generation.grant",{...common,buildId,limit:30});
  answer({...quote,limit:30,spent:3,held:2,remaining:25,sessionId:"build:"+buildId,
    build:{machineId:"other",project:"C:/art",id:buildId,title:"Fir",owner:"user"}});
  await expect(result).rejects.toThrow("Invalid native build");
  expect(host.prompt()).toBeNull();
  expect(sent.length).toBe(1);
});

test("native build review shows the exact budget and requires a decision despite standing consent",async()=>{
  const app=await open("./AssetReview.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:grant");
  await app.wait(50);
  expect(app.texts().join(" ")).toContain("Already spent: 3; held: 2; remaining after grant: 25");
  expect(app.texts().join(" ")).toContain("Project: C:/art");
  await app.press("id:allow-library");
  await app.wait(50);
  expect(app.texts()).toContain("allowance.confirm");
});

test("Escape declines a library purchase",async()=>{
  const app=await open("./AssetReview.fixture.tsx",{platform:"windows",width:970,height:820});
  await app.press("id:buy");
  await app.wait(50);
  expect(app.layout("id:allow-library")).not.toBeNull();
  await app.keyboard.press("escape");
  await app.wait(50);
  expect(app.texts()).toContain("Declined");
});
