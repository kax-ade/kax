import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import type { DaemonEventMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { createSessionHostHandle } from "./host.js";

/**
 * The composition root has to *state* the filesystem policy.
 *
 * `FsManager` denies by default, so constructing it with no authorizer refuses stat, read, write,
 * mkdir, delete and rename to everyone — including this machine's own user — while leaving
 * browsing open. That shipped: the symptom is an Explorer that lists a tree and then cannot open a
 * single file in it, which reads as a client bug and is not one. These tests fail if the policy
 * ever goes missing again.
 */
function collect(): { ctx: ReplyContext; events: DaemonEventMsg[] } {
  const events: DaemonEventMsg[] = [];
  return {
    events,
    ctx: {
      connectionId: "conn-local",
      reply: (event) => events.push(event),
      replyBinary: () => {},
    },
  };
}

function statResult(events: DaemonEventMsg[]) {
  return events.find((e) => e.type === "fs.stat.result") as
    | (DaemonEventMsg & { error?: string; errorDetail?: { denied?: string }; stat?: { isDir: boolean; size: number } })
    | undefined;
}

describe("createSessionHostHandle filesystem policy", () => {
  it("lets this machine's own user read inside a registered project", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cadre-fs-policy-"));
    const projectDir = join(stateDir, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "file.txt"), "hello");

    const handle = createSessionHostHandle({ stateDir, mirror: false });
    try {
      // Registered the way a client does it: projects arrive as a command, not a method call.
      await handle.projectManager.handle({ type: "project.add", machineId: "local", path: projectDir });
      const { ctx, events } = collect();
      await handle.fsManager.handle(
        { type: "fs.stat", machineId: "local", path: join(projectDir, "file.txt"), requestId: "r-1" },
        ctx,
      );

      const result = statResult(events);
      expect(result).toBeDefined();
      // The regression: with no authorizer this was `denied: "no-policy"`.
      expect(result?.errorDetail?.denied).toBeUndefined();
      expect(result?.error).toBeUndefined();
      expect(result?.stat?.isDir).toBe(false);
      expect(result?.stat?.size).toBe(5);
    } finally {
      await handle.manager.stopAll();
    }
    // Registering a project probes the directory for a VCS, which is real subprocess work.
  }, 30_000);

  it("still refuses a path outside every root", async () => {
    // The other half: stating the policy must not turn into granting everything. A path under no
    // registered root stays denied even for the machine's own user.
    const stateDir = mkdtempSync(join(tmpdir(), "cadre-fs-policy-"));
    const outside = mkdtempSync(join(tmpdir(), "cadre-fs-outside-"));
    writeFileSync(join(outside, "secret.txt"), "no");

    const handle = createSessionHostHandle({ stateDir, mirror: false });
    try {
      const { ctx, events } = collect();
      await handle.fsManager.handle(
        { type: "fs.stat", machineId: "local", path: join(outside, "secret.txt"), requestId: "r-2" },
        ctx,
      );

      const result = statResult(events);
      expect(result?.errorDetail?.denied).toBe("outside-roots");
    } finally {
      await handle.manager.stopAll();
    }
  });
});
