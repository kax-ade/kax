import { describe, it, expect } from "vitest";
import { CodexAppServerAdapter } from "./adapter.js";

const RUN = process.env.CADRE_LIVE_ADAPTER === "codex-app-server";

describe.skipIf(!RUN)("CodexAppServerAdapter (live)", () => {
  it("streams a normalized assistant_text from a trivial prompt", async () => {
    const session = await new CodexAppServerAdapter().start({ cwd: process.cwd() });
    await session.send("Reply with the single word: pong");
    let sawText = false;
    for await (const ev of session.events) {
      if (ev.kind === "assistant_text") { sawText = true; break; }
      if (ev.kind === "error") throw new Error(JSON.stringify(ev.data));
    }
    await session.stop();
    expect(sawText).toBe(true);
  }, 60_000);
});
