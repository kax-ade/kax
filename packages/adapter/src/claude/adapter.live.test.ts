import { describe, it, expect } from "vitest";
import { ClaudeAdapter } from "./adapter.js";

const RUN = process.env.CADRE_LIVE_ADAPTER === "claude";

describe.skipIf(!RUN)("ClaudeAdapter (live)", () => {
  it("streams a normalized assistant_text from a trivial prompt", async () => {
    const session = await new ClaudeAdapter().start({ cwd: process.cwd() });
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
