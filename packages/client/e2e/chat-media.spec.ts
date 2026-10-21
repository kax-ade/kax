/**
 * Video and GIF in the chat (#1377), and the failures behind #1376, in a real browser.
 *
 * The unit tests prove which `src` becomes a video tile and what is read from where. What only a
 * browser can prove is that the bytes actually **play**: the `<video>` decodes a frame from its
 * `blob:` URL, its time advances once played, and looping is a real attribute of the element; and
 * that the GIF decodes as an image (an `<img>` animates a GIF by itself). Under the shipped CSP the
 * same scenario is checked by `csp.spec.ts`, where `media-src 'none'` used to refuse the video.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test("an agent's video plays in place, with a loop toggle", async ({ page }) => {
  await gotoScenario(page, "chat-media");

  const tile = page.locator("[data-chat-video=ready]");
  await expect(tile).toHaveCount(1);
  const video = tile.locator("video[data-chat-video-element]");
  await expect(video).toHaveAttribute("aria-label", "Video: playtest");
  expect(await video.getAttribute("src")).toMatch(/^blob:/);
  expect(await video.getAttribute("controls")).not.toBeNull();
  // Nothing in a transcript starts playing by itself.
  expect(await video.getAttribute("autoplay")).toBeNull();

  // Decoded: dimensions and a duration, which a black box with an unplayable src never has.
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  const meta = await video.evaluate((v: HTMLVideoElement) => ({ width: v.videoWidth, duration: v.duration }));
  expect(meta.width).toBe(192);
  expect(meta.duration).toBeGreaterThan(1.5);

  // Plays: time moves. Muted first, since a headless browser may refuse audible playback.
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    await v.play();
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.2);

  // Seek: the controls' scrubber sets currentTime; the element must honour it from a blob:.
  await video.evaluate((v: HTMLVideoElement) => {
    v.pause();
    v.currentTime = 1.5;
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(1.5, 1);

  // Loop: off by default, a pressed toggle turns it on, and it is the element's own attribute.
  const loop = tile.getByRole("button", { name: "Loop" });
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  expect(await video.evaluate((v: HTMLVideoElement) => v.loop)).toBe(false);
  await tile.hover();
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  expect(await video.evaluate((v: HTMLVideoElement) => v.loop)).toBe(true);

  // Same reserved box as an inline image: arriving never moves the transcript.
  expect((await tile.boundingBox())?.height).toBe(240);
});

test("an agent's GIF decodes from a blob:, and the two failures say why", async ({ page }) => {
  await gotoScenario(page, "chat-media");

  const gif = page.locator("[data-chat-image=ready] img[alt='walk cycle']");
  await expect(gif).toHaveCount(1);
  expect(await gif.getAttribute("src")).toMatch(/^blob:/);
  await expect.poll(() => gif.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(192);

  // #1376: over the ceiling is said as such, and a stuck engine is named rather than "could not load".
  const errors = page.locator("[data-chat-image=error], [data-chat-video=error]");
  await expect(errors).toHaveCount(2);
  await expect(page.locator("[data-chat-video=error]")).toContainText("Too large to show in the chat");
  const stalled = page.locator("[data-chat-image=error]");
  await expect(stalled).toContainText("did not answer in time");
  await expect(stalled.getByRole("button", { name: "Retry" })).toBeVisible();
});
