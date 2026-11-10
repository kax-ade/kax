import { test, expect } from "./_fixtures.js";

for (const mode of ["signal", "authority"] as const) test(`${mode} cancellation after IndexedDB put aborts the still-active library transaction`, async ({ page }) => {
  await page.goto("/scenarios.html");
  const result = await page.evaluate(async mode => {
    const module = "/src/plugins/gameBuildStore.ts", { IndexedBuildRepository } = await import(module);
    const repo = new IndexedBuildRepository(), scope = `cancel-${crypto.randomUUID()}`, abort = new AbortController();
    const actionsModule = "/src/plugins/gameBuildBridge.ts", { GameBuildActions } = await import(actionsModule);
    let current = true, notify = () => {};
    const actions = new GameBuildActions({ scope: () => scope, current: () => current,
      watch: (listener: () => void) => { notify = listener; return () => { notify = () => {}; }; } }, repo);
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(...args: Parameters<typeof original>) {
      const request = original.apply(this, args);
      if (this.name === "libraries") { if (mode === "authority") { current = false; notify(); } else abort.abort(); }
      return request;
    };
    let outcome = "fulfilled";
    try {
      const entry = { id: "cancelled", kind: "lesson", title: "Cancelled", body: "Must not persist", enabled: true };
      if (mode === "authority") await actions.run("save", { revision: 0, entry: { ...entry, id: undefined } }, {}, { registerCleanup: () => () => {} });
      else await repo.update(scope, 0, (library: { entries: unknown[] }) => { library.entries.push(entry); }, abort.signal);
    } catch { outcome = "rejected"; }
    finally { IDBObjectStore.prototype.put = original; }
    return { outcome, saved: await repo.read(scope) };
  }, mode);
  expect(result.outcome).toBe("rejected"); expect(result.saved.entries).toEqual([]); expect(result.saved.revision).toBe(0);
});
