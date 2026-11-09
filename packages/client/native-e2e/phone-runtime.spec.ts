import { test, expect, type BrowserContext } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sources = ["game_export/tests.rs", "game_export/fixtures/phone-game.html", "game_export/phone.rs", "game_export/phone-runtime.js", "game_export/native.rs", "game_export/capture.rs", "game_export/slim.rs", "game_export/touch.rs", "touch_controls/mod.rs"];
type Manifest = { sources: Record<string,string>; artifacts: Record<string,{files:Record<string,string>;sha256:string}> };
async function serve(mode: string) {
  const directory = process.env.CADRE_PHONE_RUNTIME_ARTIFACT;
  if (!directory) throw Error("Set CADRE_PHONE_RUNTIME_ARTIFACT to the private path printed by the native producer.");
  const manifest = JSON.parse(readFileSync(join(directory,"manifest.json"),"utf8")) as Manifest;
  const root = fileURLToPath(new URL("../../../crates/cadred/src/",import.meta.url));
  expect(Object.keys(manifest.sources).sort()).toEqual([...sources].sort());
  for (const name of sources) expect(sha(readFileSync(join(root,name)))).toBe(manifest.sources[name]);
  const artifact = manifest.artifacts[mode];
  expect(sha(readFileSync(join(directory,`${mode}.zip`)))).toBe(artifact.sha256);
  const files = new Map<string,Buffer>();
  for (const [name,digest] of Object.entries(artifact.files)) {
    const bytes = readFileSync(join(directory,mode,name));expect(sha(bytes)).toBe(digest);files.set(`/${name}`,bytes);
  }
  const server = createServer((request,response) => {
    const path = new URL(request.url ?? "/","http://localhost").pathname.replace(/^\/[a-f0-9]{32}\//,"/");
    const bytes = files.get(path);if (!bytes) { response.writeHead(404);response.end();return; }
    response.writeHead(200,{"Content-Type":path.endsWith(".js")?"text/javascript; charset=utf-8":"text/html; charset=utf-8","Cache-Control":"no-store","Content-Security-Policy":"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"});response.end(bytes);
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address = server.address();if (!address || typeof address === "string") throw Error("No isolated export listener");
  return {server,origin:`http://127.0.0.1:${address.port}`};
}
async function close(server: Server) {
  server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
}
async function cleanup(context: BrowserContext | undefined, server: Server) {
  const results = await Promise.allSettled([context?.close(),close(server)]);
  const errors = results.flatMap(result=>result.status === "rejected"?[result.reason]:[]);
  if (errors.length) throw new AggregateError(errors,"Phone proof cleanup failed");
}
// These clocks simulate browser delivery intervals. They do not emulate phone hardware.
function installClock() {
  const pending = new Map<number,FrameRequestCallback>();let id=0,time=0;
  window.requestAnimationFrame=callback=>{pending.set(++id,callback);return id;};
  window.cancelAnimationFrame=value=>{pending.delete(value);};
  const native=window.requestAnimationFrame;
  Object.assign(window,{phoneClock:{native,step(ms:number){time+=ms;for(const [id,callback] of [...pending])if(pending.delete(id))callback(time);},size:()=>pending.size}});
}
for (const mode of ["static","slim"]) {
  test(`${mode} actual export installs before game code and window taps render in the browser`,async({browser},info)=>{
    const {server,origin}=await serve(mode);let context:BrowserContext|undefined;
    try {
      context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
      const page=await context.newPage();await page.goto(`${origin}/index.html`);
      expect(await page.evaluate(()=>Reflect.get(window,"phoneReadyBeforeGame"))).toBe(true);
      await expect(page.locator("html")).toHaveCSS("touch-action","manipulation");
      await page.locator("#clearing").tap();await expect(page.locator("output")).toHaveText("Window taps: 1");
      await page.screenshot({path:info.outputPath(`${mode}-tap.png`)});
      await page.locator("html").evaluate(element=>element.classList.add("specific"));
      await expect(page.locator("html")).toHaveCSS("touch-action","none");
    } finally { await cleanup(context,server); }
  });
  test(`${mode} actual runtime simulates120/144/60/90/100Hz, fine pointers and native clock standdown`,async({browser})=>{
    const {server,origin}=await serve(mode);let context:BrowserContext|undefined;
    try {
      for(const hz of [60,90,100,120,144]) {
        context=await browser.newContext({isMobile:true,hasTouch:true});await context.addInitScript(installClock);
        const page=await context.newPage();await page.goto(`${origin}/index.html`);
        const result=await page.evaluate(hz=>{
          const clock=Reflect.get(window,"phoneClock") as {native:typeof requestAnimationFrame;step:(ms:number)=>void;size:()=>number};
          const seen:number[]=[],cohort:number[]=[];let first:number,second:number;
          const a=(time:number)=>{seen.push(time);first=requestAnimationFrame(a);};
          const b=(time:number)=>{cohort.push(time);second=requestAnimationFrame(b);};
          first=requestAnimationFrame(a);second=requestAnimationFrame(b);
          for(let i=0;i<60;i++)clock.step(1000/hz);seen.length=0;cohort.length=0;
          for(let i=0;i<120;i++)clock.step(1000/hz);
          cancelAnimationFrame(first);cancelAnimationFrame(second);
          return {count:seen.length,cohort,seen,pending:clock.size(),wrapped:clock.native!==requestAnimationFrame};
        },hz);
        expect(result.wrapped).toBe(true);expect(result.count).toBe(hz>=120?60:120);expect(result.seen).toEqual(result.cohort);expect(result.pending).toBe(0);
        await context.close();context=undefined;
      }
      context=await browser.newContext({hasTouch:false});await context.addInitScript(installClock);
      let page=await context.newPage();await page.goto(`${origin}/index.html`);
      expect(await page.evaluate(()=>Reflect.get(window,"phoneClock").native===requestAnimationFrame)).toBe(true);
      await context.close();context=undefined;
      context=await browser.newContext({isMobile:true,hasTouch:true});await context.addInitScript(installClock);
      page=await context.newPage();await page.goto(`${origin}/0123456789abcdef0123456789abcdef/index.html`);
      expect(await page.evaluate(()=>Reflect.get(window,"phoneReadyBeforeGame"))).toBe(false);
      expect(await page.evaluate(()=>Reflect.get(window,"phoneClock").native===requestAnimationFrame)).toBe(true);
    } finally { await cleanup(context,server); }
  });
}
