import { beforeEach, describe, expect, it } from "vitest";
import { awaitEditor, createRegistry, type EditorRegistry } from "./registry.js";

// The registry only stores and hands back opaque editor handles, so a plain
// object stands in for ICodeEditor and the tests stay free of Monaco.
const fakeEditor = (id: string) => ({ id }) as unknown as never;

describe("editor registry", () => {
  let reg: EditorRegistry;
  beforeEach(() => { reg = createRegistry(); });

  it("resolves immediately when the editor registered first", async () => {
    reg.registerEditor("file:/a.ts", fakeEditor("a"));
    await expect(reg.awaitEditor("file:/a.ts")).resolves.toMatchObject({ id: "a" });
  });

  it("resolves a waiter created before registration", async () => {
    const pending = reg.awaitEditor("file:/a.ts");
    reg.registerEditor("file:/a.ts", fakeEditor("a"));
    await expect(pending).resolves.toMatchObject({ id: "a" });
  });

  it("resolves undefined when the panel is removed before registering", async () => {
    const pending = reg.awaitEditor("file:/a.ts");
    reg.failPanel("file:/a.ts");
    await expect(pending).resolves.toBeUndefined();
  });

  it("never returns a disposed editor", async () => {
    const dispose = reg.registerEditor("file:/a.ts", fakeEditor("a"));
    dispose();
    const pending = reg.awaitEditor("file:/a.ts");
    reg.failPanel("file:/a.ts");
    await expect(pending).resolves.toBeUndefined();
  });

  it("supersedes a stale editor when a panel remounts", async () => {
    const disposeOld = reg.registerEditor("file:/a.ts", fakeEditor("old"));
    reg.registerEditor("file:/a.ts", fakeEditor("new"));
    disposeOld(); // StrictMode: the first mount's cleanup runs after the second mount
    await expect(reg.awaitEditor("file:/a.ts")).resolves.toMatchObject({ id: "new" });
  });

  it("settles every waiter for a panel", async () => {
    const a = reg.awaitEditor("file:/a.ts");
    const b = reg.awaitEditor("file:/a.ts");
    reg.registerEditor("file:/a.ts", fakeEditor("a"));
    await expect(Promise.all([a, b])).resolves.toHaveLength(2);
  });
});
