/**
 * Video and GIF in the chat (#1377), and the failures behind #1376, in a real browser.
 *
 * The unit tests prove which `src` becomes a video tile and what is read from where. What only a
 * browser can prove is that the bytes actually **play**: the `<video>` decodes a frame from its
 * `blob:` URL, its time advances once played, and looping is a real attribute of the element; and
 * that an animated GIF plays, pauses, seeks and loops on its canvas with a video's controls. Under the shipped CSP the
 * same scenario is checked by `csp.spec.ts`, where `media-src 'none'` used to refuse the video.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test("an agent's video plays in place, with a loop toggle", async ({ page }) => {
  await gotoScenario(page, "chat-media");

  // The embed's tile; the second answer's named video is the next test's.
  const tile = page.locator("[data-chat-video=ready]").filter({ has: page.getByLabel("Video: playtest") });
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

test("a reply that merely names out/boss-fight.mp4 plays it after the paragraph", async ({ page }) => {
  await gotoScenario(page, "chat-media");

  // The sentence is as the agent wrote it, the path still a file link inside it.
  const paragraph = page.locator("[data-markdown] > p", { hasText: "saved to out/boss-fight.mp4" });
  await expect(paragraph.locator("[data-cadre-file-link]").first()).toHaveText("out/boss-fight.mp4");
  await expect(paragraph.locator("video")).toHaveCount(0);

  // The player follows the paragraph, as the embed's would - and only one: the second take does not
  // exist, so it draws nothing, not even an error.
  const mentions = page.locator("[data-cadre-video-mentions]");
  await expect(mentions).toHaveCount(1);
  expect(await paragraph.evaluate((p) => p.nextElementSibling?.hasAttribute("data-cadre-video-mentions"))).toBe(true);
  await mentions.scrollIntoViewIfNeeded();
  const video = mentions.locator("[data-chat-video=ready] video[data-chat-video-element]");
  await expect(video).toHaveCount(1);
  await expect(video).toHaveAttribute("aria-label", "Video: boss-fight.mp4");
  expect(await video.getAttribute("src")).toMatch(/^blob:/);
  expect(await video.getAttribute("autoplay")).toBeNull();
  await expect(mentions.locator("[data-chat-video=error]")).toHaveCount(0);

  // Playable: decoded, and time moves once played.
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  expect(await video.evaluate((v: HTMLVideoElement) => v.videoWidth)).toBe(192);
  await video.evaluate(async (v: HTMLVideoElement) => {
    v.muted = true;
    await v.play();
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.2);
});

test("an agent's GIF plays on a canvas with pause, seek and loop, and the two failures say why", async ({ page }) => {
  await gotoScenario(page, "chat-media");

  // The bytes still arrive as a blob: (the lightbox and the fallback draw that), but the tile draws
  // the animation itself, on a canvas the size of the GIF, with a video's controls.
  const tile = page.locator("[data-chat-image=ready]").filter({ has: page.locator("[data-chat-gif]") });
  await expect(tile).toHaveCount(1);
  const player = tile.locator("[data-chat-gif]");
  const canvas = tile.getByRole("img", { name: "walk cycle" });
  await expect(canvas).toHaveAttribute("width", "192");
  await expect(canvas).toHaveAttribute("height", "108");

  // A GIF off screen holds its frame (`ChatGif`'s `useOnScreen`), and the chat opens pinned to its
  // last answer - the boss-fight reply below this one. That reply's player appears only once the file
  // is confirmed, and the chat follows the content as it grows, so let it settle before scrolling up.
  await expect(page.locator("[data-cadre-video-mentions] [data-chat-video=ready]")).toHaveCount(1);
  // Scroll the way a reader does - a wheel over the transcript - since the tail-follow yields to
  // that and not to a programmatic `scrollIntoView`, which it pins straight back.
  const box = await page.locator("[data-markdown]").last().boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect(async () => {
    await page.mouse.wheel(0, -400);
    await expect(tile).toBeInViewport({ ratio: 1, timeout: 300 });
  }).toPass({ timeout: 10_000 });

  // Playing on arrival, as a GIF always has: the frame moves on the GIF's own 250 ms clock.
  await expect(player).toHaveAttribute("data-chat-gif", "playing");
  const seen = new Set<string>();
  await expect
    .poll(async () => {
      seen.add((await player.getAttribute("data-chat-gif-frame")) ?? "");
      return seen.size;
    }, { timeout: 5_000 })
    .toBeGreaterThanOrEqual(3);

  // Pause holds the frame.
  await tile.hover();
  await tile.getByRole("button", { name: "Pause" }).click();
  await expect(player).toHaveAttribute("data-chat-gif", "paused");
  const held = await player.getAttribute("data-chat-gif-frame");
  await page.waitForTimeout(600);
  await expect(player).toHaveAttribute("data-chat-gif-frame", held!);

  // Seek by keyboard: the slider steps a frame per arrow, and the canvas repaints to that frame.
  const seek = tile.getByRole("slider", { name: "Seek" });
  await seek.focus();
  await page.keyboard.press("Home");
  await expect(player).toHaveAttribute("data-chat-gif-frame", "0");
  const first = await canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL());
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(player).toHaveAttribute("data-chat-gif-frame", "2");
  await expect(seek).toHaveAttribute("aria-valuetext", "Frame 3 of 4");
  expect(await canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL())).not.toBe(first);

  // Loop follows the file (this one loops); off, a pass stops on its last frame.
  const loop = tile.getByRole("button", { name: "Loop" });
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  await tile.getByRole("button", { name: "Play" }).click();
  await expect(player).toHaveAttribute("data-chat-gif", "paused", { timeout: 5_000 });
  await expect(player).toHaveAttribute("data-chat-gif-frame", "3");

  // Open larger: the lightbox, as for any image, drawing the same blob.
  await tile.getByRole("button", { name: "Open walk cycle larger" }).last().click();
  const lightbox = page.locator("[data-lightbox-image]");
  await expect(lightbox).toBeVisible();
  expect(await lightbox.getAttribute("src")).toMatch(/^blob:/);
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);

  // Same reserved box as any inline image.
  expect((await tile.boundingBox())?.height).toBe(240);

  // #1376: over the ceiling is said as such, and a stuck engine is named rather than "could not load".
  const errors = page.locator("[data-chat-image=error], [data-chat-video=error]");
  await expect(errors).toHaveCount(2);
  await expect(page.locator("[data-chat-video=error]")).toContainText("Too large to show in the chat");
  const stalled = page.locator("[data-chat-image=error]");
  await expect(stalled).toContainText("did not answer in time");
  await expect(stalled.getByRole("button", { name: "Retry" })).toBeVisible();
});

test("a GIF starts paused under reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await gotoScenario(page, "chat-media");
  const player = page.locator("[data-chat-gif]");
  await expect(player).toHaveAttribute("data-chat-gif", "paused");
  await page.waitForTimeout(600);
  await expect(player).toHaveAttribute("data-chat-gif-frame", "0");
  // The controls stay on screen while it is paused, so Play is there without a hover.
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toBeVisible();
  await expect(page.locator("[data-chat-gif-controls]")).toHaveCSS("opacity", "1");
  await play.click();
  await expect(player).toHaveAttribute("data-chat-gif", "playing");
  await expect(player).not.toHaveAttribute("data-chat-gif-frame", "0", { timeout: 2_000 });
});
