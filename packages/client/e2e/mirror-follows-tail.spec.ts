/**
 * **A live mirrored session follows its new output** - against a real daemon tailing a real Claude
 * transcript that grows, which is the only place the defect shows.
 *
 * The report: in a mirrored session (a conversation running in a terminal, read by CADRE), new
 * output stopped scrolling into view. Measured here before the fix: a prompt followed fine, but the
 * next update *within* the round - a tool call, its result, more text - left the pane 700px above
 * the end for good. The round-history view swaps the live round for its re-read copy, the content
 * shrinks and regrows within a frame, and the browser's clamp of `scrollTop` was read as the reader
 * scrolling up (`readerScrollInput` in `Transcript.tsx`). Scenario fixtures cannot pose it: their
 * round index never changes, so nothing swaps.
 *
 * The other two cases are the guard on the fix: a reader who really scrolls up is left where they
 * are - including when their first wheel lands while output is still arriving, which is the moment
 * the transcript is still following and has to tell their scroll from a clamp.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./_fixtures.js";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  control,
  idleProcess,
  interceptingProxy,
  startDaemon,
  writeClaudeTranscript,
  writeLivenessEntry,
  type InterceptingProxy,
  type RunningDaemon,
} from "../src/test-support/rust-daemon.js";
import { startDistServer, type DistServer } from "./_dist-server.js";

let dist: DistServer;
test.beforeAll(async () => { dist = await startDistServer(); });
test.afterAll(async () => { await dist.close(); });

/** The transcript a terminal `claude` writes, as far as the mirror reads it, and a way to grow it. */
function liveTranscript(home: string, cwd: string) {
  const sessionId = randomUUID();
  writeClaudeTranscript(home, { sessionId, cwd, assistantText: "Opening answer." });
  const file = join(home, ".claude", "projects", cwd.replace(/[:\\/.]/g, "-"), `${sessionId}.jsonl`);
  let next = 10;
  let parent = "u-2";
  const line = (type: "user" | "assistant", message: unknown) => {
    const uuid = `u-${next++}`;
    appendFileSync(file, `${JSON.stringify({ uuid, parentUuid: parent, type, cwd, sessionId, timestamp: new Date().toISOString(), message })}\n`);
    parent = uuid;
  };
  const text = (words: string, times: number) => ({ id: `m-${next}`, role: "assistant", content: [{ type: "text", text: `${words} `.repeat(times) }] });
  return {
    sessionId,
    prompt(text_: string) { line("user", { role: "user", content: text_ }); },
    reply(words: string, times = 40) { line("assistant", text(words, times)); },
    /** A tool call and its result, mid-turn: the update that used to strand the pane. */
    tool(command: string, output: string) {
      const id = `toolu_${next}`;
      line("assistant", { id: `m-${next}`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] });
      line("user", { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output }] });
    },
  };
}

let daemon: RunningDaemon | undefined;
let proxy: InterceptingProxy | undefined;
let holder: ReturnType<typeof idleProcess> | undefined;
let root: string | undefined;

test.afterEach(async () => {
  holder?.stop();
  await proxy?.close();
  await daemon?.stop();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  holder = undefined; proxy = undefined; daemon = undefined; root = undefined;
});

/** A machine with one conversation running in a terminal, opened in CADRE and read to the end. */
async function openLiveMirror(page: Page) {
  test.setTimeout(180_000);
  root = mkdtempSync(join(tmpdir(), "cadre-mirror-follow-"));
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const transcript = liveTranscript(home, cwd);
  for (let i = 0; i < 8; i++) {
    transcript.prompt(`Earlier prompt ${i}`);
    transcript.reply(`Earlier reply ${i}.`, 60);
  }
  // Something alive holding the conversation, so it reads as running in a terminal.
  holder = idleProcess();
  writeLivenessEntry(home, { pid: holder.pid, sessionId: transcript.sessionId, cwd });

  daemon = await startDaemon({ mirror: true, home });
  const ctl = await control(daemon.url, "mirror-follow", "Mirror Follow");
  ctl.send({ type: "project.add", machineId: "local", path: cwd, requestId: "mirror-follow-add" });
  await expect.poll(() => ctl.events().some((e) => e.type === "project.lifecycle"), { timeout: 30_000 }).toBe(true);
  ctl.close();
  proxy = await interceptingProxy(daemon.url, (message) => message);

  await page.addInitScript(([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify({ daemonUrl: proxy.url, userId: "mirror-follow", name: "Mirror Follow", servers: [], pinnedWorkspaces: [] })] as const);
  await page.goto(`${dist.origin}/index.html`);
  await page.getByText("started outside cadre").first().click({ timeout: 60_000 });
  const viewport = page.locator("[role=log]").first();
  await expect(viewport).toContainText("Earlier prompt 7", { timeout: 30_000 });
  const fromEnd = () => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(fromEnd, { message: "the pane did not open at the end" }).toBeLessThanOrEqual(32);
  return { transcript, viewport, fromEnd };
}

test.describe.serial("a live mirrored session", () => {
  test("follows new output through a tool call in the middle of a turn", async ({ page }) => {
    const { transcript, viewport, fromEnd } = await openLiveMirror(page);
    transcript.prompt("A new prompt typed in the terminal");
    transcript.reply("The first paragraph of the new reply.");
    await expect(viewport).toContainText("The first paragraph of the new reply", { timeout: 30_000 });
    await expect.poll(fromEnd).toBeLessThanOrEqual(32);

    // The viewport's geometry per frame and every `scroll` event, printed if the assertion fails: two
    // interleavings of this defect were only told apart by reading exactly this.
    await viewport.evaluate((el) => {
      const log: string[] = [];
      (window as unknown as { __trace: string[] }).__trace = log;
      let last = ""; const t0 = performance.now();
      const sample = () => { const now = `${el.scrollTop}/${el.scrollHeight}/${el.clientHeight}`; if (now !== last) { const t = el.textContent ?? ""; log.push(`${Math.round(performance.now() - t0)} frame ${now} chars=${t.length} tool=${t.includes("ls -la")} first=${t.includes("The first paragraph")} after=${t.includes("after the tool call")} kids=${el.querySelectorAll("*").length}`); last = now; } requestAnimationFrame(sample); };
      requestAnimationFrame(sample);
      el.addEventListener("scroll", () => log.push(`${Math.round(performance.now() - t0)} scroll ${el.scrollTop}/${el.scrollHeight}`));
    });
    transcript.tool("ls -la", "file-a\nfile-b");
    transcript.reply("The paragraph after the tool call.");
    await expect(viewport).toContainText("The paragraph after the tool call", { timeout: 30_000 });
    // Held, not merely reached: the defect parked the pane and never came back.
    await page.waitForTimeout(2_000);
    const trace = (await page.evaluate(() => (window as unknown as { __trace: string[] }).__trace)).join("\n");
    expect(await fromEnd(), `the pane stopped following the session's new output\n${trace}`).toBeLessThanOrEqual(32);
  });

  test("leaves a reader who scrolled up where they are", async ({ page }) => {
    const { transcript, viewport, fromEnd } = await openLiveMirror(page);
    const box = (await viewport.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -1_500);
    await expect.poll(fromEnd).toBeGreaterThan(1_000);
    const top = await viewport.evaluate((el) => el.scrollTop);

    transcript.prompt("Output that arrives while the reader is reading history");
    transcript.tool("git status", "clean");
    transcript.reply("More output below the reader.");
    await expect(viewport).toContainText("More output below the reader", { timeout: 30_000 });
    await page.waitForTimeout(2_000);
    expect(await fromEnd(), "a reader reading history was pulled to the end").toBeGreaterThan(1_000);
    expect(Math.abs((await viewport.evaluate((el) => el.scrollTop)) - top)).toBeLessThanOrEqual(40);
  });

  test("lets go when the reader scrolls up while output is still arriving", async ({ page }) => {
    const { transcript, viewport, fromEnd } = await openLiveMirror(page);
    const box = (await viewport.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    // Output and the reader's first wheel in the same breath: the transcript is still following when
    // the wheel lands, so only the reader's input tells this scroll from a clamp.
    transcript.prompt("A prompt the reader scrolls away from");
    transcript.tool("npm test", "ok");
    transcript.reply("Output that keeps arriving.");
    await page.mouse.wheel(0, -900);
    await expect(viewport).toContainText("Output that keeps arriving", { timeout: 30_000 });
    await page.waitForTimeout(2_000);
    expect(await fromEnd(), "the reader's own scroll was undone").toBeGreaterThan(400);
  });
});

