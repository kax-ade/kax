import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const phoneHtmlPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../plugins/web-preview-native/src/web_preview/phone.html",
);
const hasPlugins = existsSync(phoneHtmlPath);
if (!hasPlugins && process.env.CADRE_REQUIRE_PLUGINS === "1") {
  throw new Error(`Missing required plugin fixture: ${phoneHtmlPath}`);
}
const html = hasPlugins ? readFileSync(phoneHtmlPath, "utf8") : "";
const script = hasPlugins ? html.match(/<script>([\s\S]*?)<\/script>/)![1] : "";
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
type Sample = { sequence: number; frames: number; slowFrames: number; maxFrameMs: number; closed: boolean; errors: string[] };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** Execute the shipped inline wrapper; only browser scheduling and transport are controlled. */
function wrapper() {
  document.body.innerHTML = html.replace(/<script>[\s\S]*?<\/script>/, "");
  const game = document.querySelector<HTMLIFrameElement>("#game")!;
  const state = document.querySelector<HTMLElement>("#state")!;
  const stop = document.querySelector<HTMLButtonElement>("#stop")!;
  let source = "", hidden = false, now = 0;
  let animation: FrameRequestCallback | undefined;
  let tick: (() => void) | undefined;
  let resolveFetch: ((response: { ok: boolean }) => void) | undefined;
  let rejectFetch: ((error: Error) => void) | undefined;
  const samples: Sample[] = [];
  const beacon = vi.fn(() => true);
  const fetch = vi.fn((_url: string, options: { body: string }) => {
    samples.push(JSON.parse(options.body) as Sample);
    return new Promise<{ ok: boolean }>((resolve, reject) => { resolveFetch = resolve; rejectFetch = reject; });
  });
  // Keep navigation deterministic: tests explicitly deliver the real iframe's load event.
  Object.defineProperty(game, "src", { configurable: true, get: () => source, set: value => { source = value; } });
  Object.defineProperty(game.contentWindow, "requestAnimationFrame", { configurable: true, value: (callback: FrameRequestCallback) => { animation = callback; return 1; } });
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  runInNewContext(script, {
    document, crypto, Blob, TextEncoder, performance: { now: () => now },
    navigator: { userAgent: "Unverified wrapper fixture", sendBeacon: beacon },
    innerWidth: 390, innerHeight: 844, fetch,
    setInterval: (callback: () => void) => { tick = callback; return 1; },
    clearInterval: () => { tick = undefined; }, setTimeout: () => 2,
    addEventListener: (type: string, listener: EventListener) => {
      window.addEventListener(type, listener);
      cleanups.push(() => window.removeEventListener(type, listener));
    },
  });
  const load = () => game.dispatchEvent(new Event("load"));
  load();
  return {
    game, state, stop, samples, fetch, beacon, load,
    frame(at: number) { now = at; const callback = animation; animation = undefined; expect(callback).toBeDefined(); callback!(at); },
    visibility(value: boolean) { hidden = value; document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); },
    report() { tick?.(); },
    resolve() { resolveFetch!({ ok: true }); },
    reject() { rejectFetch!(new Error("late network failure")); },
  };
}

describe.skipIf(!hasPlugins)("shipped phone browser wrapper", () => {
  it("excludes a hidden interval even when no animation callback runs in the background", () => {
    const page = wrapper();
    page.frame(1000);
    page.frame(1016);
    page.visibility(true);
    page.visibility(false);
    page.frame(11000);
    page.frame(11016);
    page.report();
    expect(page.samples[0]).toMatchObject({ frames: 2, slowFrames: 0, maxFrameMs: 16 });
  });

  it("keeps Stop final when the blank iframe subsequently loads", () => {
    const page = wrapper();
    page.stop.click();
    expect(page.game.src).toBe("about:blank");
    expect(page.state.textContent).toBe("Stopped");
    page.load();
    expect(page.state.textContent).toBe("Stopped");
    expect(page.stop.disabled).toBe(true);
    expect(page.beacon).toHaveBeenCalledOnce();
  });

  it.each(["resolve", "reject"] as const)("ignores a late fetch %s after Stop", async completion => {
    const page = wrapper();
    page.report();
    page.stop.click();
    page[completion]();
    await settle();
    expect(page.state.textContent).toBe("Stopped");
    expect(page.game.src).toBe("about:blank");
    expect(page.beacon).toHaveBeenCalledOnce();
  });

  it("allows only one periodic sample request in flight and resumes with a later sequence", async () => {
    const page = wrapper();
    page.report();
    page.report();
    expect(page.fetch).toHaveBeenCalledOnce();
    page.resolve();
    await settle();
    page.report();
    expect(page.fetch).toHaveBeenCalledTimes(2);
    expect(page.samples.map(sample => sample.sequence)).toEqual([1, 2]);
    page.stop.click();
    page.report();
    expect(page.fetch).toHaveBeenCalledTimes(2);
  });
  it("keeps localized runtime error text inside the native UTF-8 byte limit", () => {
    const page = wrapper();
    page.game.contentWindow!.dispatchEvent(new ErrorEvent("error", {message:"错误".repeat(300)}));
    page.report();
    const error = page.samples[0].errors[0];
    expect(error.length).toBeGreaterThan(0);
    expect(new TextEncoder().encode(error).length).toBeLessThanOrEqual(512);
    expect(error).toMatch(/^(错误)*错?$/);
  });

  it.each([
    ["a".repeat(511)+"😀", "a".repeat(511)],
    ["\uD83D", "\uFFFD"],
  ])("never reports an invalid Unicode boundary from %s", (input, expected) => {
    const page = wrapper();
    page.game.contentWindow!.dispatchEvent(new ErrorEvent("error", {message:input}));
    page.report();
    expect(page.samples[0].errors[0]).toBe(expected);
    expect(new TextEncoder().encode(page.samples[0].errors[0]).length).toBeLessThanOrEqual(512);
  });

});
