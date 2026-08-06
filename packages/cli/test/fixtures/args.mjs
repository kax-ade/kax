import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** The engine argv shape every fixture is handed: `up [--port <n>] [--no-mirror]`. */
export function fixtureArgs(argv = process.argv.slice(2)) {
  const portFlag = argv.indexOf("--port");
  return {
    mode: argv[0] ?? "up",
    port: portFlag === -1 ? 7878 : Number(argv[portFlag + 1]),
    mirror: !argv.includes("--no-mirror"),
    stateDir: process.env.CADRE_CONFIG_DIR ?? process.cwd(),
    startedBy: process.env.CADRE_STARTED_BY ?? "foreground",
  };
}

/** Append to `<stateDir>/logs/daemon.log` in the real line format, so log-tail assertions are real. */
export function fixtureLog(stateDir, message) {
  const file = join(stateDir, "logs", "daemon.log");
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${new Date().toISOString()} INFO fixture ${message}\n`);
}
