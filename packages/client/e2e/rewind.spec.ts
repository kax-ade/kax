import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const width of [390, 1280]) {
  test(`uncertain recovered input needs explicit reconciliation at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, `rewind-draft-${width === 390 ? "uncertain" : "uncertain-light"}`);
    const draft = page.getByTestId("provider-fork-draft");
    await expect(draft.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await expect(draft.getByRole("button", { name: "Mark input delivered" })).toBeVisible();
    await expect(draft.getByRole("button", { name: "Prepare another send" })).toBeVisible();
    await page.screenshot({ path: `screenshots/rewind-uncertain-${width}.png` });
    expect(await draft.evaluate((node) => node.scrollWidth > node.clientWidth + 1)).toBe(false);
    await draft.getByRole("button", { name: "Mark input delivered" }).click();
    await expect(draft.getByRole("textbox")).toHaveValue("Also include validation for imported levels.");
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.input"))).toHaveLength(0);
  });
  test(`rewind restores only explicitly selected safe checkpoint paths at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "branch-message-actions");
    await page.locator("[data-turn='user']").first().hover();
    await page.locator("[data-message-actions='user']").first().getByTestId("message-rewind").click();
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.rewind").length)).toBe(1);
    await page.evaluate(() => {
      const handle = window.__cadreScenario!; const request = handle.sent.find((command) => command.type === "session.rewind")!;
      if (request.type !== "session.rewind") throw new Error("missing preview");
      handle.emit({ ...request, type: "session.rewind.result", outcome: "preview", version: "files-v1", recovery: {
        at: request.at, seed: { text: "Earlier context", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" },
        prompt: { text: "Review the sidebar layout.", attachments: [] }, followUps: [], files: "unavailable", retainedQueueCount: 0,
        filePreview: { state: "available", checkpoint: "verified-cut", omitted: 5, files: [
          { path: "src/sidebar.tsx", change: "restore", bytes: 42 }, { path: "draft.txt", change: "remove", bytes: 0 },
          { path: "src/person-edit.ts", change: "restore", bytes: 20, conflict: "Changed outside a recorded answer; keep this file." },
        ] },
      } });
    });
    const dialog = page.getByTestId("rewind-dialog");
    const selected = dialog.getByRole("checkbox", { name: /src\/sidebar.tsx/ });
    await expect(selected).not.toBeChecked(); await expect(dialog.getByRole("checkbox", { name: /draft.txt/ })).not.toBeChecked();
    await expect(dialog.getByRole("checkbox", { name: /person-edit.ts/ })).toBeDisabled();
    await selected.check();
    await page.screenshot({ path: `screenshots/rewind-files-selected-${width}.png` });
    expect(await dialog.evaluate((node) => node.scrollWidth > node.clientWidth + 1)).toBe(false);
    await dialog.getByRole("button", { name: "Stop and recover draft" }).click();
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.rewind" && command.action === "apply").length)).toBe(1);
    const apply = await page.evaluate(() => window.__cadreScenario!.sent.find((command) => command.type === "session.rewind" && command.action === "apply"));
    expect(apply).toMatchObject({ fileSelection: ["src/sidebar.tsx"], expectedVersion: "files-v1" });
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.input" || command.type === "session.branch" || command.type === "fs.writeFile"))).toHaveLength(0);
  });

  test(`rewind refuses to stop when its recovery reference cannot be saved at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "branch-message-actions");
    await page.locator("[data-turn='user']").first().hover();
    await page.locator("[data-message-actions='user']").first().getByTestId("message-rewind").click();
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.rewind").length)).toBe(1);
    await page.evaluate(() => {
      const handle = window.__cadreScenario!;
      const request = handle.sent.find((command) => command.type === "session.rewind")!;
      if (request.type !== "session.rewind") throw new Error("missing preview");
      handle.emit({ ...request, type: "session.rewind.result", outcome: "preview", version: "v1", recovery: {
        at: request.at, seed: { text: "Preserved earlier context", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" },
        prompt: { text: "Review the sidebar layout.", attachments: [] }, followUps: [], files: "unavailable", retainedQueueCount: 0,
      } });
    });
    const dialog = page.getByTestId("rewind-dialog");
    await expect(dialog.getByRole("button", { name: "Stop and recover draft" })).toBeEnabled();
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("quota", "QuotaExceededError"); }; });
    await dialog.getByRole("button", { name: "Stop and recover draft" }).click();
    await expect(dialog.getByRole("alert")).toContainText("recovery reference could not be saved");
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.rewind" && command.action === "apply"))).toHaveLength(0);
    await page.screenshot({ path: `screenshots/rewind-storage-failed-${width}.png` });
  });
  test(`rewind stays unsent and sends recovered inputs one at a time at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, `rewind-draft-${width === 390 ? "narrow" : "wide"}`);
    const draft = page.getByTestId("provider-fork-draft");
    await expect(draft).toContainText("Project files were kept");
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
