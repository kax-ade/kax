// Headless-browser verifier for the P2P spike (Tracks A and B).
// Drives client.html in a system Chromium browser (headless) and waits for the
// round-trip reply, so the daemon-side peer (node-peer.ts OR the Rust rust-peer)
// can be validated without manually watching a browser console.
//
// Prereqs: `npm install` (pulls puppeteer-core), a Chromium browser installed,
// the signaling shim running, and a daemon peer running. See README.md.
//
// Browser path resolution order:
//   1. CHROME env var (set to your chrome.exe / msedge.exe if auto-detect fails)
//   2. common Chrome / Edge install locations (Windows, macOS, Linux)
import puppeteer from "puppeteer-core";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { existsSync } from "node:fs";

const CANDIDATES = [
  process.env.CHROME,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

const executablePath = CANDIDATES.find((p) => existsSync(p));
if (!executablePath) {
  console.error("No Chromium browser found. Set CHROME=<path to chrome.exe/msedge.exe> and retry.");
  process.exit(2);
}
console.log("Using browser:", executablePath);

const params = new URLSearchParams();
if (process.env.SIGNALING) params.set("signaling", process.env.SIGNALING);
if (process.env.TOKEN) params.set("token", process.env.TOKEN);
if (process.env.STUN) params.set("stun", process.env.STUN);
if (process.env.TURN) params.set("turn", process.env.TURN);
if (process.env.TURN_USER) params.set("turnUser", process.env.TURN_USER);
if (process.env.TURN_PASS) params.set("turnPass", process.env.TURN_PASS);
if (process.env.RELAY_ONLY) params.set("relayOnly", process.env.RELAY_ONLY);
const qs = params.toString();
const pageUrl = pathToFileURL(resolve("client.html")).href + (qs ? `?${qs}` : "");
const browser = await puppeteer.launch({ executablePath, headless: "new", args: ["--no-sandbox"] });
const page = await browser.newPage();
const lines = [];
page.on("console", (m) => { lines.push(m.text()); console.log("  [page]", m.text()); });
page.on("pageerror", (e) => console.log("  [pageerror]", e.message));

await page.goto(pageUrl);

const deadline = Date.now() + 25_000;
let ok = false;
while (Date.now() < deadline) {
  if (lines.some((l) => l.includes("selected pair"))) { ok = true; break; }
  if (lines.some((l) => l.includes("reply received"))) { ok = true; /* keep looping briefly for the pair line */ }
  await new Promise((r) => setTimeout(r, 200));
}

await browser.close();
console.log(ok ? "VERIFY: PASS — round-trip reply observed" : "VERIFY: FAIL — no reply within 25s");
process.exit(ok ? 0 : 1);
