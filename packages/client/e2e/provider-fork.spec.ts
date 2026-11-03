import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const layout of ["workbench", "buddy"]) {
  test(`provider switching keeps a virtual fork in ${layout} until Send`, async ({ page }) => {
    await gotoScenario(page, `provider-fork-${layout}`);
    await page.getByTestId("composer-model").click();
    if (await page.locator(".effort-panel").count()) await page.locator(".effort-panel").getByRole("button").last().click();
    const area = await page.locator(".model-provider-columns").boundingBox();
    await page.mouse.move(area!.x + 15, area!.y + 15);
    await page.getByRole("navigation").getByRole("button", { name: "Codex", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Switch provider", exact: true })).toHaveCount(0);
    await page.getByRole("option").first().click();
    await expect(page.getByRole("dialog")).toContainText("will fork this chat");
    await page.getByRole("button", { name: "Switch provider", exact: true }).click();
    const draft = page.getByTestId("provider-fork-draft");
    await expect(draft).toBeVisible();
    await expect(draft).toContainText("History stays in sync");
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.branch"))).toHaveLength(0);
    await draft.getByRole("textbox").fill("Continue with the migration evidence");
    await draft.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.branch").length)).toBe(1);
    const branch = await page.evaluate(() => window.__cadreScenario!.sent.find((command) => command.type === "session.branch"));
    expect(branch).toMatchObject({ vendor: "codex", deferInput: true, providerSwitch: true });
    expect(branch).not.toHaveProperty("seed");
    await expect(draft.getByRole("textbox")).toHaveValue("Continue with the migration evidence");
    await expect(draft.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await page.evaluate(() => {
      const handle = window.__cadreScenario!;
      const branch = handle.sent.find((command) => command.type === "session.branch")!;
      if (branch.type !== "session.branch") throw new Error("missing branch");
      handle.emit({ type: "session.lifecycle", sessionId: "s-fork-created", requestId: branch.requestId,
        change: "created", summary: { sessionId: "s-fork-created", machineId: branch.machineId, vendor: "codex",
          cwd: branch.cwd!, name: "Fork", state: "alive", status: "running", lastSeq: 0, startedAt: new Date().toISOString() } });
    });
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.input").length)).toBe(1);
    await page.evaluate(() => {
      const handle = window.__cadreScenario!;
      const input = handle.sent.find((command) => command.type === "session.input")!;
      if (input.type !== "session.input") throw new Error("missing input");
      handle.emit({ type: "session.event", sessionId: input.sessionId, seq: -1, ts: new Date().toISOString(),
        requestId: input.clientMsgId, event: { kind: "error", data: { message: "Provider unavailable" } } });
    });
    await expect(draft.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await expect(draft.getByRole("textbox")).toHaveValue("Continue with the migration evidence");
    await draft.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.input").length)).toBe(2);
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter((command) => command.type === "session.branch"))).toHaveLength(1);
    await page.evaluate(() => window.__cadreScenario!.emit({ type: "session.event", sessionId: "s-fork-created", seq: 1,
      ts: new Date().toISOString(), event: { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Continue with the migration evidence" } } }));
    await expect(draft).toBeVisible();
    await page.evaluate(() => {
      const handle = window.__cadreScenario!;
      const input = handle.sent.filter((command) => command.type === "session.input").at(-1)!;
      if (input.type !== "session.input") throw new Error("missing input");
      handle.emit({ type: "session.inputAccepted", sessionId: input.sessionId, clientMsgId: input.clientMsgId });
    });
    await expect(draft).toHaveCount(0);
  });
}
for (const width of [390, 1280]) {
  test(`suspended source requires explicit resume at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await gotoScenario(page, "provider-suspended");
    const lock = page.getByTestId("suspended-composer");
    await expect(lock).toBeVisible();
    await expect(page.getByTestId("composer-model")).toBeDisabled();
    await lock.click();
    const dialog = page.getByRole("dialog", { name: "Resume chat", exact: true });
    await expect(dialog).toContainText("provider restarts when you send your next message");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await page.evaluate(() => window.__cadreScenario!.sent.filter(c => c.type === "session.resume"))).toHaveLength(0);
    await lock.click();
    await dialog.getByRole("button", { name: "Resume chat", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__cadreScenario!.sent.filter(c => c.type === "session.resume").length)).toBe(1);
    await page.evaluate(() => {
      const handle = window.__cadreScenario!;
      const command = handle.sent.find(c => c.type === "session.resume")!;
      if (command.type !== "session.resume") throw new Error("missing resume");
      handle.emit({ type: "session.lifecycle", sessionId: command.sessionId, change: "created",
        summary: { sessionId: command.sessionId, machineId: "m-1", vendor: "claude", cwd: "/repo",
          name: "Resumed source", state: "dead", status: "ended", lastSeq: 0, startedAt: new Date().toISOString() } });
    });
    await expect(lock).toHaveCount(0);
  });
}
