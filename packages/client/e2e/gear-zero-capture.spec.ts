import { test, expect } from "@playwright/test";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { captureGamePage, validateFrame } from "../../../plugins/gear-zero-shared/capture-page.mjs";

const { PNG } = createRequire(new URL("../../../plugins/gear-zero-sync/service.mjs", import.meta.url))("pngjs");
const canvas = '<style>body{margin:0}</style><canvas width="1280" height="720"></canvas>';
const paint = `const c=document.querySelector('canvas').getContext('2d');for(let y=0;y<720;y+=20)for(let x=0;x<1280;x+=20){c.fillStyle='hsl('+((x+y)%360)+' 70% 50%)';c.fillRect(x,y,20,20);}`;

for (const [name, html, failure] of [
  ["normal rendered game", `${canvas}<script>${paint}</script>`, null],
  ["slow loading waits for scene", `${canvas}<div id="loadStatus" style="position:fixed;top:0">Loading…</div><script>setTimeout(()=>{document.querySelector('#loadStatus').remove();${paint}},1300)</script>`, null],
  ["explicit start button enters game", `${canvas}<button style="position:fixed;inset:0" onclick="this.remove();${paint.replaceAll('"', '&quot;')}">Start game</button>`, null],
  ["permanent loading layer blocks", `${canvas}<div id="loadStatus" style="position:fixed;top:0">Loading…</div><script>${paint}</script>`, /Loading layer/],
  ["faded loader no longer blocks", `${canvas}<div style="opacity:0"><div class="loader">Loading…</div></div><script>${paint}</script>`, null],
  ["transparent HUD does not cover scene", `${canvas}<div style="position:fixed;inset:0">Score: 100</div><script>${paint}</script>`, null],
  ["transparent drawn HUD canvas is gameplay", `${canvas}<canvas id="hud" width="1280" height="720" style="position:fixed;inset:0"></canvas><script>${paint};document.querySelector('#hud').getContext('2d').fillText('Score: 100',20,20)</script>`, null],
  ["opaque splash blocks scene", `${canvas}<div style="position:fixed;inset:0;background:#345"></div><script>${paint}</script>`, /covered by an overlay/],
  ["optional external request may fail", `${canvas}<script>${paint};fetch('http://optional.test/score').catch(()=>{})</script>`, null],
  ["intentional local request abort may finish", `${canvas}<script>${paint};fetch('/cancelled.json').catch(()=>{})</script>`, null],
  ["missing local resource blocks", `${canvas}<script>${paint};fetch('/missing.json').catch(()=>{})</script>`, /HTTP 500/],
  ["black canvas blocks", `${canvas}<script>document.querySelector('canvas').getContext('2d').fillRect(0,0,1280,720)</script>`, /black, blank/],
  ["solid canvas blocks", `${canvas}<script>const c=document.querySelector('canvas').getContext('2d');c.fillStyle='red';c.fillRect(0,0,1280,720)</script>`, /single color/],
  ["runtime error blocks", `${canvas}<script>${paint};throw Error('engine broke')</script>`, /engine broke/],
  ["error page blocks", '<h1>Failed to load game</h1>', /Failed to load/],
  ["protocol must report ready", `${canvas}<script>GearZeroLoading.report('scene');${paint}</script>`, /loading phase/],
  ["offscreen draw is not gameplay", `<canvas width="1280" height="720" style="display:none"></canvas><script>${paint}</script>`, /No visible rendered/],
] as const) {
  test(`screenshot: ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.route("http://capture.test/**", route => route.request().url().endsWith("/cancelled.json") ? route.abort("aborted") : route.fulfill({ status: route.request().url().endsWith("/missing.json") ? 500 : 200, contentType: "text/html", body: html }));
    await page.route("http://optional.test/**", route => route.abort());
    const target = info.outputPath("game.png");
    const run = captureGamePage(page, "http://capture.test/", target, PNG, { timeoutMs: 4000, settleMs: 200 });
    if (failure) {
      await expect(run).rejects.toThrow(failure);
      await expect(readFile(target)).rejects.toThrow();
    } else {
      await run;
      const bytes = await readFile(target);
      expect(validateFrame(bytes, PNG).width).toBe(1280);
      await info.attach("captured-game", { body: bytes, contentType: "image/png" });
    }
  });
}

test("screenshot rejects corrupt PNG despite a valid signature", () => {
  expect(() => validateFrame(Buffer.from("89504e470d0a1a0a", "hex"), PNG)).toThrow();
});
