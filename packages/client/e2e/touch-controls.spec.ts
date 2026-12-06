// Actual browser/runtime integration; page/layout are explicit static test fixtures.
import { readFileSync } from "node:fs";
import { test, expect } from "./_fixtures.js";
const runtime = readFileSync(new URL("../../../plugins/game-export/native/src/touch_controls/runtime.js", import.meta.url), "utf8");
const layout = {stick:["KeyW","KeyD","KeyS","KeyA"],buttons:[{id:"jump",key:"Space",labels:["Jump","跳跃","ジャンプ"],hidden:false},{id:"also",key:"Space",labels:["Also","也跳跃","もう一つ"],hidden:false}]};
async function game(page: import("@playwright/test").Page) {
  await page.route("http://touch-controls.test/**", route => {
    if(new URL(route.request().url()).pathname === "/runtime.js") return route.fulfill({contentType:"text/javascript; charset=utf-8",body:`(()=>{const layout=${JSON.stringify(layout)};${runtime}\n})()`});
    const html=readFileSync(new URL("../../../plugins/game-export/native/src/touch_controls/fixture.html",import.meta.url),"utf8");
    return route.fulfill({contentType:"text/html; charset=utf-8",body:html.replace("</body>",'<script src="runtime.js" defer></script></body>')});
  });
  await page.goto("http://touch-controls.test/?lang=zh");
}
test("touch fingers share keys, release after cancellation and render localized controls",async({browser})=>{
  const context=await browser.newContext({viewport:{width:844,height:390},hasTouch:true,isMobile:true,deviceScaleFactor:1});
  const page=await context.newPage();await game(page);
  const jump=page.getByRole("button",{name:"跳跃",exact:true}),also=page.getByRole("button",{name:"也跳跃",exact:true});
  await expect(jump).toBeVisible();const a=await jump.boundingBox(),b=await also.boundingBox();expect(a).toBeTruthy();expect(b).toBeTruthy();
  const cdp=await context.newCDPSession(page);const p1={x:a!.x+a!.width/2,y:a!.y+a!.height/2,id:1},p2={x:b!.x+b!.width/2,y:b!.y+b!.height/2,id:2};
  await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[p1]});
  await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[p1,p2]});
  await expect.poll(()=>page.evaluate(()=> (window as unknown as {keys:unknown[]}).keys)).toEqual([["keydown","Space","CANVAS"]]);
  await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[p2]});
  expect(await page.evaluate(()=> (window as unknown as {keys:unknown[]}).keys)).toHaveLength(1);
  await cdp.send("Input.dispatchTouchEvent",{type:"touchCancel",touchPoints:[]});
  await expect.poll(()=>page.evaluate(()=> (window as unknown as {keys:unknown[]}).keys)).toEqual([["keydown","Space","CANVAS"],["keyup","Space","CANVAS"]]);
  await page.screenshot({path:"screenshots/touch-controls-wide.png"});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:"screenshots/touch-controls-narrow.png"});
  await context.close();
});
test("fine pointer pages leave the game unobscured",async({page})=>{
  await game(page);await expect(page.getByRole("button",{name:"跳跃",exact:true})).toBeHidden();
  expect(await page.evaluate(()=> (window as unknown as {keys:unknown[]}).keys)).toEqual([]);
});
