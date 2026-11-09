import {test,expect} from "@playwright/test";
import {createServer} from "node:http";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
const sha=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
test("Chromium plays exact native preview and reviewed ZIP bytes through the generated external script",async({page})=>{
  const manifestDir=fileURLToPath(new URL("../../../crates/cadred",import.meta.url));
  const directory=join(tmpdir(),`cadre-touch-controls-${sha(Buffer.from(manifestDir)).slice(0,16)}`);
  const manifest=JSON.parse(readFileSync(join(directory,"manifest.json"),"utf8")) as {files:Record<string,string>;sources:Record<string,string>};
  const sourceNames=["touch_controls/runtime.js","touch_controls/mod.rs","touch_controls/fixture.html","game_export/touch.rs","game_export/capture.rs","game_export/native.rs","web_preview/snapshot.rs","web_preview/server.rs"];
  expect(Object.keys(manifest.sources).sort()).toEqual(sourceNames.sort());
  for(const source of sourceNames)expect(sha(readFileSync(join(manifestDir,"src",source)))).toBe(manifest.sources[source]);
  const files=new Map<string,Buffer>();for(const [name,digest]of Object.entries(manifest.files)){const bytes=readFileSync(join(directory,name));expect(sha(bytes)).toBe(digest);files.set('/'+name,bytes);}
  const requested:string[]=[];
  const server=createServer((request,response)=>{const path=new URL(request.url??"/","http://localhost").pathname,bytes=files.get(path);if(!bytes){response.writeHead(404);response.end();return;}requested.push(path);response.writeHead(200,{"Content-Type":path.endsWith('.js')?"text/javascript; charset=utf-8":path.endsWith('.html')?"text/html; charset=utf-8":"application/json","Content-Security-Policy":"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"});response.end(bytes);});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address();if(!address||typeof address==='string')throw new Error("No isolated test listener");
  try {
    await page.goto(`http://127.0.0.1:${address.port}/index.html?lang=zh`);
    const jump=page.getByRole("button",{name:"跳跃",exact:true});await expect(jump).toBeVisible();
    await jump.tap();await expect.poll(()=>page.evaluate(()=>(window as unknown as {keys:unknown[]}).keys)).toEqual([["keydown","Space","CANVAS"],["keyup","Space","CANVAS"]]);
    expect(requested).toContain('/cadre-touch-controls.js');
    await page.screenshot({path:"screenshots/touch-controls-native-wide.png"});
    await page.setViewportSize({width:390,height:844});await page.screenshot({path:"screenshots/touch-controls-native-narrow.png"});
  } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
});
