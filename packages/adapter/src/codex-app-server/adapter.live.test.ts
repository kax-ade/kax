import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { CodexAppServerAdapter } from "./adapter.js";

const RUN = process.env.CADRE_LIVE_ADAPTER === "codex-app-server";

/** A CODEX_HOME whose config forces approvals (the developer's real config may set
 *  approval_policy=never / a permissive sandbox, which would silently skip the
 *  round-trip under test). Auth is reused from the real home. */
function makeStrictCodexHome(): string {
  const home = mkdtempSync(join(tmpdir(), "cadre-codex-home-"));
  const real = join(homedir(), ".codex");
  if (existsSync(join(real, "auth.json"))) copyFileSync(join(real, "auth.json"), join(home, "auth.json"));
  let config = existsSync(join(real, "config.toml")) ? readFileSync(join(real, "config.toml"), "utf8") : "";
  const set = (key: string, value: string) => {
    const line = `${key} = "${value}"`;
    config = new RegExp(`^${key} = `, "m").test(config)
      ? config.replace(new RegExp(`^${key} = .*$`, "m"), line)
      : `${line}\n${config}`;
  };
  set("approval_policy", "untrusted");
  set("sandbox_mode", "read-only");
  writeFileSync(join(home, "config.toml"), config);
  return home;
}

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

  // Closes the long-tracked gap (DESIGN.md §11): the approval round-trip exercised
  // against a real tool-using turn, not fakes. Live-validated 2026-06-12 against
  // codex-cli 0.133 — and it caught a real bug: item/*/requestApproval rejects the
  // legacy {decision:"approved"} reply (expects "accept"/"decline"); the adapter now
  // speaks both dialects. A write command under a read-only sandbox forces the
  // escalation -> approval -> execute -> complete loop.
  it("round-trips an interactive exec approval on a real tool-using turn", async () => {
    const codexHome = makeStrictCodexHome();
    const cwd = mkdtempSync(join(tmpdir(), "cadre-codex-cwd-"));
    const prevHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      const session = await new CodexAppServerAdapter().start({ cwd });
      await session.send(
        "Create a file named proof.txt containing exactly the text cadre-approval-proof in the " +
          "current directory, then reply with the word done. You must actually write the file.",
      );
      let approvedRequestId: string | undefined;
      let approvedTool: string | undefined;
      for await (const ev of session.events) {
        if (ev.kind === "permission_request") {
          const data = ev.data as { requestId: string; tool: string };
          approvedRequestId = data.requestId;
          approvedTool = data.tool;
          await session.respondPermission(data.requestId, "allow", "once");
          continue;
        }
        if (ev.kind === "error") throw new Error(JSON.stringify(ev.data));
        if (ev.kind === "assistant_text" && approvedRequestId) break;
      }
      await session.stop();
      expect(approvedRequestId).toBeDefined();
      expect(approvedTool).toMatch(/requestApproval|Approval/);
      // the approval was honored: the command actually ran
      expect(readFileSync(join(cwd, "proof.txt"), "utf8")).toContain("cadre-approval-proof");
    } finally {
      if (prevHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevHome;
    }
  }, 180_000);
});
