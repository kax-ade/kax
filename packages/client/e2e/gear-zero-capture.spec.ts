import { test, expect } from "@playwright/test";
import { createRequire } from "node:module";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { runCapture } from "../../../plugins/gear-zero-shared/capture.mjs";
import { captureGamePage, observeGame, validateFrame } from "../../../plugins/gear-zero-shared/capture-page.mjs";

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

for (const variant of ["native-en", "multilingual-root", "rendition", "missing-script", "missing-wasm", "missing-pck", "loop"] as const) {
  test(`English frozen entry: ${variant}`, async ({ browser }, info) => {
    const root = info.outputPath("playable"), report = info.outputPath("language.json");
    await mkdir(root + "/en", { recursive: true });
    const native = variant === "native-en", multilingual = variant === "multilingual-root";
    await writeFile(info.outputPath("language-input.json"), JSON.stringify({ language: native ? "en" : "zh", supportedLanguages: ["zh", "en"], englishEntry: "auto" }));
    await writeFile(root + "/index.html", `${canvas}<script src="game.js"></script>`);
    await writeFile(root + "/game.js", paint);
    if (!native && !multilingual) await writeFile(root + "/en/index.html", variant === "loop" ? '<script>location.replace(location.href)</script>' : `${canvas}<base href="../"><script src="${variant === "missing-script" ? "missing.js" : "game.js"}"></script>${["missing-wasm", "missing-pck"].includes(variant) ? `<script>fetch('missing.${variant.split('-')[1]}')</script>` : ""}`);
    const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
    const connection = { connectOverCDP: async () => ({ newContext: async (options: any) => { const context = await browser.newContext(options); contexts.push(context); return context; }, close: async () => { for (const context of contexts) await context.close(); } }) };
    await runCapture(connection, PNG, root, report, "test-endpoint", "web", true);
    const result = JSON.parse(await readFile(report, "utf8"));
    expect(result.entry).toBe(native || multilingual ? "index.html" : "en/index.html");
    expect(result.rendition).toBe(!native && !multilingual);
    expect(result.ready).toBe(["native-en", "multilingual-root", "rendition"].includes(variant));
    if (!result.ready) expect(result.error).toMatch(/HTTP 404|Navigation|navigation|timeout|Timeout|ERR_/);
  });
}

// Chromium acknowledges closing a page that is still navigating and then leaves it open, so a
// capture that stopped a redirect loop used to hang in page.close() until the outer deadline. One
// capture alone almost never loses that race (1 in 300 under CPU load locally); sixteen sharing a
// browser lost it on all nine runs measured without the fix (one worker and eight), and won it on
// every run with it. A capture is given 8 s, not the test's 30: a hang must read as a wrong outcome
// here, not as a timeout that names nothing.
test("redirect loops end promptly even with captures running side by side", async ({ browser }, info) => {
  const server = createServer((_, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<script>location.replace(location.href)</script>"); });
  const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
  try {
    await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok));
    for (let i = 0; i < 16; i++) contexts.push(await browser.newContext());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const outcomes = await Promise.all(contexts.map(async (context, i) => Promise.race([
      captureGamePage(await context.newPage(), url, join(info.outputPath(), `loop-${i}.png`), PNG, { timeoutMs: 20000 }).then(() => "captured", (error: Error) => error.message),
      new Promise(resolve => { setTimeout(() => resolve("still capturing after 8 s"), 8000).unref(); }),
    ])));
    expect(outcomes).toEqual(Array(16).fill("Game navigation loop: more than 8 document loads"));
  } finally {
    server.closeAllConnections(); server.close();
    // A context that did hang may not close either; the worker's browser takes it down.
    await Promise.race([Promise.all(contexts.map(c => c.close().catch(() => {}))), new Promise(resolve => { setTimeout(resolve, 5000).unref(); })]);
  }
});

test("Godot WebGL2 framebuffer copies count only when presented on the canvas", async ({ page }) => {
  await page.setContent(canvas);
  await page.evaluate(observeGame);
  const result = await page.evaluate(() => {
    const gl = document.querySelector("canvas")!.getContext("webgl2")!;
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer);
    const returned = gl.blitFramebuffer(0, 0, 1280, 720, 0, 0, 1280, 720, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    const state = (window as any).__cadreFrame;
    const offscreen = state.draws;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, 1280, 720, 0, 0, 1280, 720, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    const visible = state.draws;
    (gl.canvas as HTMLCanvasElement).remove();
    gl.blitFramebuffer(0, 0, 1280, 720, 0, 0, 1280, 720, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    return { offscreen, visible, detached: state.draws, returned };
  });
  expect(result).toEqual({ offscreen: 0, visible: 1, detached: 1, returned: undefined });
});
