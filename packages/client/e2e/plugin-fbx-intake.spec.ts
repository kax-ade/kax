import { test, expect } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

const fixtures = new URL("../../../plugins/game-design/fixtures/fbx/",import.meta.url);
const service = new URL("../../../plugins/game-design/service.mjs",import.meta.url);
const sha = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Actual Node-service IPC. Only the native-authenticated authority boundary is explicitly doubled. */
async function callService(root:string,method:string,params:unknown):Promise<unknown> {
  const child = spawn(process.execPath,[fileURLToPath(service)],{stdio:["pipe","pipe","pipe"]});
  let output = Buffer.alloc(0),stderr = "";
  const timer = setTimeout(() => child.kill(),5000);
  try {
    return await new Promise((resolve,reject) => {
      child.once("error",reject);
      child.once("exit",() => reject(new Error(`FBX test service ended before replying: ${stderr}`)));
      child.stderr.on("data",chunk => { stderr += chunk; });
      child.stdout.on("data",chunk => {
        output = Buffer.concat([output,chunk]);
        if (output.length > 8 * 1024 * 1024 + 8) { reject(new Error("Oversized test IPC reply.")); return; }
        if (output.length < 8 || output.length < 8 + output.readUInt32BE(0) + output.readUInt32BE(4)) return;
        const result = JSON.parse(output.subarray(8,8+output.readUInt32BE(0)).toString());
        resolve(result.ok ? {ok:true,value:result.ok.value} : {ok:false,error:result.err});
      });
      const body = Buffer.from(JSON.stringify({id:"fbx-browser",op:method,workspace:root,can_write:method === "model.fbx.import",body:{params}}));
      const header = Buffer.alloc(8); header.writeUInt32BE(body.length,0);
      child.stdin.write(Buffer.concat([header,body]));
    });
  } finally { clearTimeout(timer); child.kill(); }
}

async function fixture(page:Page,source:string) {
  const root = mkdtempSync(join(tmpdir(),"cadre-fbx-browser-"));
  mkdirSync(join(root,"assets"));mkdirSync(join(root,"data"));
  const original = readFileSync(new URL(source,fixtures));
  writeFileSync(join(root,"assets/person.fbx"),original);
  writeFileSync(join(root,"assets/checker.png"),readFileSync(new URL("checker.png",fixtures)));
  writeFileSync(join(root,"assets/00-existing.glb"),readFileSync(new URL("humanoid-converted.glb",fixtures)));
  writeFileSync(join(root,".cadre-game.json"),JSON.stringify({version:1,id:"fbx-browser",title:"FBX test",engine:"web",notes:"NOTES.md",references:[]}));
  const catalogue = '{"things":[]}\n';writeFileSync(join(root,"data/things.json"),catalogue);
  const calls:{method:string;params:Record<string,unknown>}[] = [],errors:string[] = [];
  await page.route("**/__fbx-fixture-rpc",async route => {
    try {
      const request = route.request().postDataJSON() as {method:string;params:Record<string,unknown>};calls.push(request);
      let result:unknown;
      if (request.method === "pbr.list") {
        const paths = ["assets/00-existing.glb","assets/person.fbx"];
        try { paths.push(...readdirSync(join(root,"assets/imported/models")).map(name => `assets/imported/models/${name}`)); } catch { /* Not imported yet. */ }
        result = {files:paths.map(relative => ({relative,kind:relative.endsWith(".fbx")?"fbx":"glb"})),truncated:false};
      } else if (request.method === "pbr.read") {
        const path = String(request.params.path);
        if (!/^assets\/(?:00-existing\.glb|imported\/models\/[a-f0-9]{64}\.glb)$/.test(path)) throw new Error("Only existing/actual imported GLBs may reach the renderer.");
        result = {path,base64:readFileSync(join(root,path)).toString("base64")};
      } else result = await callService(root,request.method,request.params);
      await route.fulfill({json:result});
    } catch(error) { errors.push(String(error));await route.fulfill({status:500,body:String(error)}); }
  });
  return {root,original,catalogue,calls,errors,dispose:() => rmSync(root,{recursive:true,force:true})};
}

for (const [source,mode,width] of [["humanoid-embedded.fbx","dark",1920],["humanoid-sidecar.fbx","light",1920],["humanoid-embedded.fbx","dark",1280]] as const) {
  test(`actual ${source} converts in the opaque plugin worker, imports its exact bytes and plays offline actions (${mode}, ${width})`,async({page}) => {
    page.on("console",message => { if(message.type() === "error") console.log("FBX browser:",message.text()); });
    page.on("pageerror",error => console.log("FBX pageerror:",error.message));
    await page.setViewportSize({width,height:1080});
    const f = await fixture(page,source);
    try {
      await gotoScenario(page,"buddy-fbx-intake",{query:{mode}});
      const frame = page.locator("[data-cadre-plugin-pane] iframe").contentFrame(),viewer = frame.getByTestId("3d-previewer"),panel = frame.getByRole("region",{name:"Game model actions"});
      await expect(viewer).toHaveAttribute("data-pbr-ready","1");
      if(mode === "light") await expect(viewer).not.toHaveClass(/dark/);
      else await expect(viewer).toHaveClass(/dark/);
      await viewer.getByRole("option",{name:/^assets\/person.fbx/}).click();
      await expect(panel.getByRole("button",{name:"Convert and preview FBX",exact:true})).toBeVisible();
      await expect(panel.getByRole("button",{name:"Import separate GLB",exact:true})).toHaveCount(0);
      expect(f.calls.some(call => call.method === "pbr.read" && String(call.params.path).endsWith(".fbx"))).toBe(false);
      await panel.getByRole("button",{name:"Convert and preview FBX",exact:true}).click();
      await expect(viewer).toHaveAttribute("data-pbr-preview","1");
      await expect(panel.getByRole("button",{name:"Import separate GLB",exact:true})).toBeVisible();
      expect(f.calls.some(call => call.method === "model.fbx.import")).toBe(false);
      await page.screenshot({path:`screenshots/fbx-intake-${source}-${mode}-${width}.png`});
      await panel.getByRole("button",{name:"Import separate GLB",exact:true}).click();
      const confirmation = page.getByRole("dialog");await expect(confirmation).toBeVisible();
      expect(f.calls.some(call => call.method === "model.fbx.import")).toBe(false);
      await confirmation.getByRole("button",{name:/allow|confirm|continue/i}).last().click();
      await expect(panel.getByRole("button",{name:"Open imported GLB for offline actions",exact:true})).toBeVisible();
      const input = f.calls.find(call => call.method === "model.fbx.import")!.params;
      const converted = Buffer.from(String(input.base64),"base64"),version = sha(converted),path = `assets/imported/models/${version}.glb`;
      expect(input.sha256).toBe(version);expect(input.size).toBe(converted.length);
      expect(readFileSync(join(f.root,path))).toEqual(converted);
      expect(readFileSync(join(f.root,"assets/person.fbx"))).toEqual(f.original);
      expect(readFileSync(join(f.root,"data/things.json"),"utf8")).toBe(f.catalogue);
      await panel.getByRole("button",{name:"Open imported GLB for offline actions",exact:true}).click();
      await expect(viewer).toHaveAttribute("data-pbr-model",path);
      await expect(panel.getByText("22 skin joints · 0 clips",{exact:true})).toBeVisible();
      await panel.getByText("Offline action library · 252 free motions",{exact:true}).click();
      await panel.getByLabel("Search offline actions",{exact:true}).fill("sword");
      await panel.getByRole("button",{name:"Search offline actions",exact:true}).click();
      await panel.getByRole("button",{name:"Preview Sword Attack",exact:true}).click();
      await expect(viewer).toHaveAttribute("data-pbr-preview","1");
      await expect(viewer.getByLabel("Animation clip",{exact:true})).toContainText("ual1-sword-attack");
      const time = viewer.getByLabel("Animation time",{exact:true});
      await expect(time).toHaveAttribute("data-time",/^\d+\.\d+$/);
      const before = Number(await time.getAttribute("data-time"));
      expect(Number.isFinite(before)).toBe(true);
      await expect.poll(async () => { const value = Number(await time.getAttribute("data-time")); return Number.isFinite(value) && value > before; }).toBe(true);
      const preview = f.calls.find(call => call.method === "model.preview")!;
      expect(preview.params.path).toBe(path);expect(preview.params.expectedVersion).toBe(version);
      await page.screenshot({path:`screenshots/fbx-action-${mode}-${width}.png`});
      await viewer.getByRole("option",{name:/^assets\/person.fbx/}).click();
      await expect(panel.getByRole("button",{name:"Open retained converted GLB",exact:true})).toBeVisible();
      expect(f.errors).toEqual([]);
      expect(readFileSync(join(f.root,path))).toEqual(converted);
      expect(readFileSync(join(f.root,"data/things.json"),"utf8")).toBe(f.catalogue);
    } finally { f.dispose(); }
  });
}
