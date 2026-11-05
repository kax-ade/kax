import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  test(`rewind stays unsent and sends recovered inputs one at a time at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, `rewind-draft-${width === 390 ? "narrow" : "wide"}`);
    const draft = page.getByTestId("provider-fork-draft");
    await expect(draft).toContainText("File restore is unavailable");
    await expect(draft.getByRole("textbox")).toHaveValue("Revise the migration plan to keep old asset IDs.");
    await page.screenshot({ path: `screenshots/rewind-draft-${width}.png` });
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.branch" || command.type === "session.input"))).toHaveLength(0);
    await draft.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.branch").length)).toBe(1);
    const branch = await page.evaluate(() => window.__cadreScenario!.sent.find((command) => command.type === "session.branch"));
    expect(branch).toMatchObject({ rewindRequestId: "rewind-scenario", deferInput: true }); expect(branch).not.toHaveProperty("seed");
    await page.evaluate(() => {
      const handle = window.__cadreScenario!; const branch = handle.sent.find((command) => command.type === "session.branch")!;
      if (branch.type !== "session.branch") throw new Error("missing branch");
      handle.emit({ type: "session.lifecycle", sessionId: "rewind-target", requestId: branch.requestId, change: "created",
        summary: { sessionId: "rewind-target", machineId: branch.machineId, vendor: branch.vendor, cwd: branch.cwd!, name: "Continuation",
          state: "alive", status: "running", lastSeq: 0, startedAt: new Date().toISOString() } });
    });
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.input").length)).toBe(1);
    await page.evaluate(() => {
      const handle = window.__cadreScenario!; const input = handle.sent.find((command) => command.type === "session.input")!;
      if (input.type !== "session.input") throw new Error("missing input");
      handle.emit({ type: "session.inputAccepted", sessionId: input.sessionId, clientMsgId: input.clientMsgId });
    });
    await expect(draft.getByRole("textbox")).toHaveValue("Also include validation for imported levels.");
    await expect(draft.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.input"))).toHaveLength(1);
    const overflow = await draft.evaluate((node) => node.scrollWidth > node.clientWidth + 1); expect(overflow).toBe(false);
  });
}
