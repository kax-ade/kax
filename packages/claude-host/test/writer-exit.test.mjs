import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { WriterExitTracker } from "../src/writer-exit.mjs";

describe("managed writer exit evidence", () => {
  it("does not mistake stdout EOF or an accepted kill request for child exit", async () => {
    const tracker = new WriterExitTracker();
    const child = tracker.spawn({
      command: process.execPath,
      args: ["-e", "process.stdout.end(); setInterval(() => {}, 1000)"],
      env: process.env,
    });
    try {
      child.stdout.resume();
      await once(child.stdout, "end");
      let observed = false;
      const receipt = tracker.observed().then((value) => { observed = value; });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(observed).toBe(false);
      child.kill("SIGTERM");
      // The receipt comes from the actual native exit event.
      await receipt;
      expect(observed).toBe(true);
      expect(() => tracker.spawn({ command: process.execPath, args: [] })).toThrow("admission has closed");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it("retains uncertainty when no process receipt exists", async () => {
    expect(await new WriterExitTracker().observed()).toBe(false);
    const tracker = new WriterExitTracker();
    const child = tracker.spawn({ command: "/cadre-missing-writer", args: [], env: process.env });
    await once(child, "error");
    expect(await tracker.observed()).toBe(false);
  });

  it("waits for every managed writer spawned by the SDK", async () => {
    const tracker = new WriterExitTracker();
    const child = tracker.spawn({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: process.env });
    tracker.spawn({ command: process.execPath, args: ["-e", "process.exit(7)"], env: process.env });
    let observed = false;
    const receipt = tracker.observed().then((value) => { observed = value; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(observed).toBe(false);
      child.kill("SIGTERM");
      await receipt;
      expect(observed).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});
