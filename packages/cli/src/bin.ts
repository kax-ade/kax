#!/usr/bin/env node
import os from "node:os";
import readline from "node:readline";
import { main, type CliIo } from "./cli.js";

async function* stdinLines(): AsyncIterable<string> {
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) yield line;
}

function waitForShutdown(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
  });
}

const io: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  input: stdinLines(),
  userId: os.userInfo().username || "cli",
  name: os.userInfo().username || "cli",
  waitForShutdown,
};

void main(process.argv.slice(2), io).then((code) => {
  process.exitCode = code;
});
