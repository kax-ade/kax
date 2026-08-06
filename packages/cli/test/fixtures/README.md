# Fake-daemon fixtures

Stand-ins for the engine (bundled-daemon design §13.2 item 5), spawned through the real
`resolveEngineCommand()` seam by setting `CADRE_ENGINE` at the path of one of these files. Each one
accepts the engine's own argv shape — `up [--port <n>] [--no-mirror]` — and reads
`CADRE_CONFIG_DIR` / `CADRE_STARTED_BY` from the environment, exactly as `cadre up` does.

| Fixture | Behaviour | Exercises |
|---|---|---|
| `exit-5.mjs` | Writes a `node-too-old`-shaped `daemon.error.json` plus a log line, then exits 5. | §8.4 — a detached child's only channel back. |
| `exit-bare.mjs` | Writes a log line and exits 7 with **no** report. | The `crash-on-start` fallback and the log tail. |
| `deaf.mjs` | Binds the port and never answers `daemon.info`. | §7.7 — `port-in-use`, never a rebind. |
| `slow-start.mjs` | Answers `daemon.info` and `daemon.shutdown` after a delay (default 400 ms). | `starting` → `running`, and the graceful stop path. |
| `sleeper.mjs` | Binds nothing and sleeps. | The force-kill fallback for a lock pid that is alive but silent. |

`slow-start.mjs` speaks just enough of the protocol to be adopted: a WebSocket server answering
`daemon.info` before authentication and `daemon.shutdown` with an ack (§12.3). It deliberately does
**not** import anything from the workspace, so a broken build cannot make these fixtures lie.
