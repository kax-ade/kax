import { describe, expect, it } from "vitest";
import { InMemoryPresenceTracker } from "./presence.js";

describe("InMemoryPresenceTracker", () => {
  it("counts relay viewers per user and dedupes multi-tab", async () => {
    const tracker = new InMemoryPresenceTracker();
    let viewers = await tracker.addRelayViewer("s-1", { userId: "u-1", name: "Yihao" });
    expect(viewers).toEqual([{ userId: "u-1", name: "Yihao", verified: true }]);
    viewers = await tracker.addRelayViewer("s-1", { userId: "u-1", name: "Yihao" }); // second tab
    expect(viewers).toHaveLength(1);
    viewers = await tracker.removeRelayViewer("s-1", "u-1"); // first tab closes
    expect(viewers).toHaveLength(1); // still one tab open
    viewers = await tracker.removeRelayViewer("s-1", "u-1");
    expect(viewers).toHaveLength(0);
    viewers = await tracker.removeRelayViewer("s-1", "u-1"); // floor at zero
    expect(viewers).toHaveLength(0);
  });

  it("merges local viewers as unverified; relay identity wins on collision", async () => {
    const tracker = new InMemoryPresenceTracker();
    await tracker.addRelayViewer("s-1", { userId: "u-1", name: "Relay Yihao" });
    let viewers = await tracker.setLocalViewers("s-1", [
      { userId: "u-1", name: "Local Yihao" }, // collides -> relay wins
      { userId: "gui-abc", name: "Local Guest" },
    ]);
    expect(viewers).toEqual([
      { userId: "u-1", name: "Relay Yihao", verified: true },
      { userId: "gui-abc", name: "Local Guest", verified: false },
    ]);
    viewers = await tracker.setLocalViewers("s-1", []); // snapshot replace
    expect(viewers).toEqual([{ userId: "u-1", name: "Relay Yihao", verified: true }]);
    expect(await tracker.listViewers("s-1")).toEqual(viewers);
    expect(await tracker.listViewers("unknown")).toEqual([]);
  });

  it("tracks online users with 0/1 transitions", async () => {
    const tracker = new InMemoryPresenceTracker();
    expect(await tracker.addOnline("u-1")).toBe(true);
    expect(await tracker.addOnline("u-1")).toBe(false); // second connection
    expect(await tracker.removeOnline("u-1")).toBe(false);
    expect(await tracker.removeOnline("u-1")).toBe(true);
    expect(await tracker.removeOnline("u-1")).toBe(false); // floor
    await tracker.addOnline("u-2");
    expect(await tracker.listOnline()).toEqual(["u-2"]);
  });
});
