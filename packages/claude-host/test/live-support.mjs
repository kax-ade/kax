/**
 * The harness `live.test.mjs` and `live-account.test.mjs` share: a host spoken to over a real pipe,
 * and a gate on the machine's `claude`.
 *
 * Split out of `live.test.mjs` when its one account-needing case moved to a file of its own, so the
 * two files cannot drift apart in how they start a host or how they skip.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { FrameReader, encodeFrame } from "../src/frames.mjs";

export const HOST = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "host.mjs");
export const CLAUDE = process.env.CADRE_CLAUDE_PATH;

/** Spawn the host and speak frames to it, with a `next` that rejects rather than hanging. */
export function startHost() {
  const child = spawn(process.execPath, [HOST], { stdio: ["pipe", "pipe", "pipe"] });
  const reader = new FrameReader();
  const heads = [];
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    for (const frame of reader.push(chunk)) heads.push(frame.head);
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const wait = (predicate, ms) =>
    new Promise((res, rej) => {
      const deadline = Date.now() + ms;
      const poll = () => {
        const found = heads.find(predicate);
        if (found !== undefined) return res(found);
        if (Date.now() > deadline) {
          return rej(new Error(`timed out; saw ${JSON.stringify(heads)}\nstderr: ${stderr}`));
        }
        setTimeout(poll, 25);
      };
      poll();
    });
  return {
    child,
    heads,
    stderr: () => stderr,
    send: (head) => child.stdin.write(encodeFrame(head)),
    next: wait,
  };
}

/**
 * Run `body` with a started host, or **skip the case for real**.
 *
 * # Why this takes the test context
 *
 * The first version logged a warning and returned, which is a *passing test body* — so a suite that
 * exercised none of these boundaries reported the same green as one that exercised all of them, and
 * the drift job would have gone quiet without anyone noticing. `live.test.mjs`'s header says "a
 * skip is not a green"; `ctx.skip()` is what makes that true, because vitest reports the case as
 * skipped and the drift job's `assert-vitest-ran.mjs` fails on it. (Raised by an independent review.)
 */
export async function withRealClaude(ctx, body) {
  if (CLAUDE === undefined || CLAUDE === "") {
    return ctx.skip();
  }
  if (!existsSync(CLAUDE)) {
    throw new Error(`CADRE_CLAUDE_PATH names ${CLAUDE}, which does not exist`);
  }
  const host = startHost();
  try {
    await host.next((h) => h.method === "ready", 10_000);
    await body(host);
  } finally {
    host.child.kill("SIGKILL");
  }
}

/**
 * Wait for a frame that arrives **after** `from` frames have already been seen.
 *
 * `startHost().next()` searches the whole retained history, which is what makes an assertion after
 * an action meaningless on its own: the predicate "any event" is already satisfied by the
 * handshake, so deleting the code under test would still pass. This is the fix for that — call it
 * with `host.heads.length` taken *before* the action, and only frames that arrive afterwards can
 * satisfy it. (Raised by an independent review.)
 */
export function nextFrom(host, from, predicate, ms = 60_000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    const poll = () => {
      const found = host.heads.slice(from).find(predicate);
      if (found !== undefined) return resolve(found);
      if (Date.now() > deadline) {
        return reject(
          new Error(
            `timed out waiting for a frame after index ${from}; saw ${JSON.stringify(host.heads)}\n` +
              `stderr: ${host.stderr()}`,
          ),
        );
      }
      setTimeout(poll, 25);
    };
    poll();
  });
}
