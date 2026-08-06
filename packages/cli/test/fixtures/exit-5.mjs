import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureArgs, fixtureLog } from "./args.mjs";

/**
 * Dies immediately, leaving the one-shot report a detached child's parent has to read (§8.4).
 * Shaped as `node-too-old` because that is the failure whose copy has to name a real path.
 */
const { stateDir } = fixtureArgs();
mkdirSync(stateDir, { recursive: true });
fixtureLog(stateDir, "fixture: refusing to start");

const report = {
  at: new Date().toISOString(),
  exitCode: 5,
  kind: "node-too-old",
  message: "found Node v18.20.4 at C:\\fixture\\node.exe — CADRE needs 22 or newer",
  hint: "Upgrade to Node.js 22 or newer, or set CADRE_NODE to a newer node executable.",
  logTail: ["fixture: refusing to start"],
};
const temp = join(stateDir, ".daemon.error.fixture.tmp");
writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`);
renameSync(temp, join(stateDir, "daemon.error.json"));

process.exit(5);
