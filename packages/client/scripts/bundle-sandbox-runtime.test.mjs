import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { bundleSandboxRuntime } from "./bundle-sandbox-runtime.mjs";

test("the sandbox runtime runs from its own complete ESM resource directory", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "cadre-sandbox-resource-"));
  try {
    await bundleSandboxRuntime(scratch);
    const manifest = JSON.parse(await readFile(join(scratch, "package.json"), "utf8"));
    assert.equal(manifest.type, "module");
    assert.equal(manifest.name, "@anthropic-ai/sandbox-runtime");
    assert.ok((await readFile(join(scratch, "LICENSE"), "utf8")).length > 100);
    const api = await import(pathToFileURL(join(scratch, "dist", "index.js")).href);
    assert.equal(typeof api.SandboxManager.wrapWithSandboxArgv, "function");
    if (process.platform === "win32") {
      const helper = api.resolveSrtWin({ path: api.VENDORED_SRT_WIN_EXE });
      const output = spawnSync(helper.exe, [...helper.prependArgs, "--help"], { windowsHide: true });
      assert.equal(output.status, 0, output.stderr?.toString());
      assert.ok(output.stdout.toString().includes("exec"));
    }
    const cli = await readFile(join(scratch, "dist", "cli.js"), "utf8");
    assert.ok(cli.includes("SandboxManager"));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
