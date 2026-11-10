import { mkdirSync } from "node:fs";
import { test, expect } from "./_fixtures";
import { gotoScenario } from "./_ready";

test("a dropped video has a playable local preview, provenance, limitation and removal", async ({ page }) => {
  await gotoScenario(page, "session-transcript");
  // Record an original fixture in the browser so this checks real playback without a binary asset.
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no canvas");
    context.fillStyle = "#153b52";
    context.fillRect(0, 0, 320, 180);
    context.fillStyle = "#bce0a2";
    context.fillRect(140, 70, 40, 40);
    const stream = canvas.captureStream(30);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
    const chunks: Blob[] = [];
    const done = new Promise<Blob>((resolve) => {
      recorder.ondataavailable = (event) => chunks.push(event.data);
      recorder.onstop = () => resolve(new Blob(chunks, { type: "video/webm" }));
    });
    recorder.start();
    let frame = 0;
    const animation = setInterval(() => {
      context.fillStyle = frame++ % 2 === 0 ? "#bce0a2" : "#98c6e5";
      context.fillRect(140, 70, 40, 40);
    }, 30);
    await new Promise((resolve) => setTimeout(resolve, 400));
    clearInterval(animation);
    recorder.stop();
    const blob = await done;
    stream.getTracks().forEach((track) => track.stop());
    const data = new DataTransfer();
    data.items.add(new File([blob], "game-reference.webm", { type: blob.type }));
    const field = document.querySelector("textarea[aria-label='Message']");
    if (!field) throw new Error("no message field");
    field.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
  });
  const player = page.getByLabel("Preview game-reference.webm");
  await expect(player).toBeVisible();
  await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1);
  await expect(page.getByText(/Source: game-reference.webm.*user-supplied file/)).toBeVisible();
  await expect(page.getByText(/No native video input or frames/)).toBeVisible();
  await player.evaluate((element) => {
    const video = element as HTMLVideoElement;
    video.loop = true;
    return video.play();
  });
  await expect.poll(() => player.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
  await player.evaluate((element) => (element as HTMLVideoElement).pause());
  mkdirSync("screenshots", { recursive: true });
  await page.screenshot({ path: "screenshots/video-reference.png", animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(player).toBeVisible();
  const bounds = await player.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: "screenshots/video-reference-narrow.png", animations: "disabled" });
  await page.getByRole("button", { name: "Remove game-reference.webm" }).click();
  await expect(player).toHaveCount(0);
});
