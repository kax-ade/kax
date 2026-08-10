#!/usr/bin/env node
import os from "node:os";
import readline from "node:readline";
import { main, type CliIo } from "./cli.js";
import { nodeTerminal } from "./run.js";
import { waitForShutdown } from "./shutdown.js";

async function* stdinLines(): AsyncIterable<string> {
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) yield line;
}

const io: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  input: stdinLines(),
  userId: os.userInfo().username || "cli",
  name: os.userInfo().username || "cli",
  // This process's terminal as a byte channel, for `cadre run` (§3.4). The shape and the reasons for
  // each of its decisions live in `run.ts`, next to the wrapper that consumes it.
  terminal: () => nodeTerminal(process.stdin, process.stdout),
  waitForShutdown,
};

void main(process.argv.slice(2), io).then((code) => {
  process.exitCode = code;
});
