import { expect, test } from "@playwright/test";
import { gotoScenario } from "./_ready";

for (const replay of [true, false]) {
  test(`closing and revisiting conversations releases their payloads (replay=${replay})`, async ({ page }) => {
    await gotoScenario(page, "session-memory", { query: { memoryReplay: replay ? "on" : "off" } });
    // CI reached the 30 s deadline during the reopen checks after completing all 12 visits.
    test.setTimeout(60_000);
    const retained = page.getByLabel("Retained sessions");
    const cdp = await page.context().newCDPSession(page);
    const heap = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      return (await cdp.send("Runtime.getHeapUsage")).usedSize;
    };
    const samples: number[] = [];
    for (let i = 0; i < 12; i++) {
      await page.getByRole("button", { name: "Open next session", exact: true }).click();
      await expect(page.getByLabel("transcript", { exact: true })).toContainText(`${replay ? "Replay" : "History"} memory-${i}`);
      await expect(retained).toContainText('"history":1');
      await page.getByRole("button", { name: "Close session", exact: true }).click();
      await expect(retained).toHaveText('{"transcripts":0,"history":0,"review":0}');
      if (i === 2 || i === 11) samples.push(await heap());
    }
    // Leave room for lazy renderer caches; closed payloads alone would add more than 16 MiB.
    console.log(`Session heap after 3 and 12 visits: ${samples.map((n) => (n / 2 ** 20).toFixed(2)).join(", ")} MiB`);
    expect(samples[1]! - samples[0]!).toBeLessThan(8 * 1024 * 1024);
    await page.getByRole("button", { name: "Reopen first session", exact: true }).click();
    await expect(page.getByLabel("transcript", { exact: true })).toContainText(`${replay ? "Replay" : "History"} memory-0`);
    await expect(retained).toContainText('"history":1');
  });
}
