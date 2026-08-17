import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./fake.js";
import type { NormalizedEvent } from "../types.js";

async function collect(it: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("FakeAdapter", () => {
  it("advertises identity and capabilities", () => {
    const a = new FakeAdapter({ scripted: [] });
    expect(a.id).toBe("fake");
    expect(a.vendor).toBe("claude");
    expect(a.capabilities.interactiveApprovals).toBe(true);
  });

  it("emits scripted events then ends", async () => {
    const scripted: NormalizedEvent[] = [
      { kind: "assistant_text", data: { text: "hi" } },
    ];
    const session = await new FakeAdapter({ scripted }).start({ cwd: "/x" });
    expect(await collect(session.events)).toEqual(scripted);
  });

  it("records send and respondPermission calls", async () => {
    const adapter = new FakeAdapter({ scripted: [] });
    const session = await adapter.start({ cwd: "/x" });
    await session.send("hello");
    await session.respondPermission("r-1", "allow", "once");
    expect(adapter.sent).toEqual(["hello"]);
    expect(adapter.decisions).toEqual([{ requestId: "r-1", decision: "allow", scope: "once" }]);
  });
});
