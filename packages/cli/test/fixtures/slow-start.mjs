import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureArgs, fixtureLog } from "./args.mjs";
import { serveMiniWebSocket } from "./ws-mini.mjs";

/**
 * Binds after a delay, then answers `daemon.info` (pre-auth, §12.3) and `daemon.shutdown`. Drives
 * the `starting` → `running` transition and the graceful stop path without needing a real daemon —
 * so a control-library test costs milliseconds instead of a full engine boot.
 *
 * It writes a real `daemon.lock` too, because the stop path reads the token from it.
 */
const { port, stateDir, startedBy } = fixtureArgs();
const delayMs = Number(process.env.CADRE_FIXTURE_DELAY_MS ?? "400");
const nonce = randomBytes(16).toString("hex");
const token = randomBytes(32).toString("hex");
const startedAt = new Date().toISOString();

mkdirSync(stateDir, { recursive: true });
fixtureLog(stateDir, `fixture: slow-start pid ${process.pid} binding in ${delayMs}ms`);

setTimeout(async () => {
  const info = (boundPort) => ({
    type: "daemon.info.result",
    pid: process.pid,
    port: boundPort,
    url: `ws://127.0.0.1:${boundPort}`,
    stateDir,
    logFile: join(stateDir, "logs", "daemon.log"),
    nonce,
    cadreVersion: "0.0.0",
    protocolVersion: process.env.CADRE_FIXTURE_PROTOCOL ?? "0.1.0",
    nodeVersion: process.version,
    startedBy,
    startedAt,
    capabilities: [],
    bindings: [],
  });

  const server = await serveMiniWebSocket(port, (message, send) => {
    if (message.type === "daemon.info") send(info(server.port));
    if (message.type === "daemon.shutdown") {
      send({ type: "daemon.shutdown.ack", accepted: true });
      setTimeout(() => {
        try {
          unlinkSync(join(stateDir, "daemon.lock"));
        } catch {
          // Already reaped.
        }
        server.close();
        process.exit(0);
      }, 50);
    }
  });

  // Written only once the port answers, exactly as the real readiness ordering requires (§7.4).
  const record = { schema: 1, pid: process.pid, port: server.port, nonce, startedAt, startedBy, token };
  const temp = join(stateDir, ".daemon.lock.fixture.tmp");
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temp, join(stateDir, "daemon.lock"));
  fixtureLog(stateDir, `fixture: listening on ws://127.0.0.1:${server.port}`);
}, delayMs);
