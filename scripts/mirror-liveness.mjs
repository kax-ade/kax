#!/usr/bin/env node
/**
 * How often does a mirrored Claude conversation that is still open read as **not running** or as
 * **ended** in CADRE? Issue #571 Part 1; the method and the numbers are in
 * docs/perf/mirror-liveness.md.
 *
 * A mirror carries two fields a person reads, and they come from different places:
 *
 * - `state` (`occupied` | `dead`) is liveness: `occupied` only while `~/.claude/sessions/<pid>.json`
 *   names the transcript's id and that pid is alive (crates/cadre-daemon-support/src/liveness/claude.rs).
 *   A client that never registers there reads `dead` for its whole life.
 * - `status` (`running` | `ended`) is growth: `ended` once the transcript has not grown for five
 *   minutes (`DEFAULT_IDLE`, crates/cadre-daemon-support/src/mirror/mod.rs), whatever liveness says.
 *   The sidebar's dot is drawn from `status` alone (packages/client/src/components/ChatList.tsx).
 *
 * So the question is asked against **ground truth the daemon does not use**, per sample:
 *
 * - *open*: a process is known to hold the conversation. For `drive` that is known by construction
 *   (this script started it); in `sample` it is a live registry entry, which is the best a passive
 *   observer has, and which by definition cannot catch a client that does not register.
 * - *active*: the transcript grew within `--active` seconds. Independent of every registry, so it is
 *   the signal that *can* catch an unregistered client - but only while the conversation is busy.
 *
 * Each sample then records what the daemon said (`--state-dir`, read over its loopback socket) and
 * what the two rules above predict, so a disagreement between the model and the daemon is visible
 * rather than assumed away.
 *
 * Usage:
 *
 *   node scripts/mirror-liveness.mjs sample --duration 600 --interval 10 [--state-dir ~/.cadre] --out s.jsonl
 *   node scripts/mirror-liveness.mjs drive --sessions 3 --schedule 0,60,480,540 --duration 660 \
 *        [--state-dir DIR] --out d.jsonl
 *   node scripts/mirror-liveness.mjs summarize s.jsonl [d.jsonl ...]
 *
 * `drive` spends real model calls (`--model`, default haiku): one short prompt per schedule entry
 * per session.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync, appendFileSync, existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The daemon's idle window, `DEFAULT_IDLE` in crates/cadre-daemon-support/src/mirror/mod.rs. */
export const DAEMON_IDLE_MS = 5 * 60_000;

// --- pure part: everything the test file pins ------------------------------------------------

/**
 * One `~/.claude/sessions/<pid>.json`, or `undefined` for anything the daemon's own parser would
 * also skip (no pid, no session id).
 */
export function parseRegistryEntry(raw) {
  let row;
  try {
    row = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!row || typeof row !== "object") return undefined;
  if (!Number.isInteger(row.pid) || typeof row.sessionId !== "string" || row.sessionId === "") return undefined;
  return {
    pid: row.pid,
    sessionId: row.sessionId,
    entrypoint: typeof row.entrypoint === "string" ? row.entrypoint : undefined,
    // An integer or nothing, as the daemon's `as_i64` reads it: a fractional `startedAt` is treated
    // as absent there (so the entry is kept), and must be here too.
    startedAt: Number.isInteger(row.startedAt) ? row.startedAt : undefined,
  };
}

/** The first `"entrypoint":"…"` in a transcript's head: `cli`, `sdk-cli`, `claude-desktop`, … */
export function entrypointOf(head) {
  return /"entrypoint"\s*:\s*"([^"]+)"/.exec(head)?.[1];
}

/**
 * Whether a conversation the sampler saw registered earlier has exited: its registry entry is gone
 * **and** its transcript has not grown since the sampler last saw it registered. Absence alone is
 * not evidence of exit - a client that stops registering, or an unregistered one resuming the same
 * id, keeps writing - and counting that as exited would drop exactly the failure being measured.
 */
export function hasExited({ lastLiveMs, registered, mtimeMs }) {
  return lastLiveMs !== undefined && !registered && mtimeMs <= lastLiveMs;
}

/**
 * One transcript at one instant.
 *
 * `live` is the set of session ids with a registry entry whose pid is alive (and started after
 * boot, as the daemon requires). `daemon` is that session's row from `session.list`, when a daemon
 * was asked. `daemonAsked` says a daemon was asked at all: then a missing row is recorded as
 * `unobserved` and judged on nothing, rather than on the model's prediction - a session the roster
 * did not list was not shown as running or ended. `known` is the ground truth `drive` has for the
 * conversations it started.
 */
export function classify({ transcript, live, daemon, daemonAsked = daemon !== undefined, known, exited = false, now, idleMs = DAEMON_IDLE_MS, activeMs = 60_000 }) {
  const idle = now - transcript.mtimeMs;
  const registered = live.has(transcript.id);
  const open = known !== undefined ? known : registered;
  const active = idle <= activeMs;
  const predicted = { state: registered ? "occupied" : "dead", status: idle > idleMs ? "ended" : "running" };
  const observed = daemon ? { state: daemon.state, status: daemon.status } : undefined;
  const unobserved = daemonAsked && !observed;
  const shown = unobserved ? undefined : observed ?? predicted;
  // Known truth outranks the growth heuristic: a process that just exited leaves a transcript that
  // grew a moment ago, and counting that as "in use" would call a correct `dead` stale.
  const driven = known !== undefined;
  // `exited`: this sampler saw the conversation registered earlier and no longer does - the passive
  // twin of `known === false`, for the same reason.
  const inUse = driven ? known : !exited && (open || active);
  return {
    id: transcript.id,
    // The registry's entrypoint when the transcript's head does not carry one (a long first record).
    entrypoint: transcript.entrypoint ?? live.get?.(transcript.id)?.entrypoint ?? "unknown",
    subagent: transcript.subagent === true,
    driven,
    exited,
    idleMs: idle,
    open,
    active,
    registered,
    predicted,
    observed,
    /** A daemon was asked and did not list this session. Excluded from the percentages. */
    unobserved,
    /** In use, and the roster says nothing is running it. */
    staleDead: inUse && shown?.state === "dead",
    /** Known open, and the sidebar dot is grey. `active` alone cannot be ended, so `open` decides. */
    showsEnded: open && shown?.status === "ended",
    /** The daemon disagreed with the model this script states. Undefined without a daemon. */
    modelMismatch: observed ? observed.state !== predicted.state || observed.status !== predicted.status : undefined,
  };
}

/** Per `entrypoint`/kind: how many in-use samples, and what fraction read stale or ended. */
export function summarize(records) {
  const groups = new Map();
  for (const r of records) {
    if (!(r.driven ? r.open : !r.exited && (r.open || r.active))) continue;
    const key = `${r.driven ? "driven " : ""}${r.entrypoint}${r.subagent ? " (subagent)" : ""}`;
    const g = groups.get(key) ?? { group: key, conversations: new Set(), inUse: 0, open: 0, staleDead: 0, showsEnded: 0, withDaemon: 0, modelMismatch: 0, unobserved: 0 };
    g.conversations.add(r.id);
    groups.set(key, g);
    // Not listed by the daemon that was asked: nothing was shown, so it is in no denominator.
    if (r.unobserved) {
      g.unobserved += 1;
      continue;
    }
    g.inUse += 1;
    if (r.open) g.open += 1;
    if (r.staleDead) g.staleDead += 1;
    if (r.showsEnded) g.showsEnded += 1;
    if (r.modelMismatch !== undefined) {
      g.withDaemon += 1;
      if (r.modelMismatch) g.modelMismatch += 1;
    }
    groups.set(key, g);
  }
  const pct = (n, d) => (d === 0 ? null : Math.round((1000 * n) / d) / 10);
  return [...groups.values()]
    .map((g) => ({
      group: g.group,
      conversations: g.conversations.size,
      inUseSamples: g.inUse,
      staleDeadPct: pct(g.staleDead, g.inUse),
      openSamples: g.open,
      showsEndedPct: pct(g.showsEnded, g.open),
      daemonSamples: g.withDaemon,
      modelMismatchPct: pct(g.modelMismatch, g.withDaemon),
      unobservedSamples: g.unobserved,
    }))
    .sort((a, b) => a.group.localeCompare(b.group));
}

// --- I/O ------------------------------------------------------------------------------------

function isAlive(pid) {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function readLive(claudeHome, booted) {
  const dir = join(claudeHome, "sessions");
  const live = new Map();
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return live; // Unknown registry: the daemon reads that as dead for everything, and so does this.
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let entry;
    try {
      entry = parseRegistryEntry(readFileSync(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!entry || !isAlive(entry.pid)) continue;
    if (entry.startedAt !== undefined && entry.startedAt < booted) continue;
    live.set(entry.sessionId, entry);
  }
  return live;
}

function head(path, bytes = 64 * 1024) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Top-level transcripts and subagent ones, touched within `horizonMs`. Entrypoints are cached. */
function readTranscripts(claudeHome, now, horizonMs, cache) {
  const root = join(claudeHome, "projects");
  const out = [];
  const visit = (path, subagent) => {
    let st;
    try {
      st = statSync(path);
    } catch {
      return;
    }
    if (now - st.mtimeMs > horizonMs) return;
    const id = basename(path, ".jsonl");
    // Only a found entrypoint is cached: a transcript read while empty or mid-write is read again
    // as it grows, or an unregistered session would stay `unknown` for its whole life.
    if (!cache.has(path)) {
      try {
        const found = entrypointOf(head(path));
        if (found !== undefined) cache.set(path, found);
      } catch {
        /* unreadable this time; retried at the next sample */
      }
    }
    out.push({ id, path, mtimeMs: st.mtimeMs, entrypoint: cache.get(path), subagent });
  };
  let slugs;
  try {
    slugs = readdirSync(root);
  } catch {
    return out;
  }
  for (const slug of slugs) {
    let entries;
    try {
      entries = readdirSync(join(root, slug), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith(".jsonl")) visit(join(root, slug, e.name), false);
      else if (e.isDirectory()) {
        const sub = join(root, slug, e.name, "subagents");
        let subs;
        try {
          subs = readdirSync(sub);
        } catch {
          continue;
        }
        for (const s of subs) if (s.endsWith(".jsonl")) visit(join(sub, s), true);
      }
    }
  }
  return out;
}

/** `session.list` over the daemon's loopback socket, authenticated with its lock-file token. */
async function readDaemon(stateDir) {
  const lock = JSON.parse(readFileSync(join(stateDir, "daemon.lock"), "utf8"));
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${lock.port}`);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("daemon did not answer session.list within 10s"));
    }, 10_000);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "client.hello", userId: "mirror-liveness", name: "mirror-liveness", token: lock.token }));
      ws.send(JSON.stringify({ type: "session.list" }));
    };
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.type !== "session.list.result") return;
      clearTimeout(timer);
      ws.close();
      resolve(new Map(d.sessions.filter((s) => s.vendor === "claude").map((s) => [s.sessionId, s])));
    };
    ws.onerror = (e) => {
      clearTimeout(timer);
      reject(new Error(`daemon socket: ${e.message ?? "error"}`));
    };
  });
}

async function sampleOnce({ claudeHome, stateDir, horizonMs, cache, known, booted, lastLive }) {
  const now = Date.now();
  const live = readLive(claudeHome, booted);
  for (const id of live.keys()) lastLive.set(id, now);
  const transcripts = readTranscripts(claudeHome, now, horizonMs, cache);
  let daemon;
  if (stateDir) {
    try {
      daemon = await readDaemon(stateDir);
    } catch (err) {
      process.stderr.write(`sample at ${new Date(now).toISOString()}: ${err.message}\n`);
    }
  }
  return transcripts
    .map((t) => ({
      t: now,
      ...classify({
        transcript: t,
        live,
        daemon: daemon?.get(t.id),
        daemonAsked: Boolean(stateDir), // unreachable is unobserved too, not a prediction
        known: known?.(t.id),
        exited: hasExited({ lastLiveMs: lastLive.get(t.id), registered: live.has(t.id), mtimeMs: t.mtimeMs }),
        now,
      }),
    }))
    .filter((r) => r.open || r.active);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runSampler(opts, known) {
  const cache = new Map();
  const lastLive = new Map(); // session id -> when this sampler last saw it registered
  const booted = opts.booted;
  const until = Date.now() + opts.duration * 1000;
  let n = 0;
  while (Date.now() < until) {
    const rows = await sampleOnce({ claudeHome: opts.claudeHome, stateDir: opts.stateDir, horizonMs: opts.horizon * 1000, cache, known, booted, lastLive });
    for (const r of rows) appendFileSync(opts.out, `${JSON.stringify(r)}\n`);
    n += 1;
    await sleep(opts.interval * 1000);
  }
  return n;
}

/**
 * Start `sessions` SDK-mode CLIs - the mode Claude Desktop drives its bundled CLI in - and prompt
 * each at the `schedule` offsets (seconds), staggered by `stagger`. Every one stays alive, idle
 * between prompts, until `duration` ends: that is the ground truth `open`.
 */
async function runDriver(opts) {
  const cwd = mkdtempSync(join(tmpdir(), "cadre-mirror-liveness-"));
  const byId = new Map(); // session id -> child
  const children = [];
  for (let i = 0; i < opts.sessions; i += 1) {
    const child = spawn(
      opts.claude,
      ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--model", opts.model],
      { cwd, stdio: ["pipe", "pipe", "ignore"] },
    );
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const m = JSON.parse(line);
          if (typeof m.session_id === "string" && !byId.has(m.session_id)) byId.set(m.session_id, child);
        } catch {
          /* partial or non-JSON line */
        }
      }
    });
    children.push({ child, offset: i * opts.stagger });
  }
  const start = Date.now();
  const prompt = (child, k) =>
    child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: `Reply with exactly: ping ${k}` } })}\n`);
  const timers = [];
  for (const { child, offset } of children) {
    opts.schedule.forEach((at, k) => timers.push(setTimeout(() => prompt(child, k), (offset + at) * 1000)));
  }
  const known = (id) => {
    const child = byId.get(id);
    if (!child) return undefined; // not ours: fall back to the registry, as `sample` does
    return child.exitCode === null && child.signalCode === null;
  };
  const samples = await runSampler(opts, known);
  timers.forEach(clearTimeout);
  for (const { child } of children) child.stdin.end();
  return { cwd, samples, sessions: [...byId.keys()], elapsedS: Math.round((Date.now() - start) / 1000) };
}

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) out[a.slice(2)] = argv[i + 1]?.startsWith("--") || argv[i + 1] === undefined ? true : argv[++i];
    else out._.push(a);
  }
  return out;
}

async function main() {
  const a = args(process.argv.slice(2));
  const cmd = a._[0];
  const os = await import("node:os");
  const opts = {
    claudeHome: a["claude-home"] ?? join(homedir(), ".claude"),
    stateDir: a["state-dir"],
    interval: Number(a.interval ?? 10),
    duration: Number(a.duration ?? 600),
    horizon: Number(a.horizon ?? 7200),
    out: a.out ?? `mirror-liveness-${Date.now()}.jsonl`,
    booted: Date.now() - Math.round(os.uptime() * 1000),
    sessions: Number(a.sessions ?? 3),
    schedule: String(a.schedule ?? "0,60,480,540").split(",").map(Number),
    stagger: Number(a.stagger ?? 20),
    model: a.model ?? "haiku",
    claude: a.claude ?? "claude",
  };
  if (cmd === "sample") {
    const n = await runSampler(opts);
    console.log(JSON.stringify({ samples: n, out: opts.out, summary: summarize(readRecords([opts.out])) }, null, 2));
  } else if (cmd === "drive") {
    const result = await runDriver(opts);
    console.log(JSON.stringify({ ...result, out: opts.out, summary: summarize(readRecords([opts.out])) }, null, 2));
  } else if (cmd === "summarize") {
    console.log(JSON.stringify(summarize(readRecords(a._.slice(1))), null, 2));
  } else {
    console.error("usage: mirror-liveness.mjs sample|drive|summarize [options]   (see the header of this file)");
    process.exit(2);
  }
}

function readRecords(files) {
  return files.filter(existsSync).flatMap((f) =>
    readFileSync(f, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  );
}

if (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
