import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const usage = `node scripts/smoke-multi-machine.mjs --url <relay> --cadre <binary>
  --machine <id-a> --session <session-a> --machine <id-b> --session <session-b>
  [--account <id>] [--watch-account <id>] [--write]

Without --write, only list the roster and read history. With --write, send one
test message to each session. Use two disposable, idle SDK sessions.`;

const timeoutMs = 30_000;
const timed = async (operation) => {
  const start = performance.now();
  const value = await operation();
  return { value, ms: Math.round(performance.now() - start) };
};

function call(binary, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code !== 0) return reject(new Error(`${args.slice(0, 2).join(" ")} failed (${code ?? signal}): ${stderr.trim()}`));
      try { resolve(JSON.parse(stdout)); }
      catch (error) { reject(new Error(`${args.slice(0, 2).join(" ")} returned invalid JSON`, { cause: error })); }
    });
  });
}

function watch(binary, args, sessionId, clientMsgId) {
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  let latest = -1;
  let failure;
  let attached;
  let message;
  let wake;
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => child.once("close", (code, signal) => {
    failure ??= new Error(`watch ended (${code ?? signal}): ${stderr.trim()}`);
    wake?.();
    resolve();
  }));
  child.once("error", (error) => { failure = error; wake?.(); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    try {
      const frame = JSON.parse(line);
      assert.equal(frame.sessionId, sessionId, "watch leaked another session's frame");
      if (frame.type === "session.event") {
        latest = Math.max(latest, frame.seq);
        if (frame.event.kind === "user_message" && frame.event.data?.clientMsgId === clientMsgId) {
          message = frame;
        }
      }
      // The relay can announce presence before the daemon has processed attach. The daemon
      // sends its queue snapshot after replay; use that as the barrier on these idle sessions.
      if (frame.type === "queue.state") attached ??= { fromSeq: latest + 1 };
    } catch (error) { failure = error; }
    wake?.();
  });

  async function waitFor(read, label) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (failure) throw failure;
      const value = read();
      if (value !== undefined) return value;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`${label} timed out: ${stderr.trim()}`);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, remaining);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = undefined;
    }
  }

  return {
    attached: () => waitFor(() => attached, "watch attach"),
    message: () => waitFor(() => message, "matching user_message"),
    async stop() { child.kill(); await done; },
  };
}

async function main() {
  const { values: v } = parseArgs({ options: {
    help: { type: "boolean" }, cadre: { type: "string", default: "cadre" },
    url: { type: "string" }, account: { type: "string" }, "watch-account": { type: "string" },
    machine: { type: "string", multiple: true }, session: { type: "string", multiple: true },
    write: { type: "boolean" },
  } });
  if (v.help) { console.log(usage); return; }
  assert(v.url && v.machine?.length === 2 && v.machine.every(Boolean) && v.machine[0] !== v.machine[1]
    && v.session?.length === 2 && v.session.every(Boolean), usage);

  const relay = (account) => ["--url", v.url, ...(account ? ["--account", account] : [])];
  const sender = relay(v.account);
  const reader = relay(v["watch-account"] ?? v.account);
  const { value: roster, ms: rosterMs } = await timed(() => call(v.cadre, ["ps", "--json", ...sender]));
  console.log(`Roster: ${rosterMs} ms`);

  // Finish read-only checks for both machines before either session gets a message.
  await Promise.all(v.machine.map(async (machineId, i) => {
    const sessionId = v.session[i];
    const machine = roster.machines.find((m) => m.machineId === machineId);
    assert(machine?.online && machine.answered, `${machineId} did not answer the roster`);
    assert(machine.sessions.some((s) => s.sessionId === sessionId), `${sessionId} was not listed on ${machineId}`);
    const { value: history, ms } = await timed(() => call(v.cadre, ["session", "history", sessionId, "--machine", machineId, ...reader]));
    assert.equal(history.type, "session.history.result");
    assert.equal(history.sessionId, sessionId);
    assert.equal(history.machineId, machineId);
    assert(Array.isArray(history.events) && !history.error, `${sessionId} failed to load history`);
    console.log(`${machineId}: history ${ms} ms (${history.events.length} events)`);
  }));
  if (!v.write) return;

  for (const [i, machineId] of v.machine.entries()) {
    const sessionId = v.session[i];
    const target = [sessionId, "--machine", machineId];
    const id = randomUUID();
    const text = `CADRE collaboration smoke test (${id}); reply OK without using tools.`;
    const open = (from) => watch(v.cadre, ["session", "watch", ...target, ...reader, "--from-seq", String(from)], sessionId, id);
    const live = open(0);
    let fromSeq;
    let seen;
    try {
      const { value: attached, ms: attachMs } = await timed(() => live.attached());
      ({ fromSeq } = attached);
      const [{ value: receipt, ms: sendMs }, { value: seenLive, ms: liveMs }] = await Promise.all([
        timed(() => call(v.cadre, ["session", "send", ...target, ...sender, "--text", text, "--client-msg-id", id])),
        timed(() => live.message()),
      ]);
      assert.equal(receipt.type, "session.inputAccepted");
      assert.equal(receipt.sessionId, sessionId);
      assert.equal(receipt.clientMsgId, id);
      seen = seenLive;
      assert(seen.seq >= fromSeq, "the matching message was not a live event");
      assert.equal(seen.event.data.text, text);
      console.log(`${machineId}: attach ${attachMs} ms, send receipt ${sendMs} ms, observed live ${liveMs} ms`);
    } finally { await live.stop(); }

    const replay = open(fromSeq);
    try {
      const { value: frame, ms } = await timed(() => replay.message());
      assert.equal(frame.seq, seen.seq);
      assert.deepEqual(frame.event, seen.event);
      console.log(`${machineId}: replay ${ms} ms`);
    } finally { await replay.stop(); }
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
