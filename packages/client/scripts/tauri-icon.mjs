import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";

/** Invoke the installed Tauri icon generator from the client package directory. */
export function tauriIcon(args, master = join(process.cwd(), "src-tauri", "app-icon.svg")) {
  const cli = createRequire(join(process.cwd(), "package.json")).resolve("@tauri-apps/cli/tauri.js");
  const result = spawnSync(process.execPath, [cli, "icon", master, ...args], {
    cwd: process.cwd(),
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`tauri icon exited with ${result.status}`);
}
