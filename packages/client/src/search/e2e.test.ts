/**
 * Global search against a **real daemon**, over a real WebSocket.
 *
 * Everything else that tests this feature tests one half of it. `searchClient.test.ts` proves the
 * correlator against a hand-written wire, `SearchPanel.test.tsx` proves the panel against a mocked
 * controller, and the scenario registry answers `session.search` in the browser so the pane can be
 * screenshot without a machine. All three would stay green if the daemon spelled a field
 * differently, answered on a surface the client does not use, or never answered at all - because
 * `SessionManager::handle` ends in a catch-all that drops an unrecognized command silently, and a
 * dropped command is indistinguishable from a slow one until the client's deadline fires.
 *
 * So this file asks the question none of them can: **does the shipping binary answer the command
 * the shipping client sends, about history it found on its own disk?** The transcript is written
 * where mirror discovery walks (`~/.claude/projects/<encoded cwd>/<id>.jsonl`), the daemon is the
 * Rust binary in its own process with a home of its own, and the query goes through the same
 * `SearchClient` the panel uses.
 *
 * Runs in the **node** environment (`environmentMatchGlobs` in `vite.config.ts` matches
 * `**\/e2e.test.ts`), because it starts a process and writes to a temp home.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAEMON_TEST_TIMEOUT_MS,
  helloFor,
  startDaemon,
  writeClaudeTranscript,
  type RunningDaemon,
} from "../test-support/rust-daemon.js";
import { createEngine } from "../engine/engine.js";
import { SearchClient, type SearchQuery, type SearchWire } from "./searchClient.js";

/** The phrase under test, written into a transcript no client in this suite ever opens. */
const NEEDLE = "kestrel";
const CWD = "C:/work/search-e2e";

let home = "";
let daemon: RunningDaemon | undefined;
let engine: ReturnType<typeof createEngine> | undefined;
let client: SearchClient | undefined;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "cadre-search-e2e-"));
  // Written *before* the daemon boots, so discovery finds it on its first walk rather than by a
  // watch this test would then have to wait on.
  writeClaudeTranscript(home, {
    sessionId: "session-kestrel",
    cwd: CWD,
    assistantText: `the ${NEEDLE} deploy finished at noon`,
  });
  writeClaudeTranscript(home, {
    sessionId: "session-unrelated",
    cwd: "C:/work/other",
    assistantText: "nothing of interest happened here",
  });
  daemon = await startDaemon({ home, mirror: true });
}, DAEMON_TEST_TIMEOUT_MS);

afterAll(async () => {
  await daemon?.stop();
  daemon = undefined;
  if (home) await rm(home, { recursive: true, force: true });
});

afterEach(async () => {
  client?.dispose();
  client = undefined;
  await engine?.disconnect();
  engine = undefined;
});

/** The panel's own seam: an engine on the daemon's socket, with a `SearchClient` over it. */
async function connect(): Promise<SearchClient> {
  engine = createEngine();
  // Authenticated: the daemon requires its loopback token by default (#746).
  await engine.connect(daemon!.url, { handshake: () => helloFor(daemon!.url, "search-e2e", "search e2e") });
  client = new SearchClient(engine, { timeoutMs: 20_000 });
  return client;
}

const query = (over: Partial<SearchQuery> = {}): SearchQuery => ({ terms: [NEEDLE], limit: 50, ...over });

describe("global search, against the daemon that ships", () => {
  it("finds a phrase in history no client opened this run", async () => {
    const search = await connect();

    const result = await search.searchOne("local", query());

    expect(result.error).toBeUndefined();
    const hit = result.hits.find((row) => row.excerpt.includes(NEEDLE));
    // The whole premise of daemon-side search: `session-kestrel` was never attached, so nothing in
    // `store.transcripts` could have answered this. The daemon read it off disk.
    expect(hit, `no hit for "${NEEDLE}" in ${JSON.stringify(result.hits)}`).toBeDefined();
    expect(hit!.sessionId).toContain("kestrel");
    expect(hit!.cwd).toBe(CWD);
    // The offsets are the daemon's, and they are what the client marks. A hit whose range does not
    // land on the term renders a highlight over the wrong words.
    expect(hit!.ranges.length).toBeGreaterThan(0);
    const range = hit!.ranges[0]!;
    expect(hit!.excerpt.slice(range.start, range.start + range.len).toLowerCase()).toBe(NEEDLE);
    expect(result.scannedSessions).toBeGreaterThan(0);
  }, DAEMON_TEST_TIMEOUT_MS);

  it("applies the filters the query language compiles to", async () => {
    const search = await connect();

    // `from:agent` - the needle is in assistant text, so the opposite filter must come back empty
    // rather than come back with the same hit under a different author.
    const fromAgent = await search.searchOne("local", query({ authors: ["agent"] }));
    const fromUser = await search.searchOne("local", query({ authors: ["user"] }));
    expect(fromAgent.hits.length).toBeGreaterThan(0);
    expect(fromUser.hits.every((row) => !row.excerpt.includes(NEEDLE))).toBe(true);

    // `after:` in the future - a bound the daemon enforces before it opens a file.
    const future = await search.searchOne("local", query({ after: Date.now() + 86_400_000 }));
    expect(future.hits).toEqual([]);

    // A term that is in no transcript: an empty answer, not an error.
    const absent = await search.searchOne("local", query({ terms: ["antidisestablishment"] }));
    expect(absent.error).toBeUndefined();
    expect(absent.hits).toEqual([]);
  }, DAEMON_TEST_TIMEOUT_MS);

  it("reports a machine the pool cannot route to, keeping the one that answered", async () => {
    /*
     * The pool's own contract, and the reason this case is not simply two machine ids over the
     * daemon socket: a direct connection has no notion of an unreachable machine. `cadred` echoes
     * `cmd.machineId` back exactly as the `fs.*` replies do (`crates/cadred/src/search.rs`), so a
     * daemon asked about "no-such-machine" answers about its own history under that name - which is
     * correct for a socket the client chose to dial, and useless as a test of a gap.
     *
     * Where the gap is real is one layer up: `MultiMachineTransport` routes `session.search` by
     * `machineId` and returns `false` when it holds no client for one. That is modelled here rather
     * than by standing up a relay, and everything for the machine that does exist goes to the real
     * daemon.
     */
    const wire = (engine = createEngine());
    await wire.connect(daemon!.url, { handshake: () => helloFor(daemon!.url, "search-e2e", "search e2e") });
    const pool: SearchWire = {
      // An `in` narrowing because the command union is not uniform: `daemon.info` and friends carry
      // no `machineId` at all, and an unaddressed command is not one this pool would refuse.
      send: (command) =>
        !("machineId" in command) || command.machineId === "local" ? wire.send(command) : false,
      onEvent: (handler) => wire.onEvent(handler),
      status: () => wire.status(),
    };
    client = new SearchClient(pool, { timeoutMs: 20_000 });

    const started = Date.now();
    const progress = await client.searchAll(["local", "no-such-machine"], query(), {});

    expect(progress.done).toBe(true);
    const local = progress.coverage.find((row) => row.machineId === "local")!;
    expect(local.state).toBe("ok");
    // The point of the asymmetry: one machine that is not there must not cost the user the results
    // from the one that is.
    expect(progress.hits.some((row) => row.excerpt.includes(NEEDLE))).toBe(true);
    const missing = progress.coverage.find((row) => row.machineId === "no-such-machine")!;
    expect(missing.state).toBe("failed");
    expect(missing.error).toMatch(/could not be reached/);
    // Well inside the 20s deadline, because the undelivered send answered rather than the timer.
    // Without the fast-fail this line is what fails, and it fails by taking twenty seconds first.
    expect(Date.now() - started).toBeLessThan(10_000);
  }, DAEMON_TEST_TIMEOUT_MS);
});
