import { mkdirSync } from "node:fs";
import { fixtureArgs, fixtureLog } from "./args.mjs";

/** Dies with no `daemon.error.json`, so the starter has only the log tail to go on: `crash-on-start`. */
const { stateDir } = fixtureArgs();
mkdirSync(stateDir, { recursive: true });
fixtureLog(stateDir, "fixture: dying without a report");
process.exit(7);
