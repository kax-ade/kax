/**
 * One `cadre-api` plus the origin that serves the sign-in pages in front of it.
 *
 * Each test group boots its own, because the settings under test are *process* settings:
 * `ALTCHA_HMAC_KEY` decides whether `GET /auth/altcha/challenge` is served at all, and
 * `CADRE_API_REQUIRE_EMAIL_VERIFICATION` decides what `POST /auth/register` does. There is no route
 * that flips either at run time, and there should not be one for a test's sake.
 *
 * All the groups share the one database global-setup.ts created. That is safe because each test
 * registers a fresh address, and `cadre-api` migrates idempotently on every boot (goose's version
 * table makes the second boot a no-op).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect, createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startWebOrigin } from "./origin.js";

export type StackOptions = {
  clerk?: { issuer: string; mode: "clerk" | "mixed" };
  /** Sets `ALTCHA_HMAC_KEY`, which is the whole subject of #745. */
  altcha: boolean;
  /** `CADRE_API_REQUIRE_EMAIL_VERIFICATION=true`, with console mail so the link can be read back. */
  verification: boolean;
  /**
   * `CADRE_API_DEPLOYMENT=public` with no mail configured at all: the hosted alpha before it has an
   * SMTP server (owner decision, 2026-09-26), which boots with verification off. Needs `altcha`,
   * which public mode requires, and excludes `verification`.
   *
   * Public mode also requires an https, non-placeholder `WEB_BASE_URL`. The browser still talks to
   * the loopback origin; the configured one only appears in mailed links (none, here) and in the
   * device flow's `verificationUrl`, which no case here follows.
   */
  publicNoMail?: boolean;
};

export type Stack = {
  /** Where to point the browser. */
  origin: string;
  /** Where to point a request that plays the part of the CLI (`/auth/device/start`). */
  apiOrigin: string;
  /** The verification link the console mail transport printed for `email`, verbatim. */
  verificationLink(email: string): Promise<string>;
  /**
   * The newest link starting `prefix` (`/reclaim#token=`, say), followed by a base64url token, in
   * any mail the console transport printed for `email`. For a mail whose text is more than a bare
   * link, which `verificationLink` expects.
   */
  mailedLink(email: string, prefix: string): Promise<string>;
  /** Everything `cadre-api` has written, for a failure message. */
  log(): string;
  stop(): Promise<void>;
};

const HERE = fileURLToPath(new URL(".", import.meta.url));
const DIST = resolve(HERE, "..", "dist");

/**
 * A port nothing listens on, from below every ephemeral range (Linux starts at 32768, macOS and
 * Windows at 49152) - the same allocator as the Rust tests' `cadre-test-ports` crate. Not a
 * released `listen(0)`: that is an ephemeral port, which every outgoing connection on the runner
 * also draws its local port from, so it is the port most likely to be taken before `cadre-api`
 * binds it (#1546). Each process walks from its own offset so concurrent runs rarely meet.
 */
const PORTS = { start: 20_000, end: 32_000 };
let nextPort = Math.floor(Math.random() * (PORTS.end - PORTS.start));

async function freePort(): Promise<number> {
  const span = PORTS.end - PORTS.start;
  for (let tried = 0; tried < span; tried += 1) {
    const port = PORTS.start + (nextPort++ % span);
    if (await nothingHolds(port)) return port;
  }
  throw new Error(`every port in ${PORTS.start}..${PORTS.end} is taken`);
}

/**
 * On macOS, asked by connecting: a probe listener can leak into a child spawned meanwhile (no
 * `SOCK_CLOEXEC` there) and keep the port listening. Elsewhere by binding, which is safe and fast
 * - a connect to a closed port on Windows takes seconds of SYN retries.
 */
function nothingHolds(port: number): Promise<boolean> {
  if (process.platform === "darwin") {
    return new Promise((done) => {
      const socket = connect(port, "127.0.0.1");
      socket.setTimeout(1_000);
      socket.once("connect", () => (socket.destroy(), done(false)));
      socket.once("timeout", () => (socket.destroy(), done(false)));
      socket.once("error", (err: NodeJS.ErrnoException) => done(err.code === "ECONNREFUSED"));
    });
  }
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is unset -- e2e/global-setup.ts should have set it`);
  return value;
}

export async function startStack(options: StackOptions): Promise<Stack> {
  // The origin first, on a port it binds itself: `cadre-api` needs its address (`WEB_BASE_URL`)
  // before it can start in verification mode, and the proxy target is filled in afterwards.
  const web = await startWebOrigin({ root: DIST });

  /*
   * `cadre-api` logs the address it was *configured* with, not the one it bound, so it cannot be
   * given port 0 and read back. A probed port can still be taken between the probe and the bind -
   * below the ephemeral range only by another listener that chose it - and that shows up as a bind failure at boot, so it is retried on a fresh port rather than
   * reported as a failure of the product.
   */
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const apiPort = await freePort();
    try {
      const api = await startApi(options, apiPort, web.origin);
      web.setApiPort(apiPort);
      return {
        origin: web.origin,
        apiOrigin: `http://127.0.0.1:${apiPort}`,
        log: api.log,
        verificationLink: api.verificationLink,
        mailedLink: api.mailedLink,
        async stop(): Promise<void> {
          await web.stop();
          await api.stop();
        },
      };
    } catch (error) {
      lastError = error;
      if (!/address already in use|bind:/i.test(String(error))) break;
    }
  }
  await web.stop();
  throw lastError;
}

async function startApi(
  options: StackOptions,
  apiPort: number,
  webOrigin: string,
): Promise<Pick<Stack, "log" | "verificationLink" | "mailedLink" | "stop">> {
  /*
   * The environment is **assembled, not inherited**, for the reason the transport package's Go
   * relay harness gives: a development machine's `DATABASE_URL` names a live database, and its
   * `CADRE_RELAY_REDIS_URL` would join this process to somebody's cluster. What does come through
   * is what a Go binary needs from the OS to run at all -- PATH and HOME everywhere, and on Windows
   * the variables without which its networking and `crypto/rand` setup fail (`SystemRoot` above
   * all) -- and nothing that configures `cadre-api`.
   */
  const passthrough = ["PATH", "HOME", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "ComSpec"];
  const env: Record<string, string> = {};
  for (const name of passthrough) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, {
    CADRE_API_ADDR: `127.0.0.1:${apiPort}`,
    CADRE_API_ISSUER: "cadre-web-e2e",
    RELAY_TOKEN_AUDIENCE: "cadre-relay",
    RELAY_UPLINK_AUDIENCE: "cadre-relay-uplink",
    CADRE_API_SIGNING_KEY: randomBytes(32).toString("base64"),
    DATABASE_URL: required("CADRE_WEB_E2E_DSN"),
    CADRE_API_DB_SCHEMA: "api",
    // Registration, login and approval all spend the credential bucket (10 a minute by default,
    // sized for credential stuffing). The suite makes a few dozen such calls from one loopback
    // address in well under a minute, and a 429 there would be a test artefact, not a finding.
    CADRE_API_AUTH_RATE_LIMIT_MAX: "1000",
    CADRE_API_RATE_LIMIT_MAX: "5000",
  });
  if (options.altcha) env.ALTCHA_HMAC_KEY = randomBytes(32).toString("hex");
  if (options.publicNoMail) {
    if (!options.altcha || options.verification) throw new Error("publicNoMail needs altcha and excludes verification");
    env.CADRE_API_DEPLOYMENT = "public";
    env.WEB_BASE_URL = "https://relay.cadre-e2e.zz";
  }
  if (options.verification) {
    env.CADRE_API_REQUIRE_EMAIL_VERIFICATION = "true";
    // Console, which prints the mail -- verification link and all -- to stderr. internal/config
    // refuses verification mode unless the transport is *stated*, so this is not a default.
    env.EMAIL_TRANSPORT = "console";
    env.WEB_BASE_URL = webOrigin;
  }
  if (options.clerk) Object.assign(env, {
    CADRE_API_AUTH_MODE: options.clerk.mode,
    CADRE_CLERK_ISSUER: options.clerk.issuer,
    CADRE_CLERK_CLIENT_ID: "cadre-web-e2e",
    CADRE_CLERK_CLIENT_SECRET: "e2e-client-secret",
    WEB_BASE_URL: webOrigin,
  });

  const child: ChildProcess = spawn(required("CADRE_WEB_E2E_API_BIN"), [], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));

  await new Promise<void>((ready, fail) => {
    const timer = setTimeout(() => fail(new Error(`cadre-api did not report listening within 60s:\n${output}`)), 60_000);
    const check = () => {
      // A JSON record since #749 -- `{"level":"INFO","msg":"listening on :8788 (...)","service":"cadre-api"}`
      // -- so the match is on the message rather than on the old `cadre-api ` line prefix.
      if (/"msg":"listening on /.test(output)) {
        clearTimeout(timer);
        ready();
      }
    };
    child.stderr?.on("data", check);
    child.stdout?.on("data", check);
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`cadre-api exited with ${code} before listening:\n${output}`));
    });
  });

  /*
   * "listening on" is logged *before* `ListenAndServe` binds (cmd/cadre-api/main.go), so a port
   * taken in the meantime surfaces as an exit just after it. Wait for the socket to answer, which
   * is also what turns that exit into a retryable error above rather than a 502 mid-test.
   */
  await waitForSocket(apiPort, () => child.exitCode !== null, () => output);

  return {
    log: () => output,
    async verificationLink(email: string): Promise<string> {
      // `[email:console] to=<addr> subject="Verify your email" text="<WEB_BASE_URL>/verify?token=<t>"`
      // -- internal/email's ConsoleTransport, whose format is copied to the character on purpose.
      // The send happens *after* the register transaction commits, so it can land a moment after
      // the 200; poll briefly rather than race it.
      //
      // The whole URL, not just the token, so the spec opens exactly what a user would click: the
      // link used to name cadre-api's JSON route and showed a browser raw JSON (#787).
      //
      // Since #819 that line is the `msg` of a JSON log record, where every `"` arrives as `\"`,
      // so each record is decoded first and the pattern runs on the message the transport wrote.
      const pattern = new RegExp(`\\[email:console\\] to=${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} .*? text="([^"]+)"`);
      for (let attempt = 0; attempt < 50; attempt += 1) {
        // Newest first: a second mail for the same address would otherwise hand back a link the
        // resend has already invalidated.
        for (const message of logMessages(output).reverse()) {
          const match = pattern.exec(message);
          if (match?.[1]) return match[1];
        }
        await new Promise((wait) => setTimeout(wait, 100));
      }
      throw new Error(`no verification mail for ${email} in cadre-api's output:\n${output}`);
    },
    async mailedLink(email: string, prefix: string): Promise<string> {
      // The text is JSON-quoted in the line, and a link is base64url after `token=`, so the link
      // is matched on its own rather than as the whole quoted text. The reclaim mail is sent after
      // the 200, off the request, so poll briefly.
      const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const recipient = new RegExp(`\\[email:console\\] to=${escape(email)} `);
      const link = new RegExp(`${escape(webOrigin + prefix)}[A-Za-z0-9_-]+`);
      for (let attempt = 0; attempt < 50; attempt += 1) {
        for (const message of logMessages(output).reverse()) {
          if (!recipient.test(message)) continue;
          const match = link.exec(message);
          if (match) return match[0];
        }
        await new Promise((wait) => setTimeout(wait, 100));
      }
      throw new Error(`no ${prefix} mail for ${email} in cadre-api's output:\n${output}`);
    },
    async stop(): Promise<void> {
      if (child.exitCode === null) {
        await new Promise<void>((done) => {
          child.once("exit", () => done());
          child.kill("SIGTERM");
        });
      }
    },
  };
}

/**
 * The message of every line cadre-api has logged: a JSON record's `msg`, or the line itself when it
 * is not one, so a plain-text logger would still match. cadre-api writes every record to stderr and
 * nothing to stdout on the serving path (`cmd/cadre-api/main.go`), so one buffer holding both cannot
 * cut a record in half.
 */
function logMessages(output: string): string[] {
  return output.split("\n").map((line) => {
    try {
      const record: unknown = JSON.parse(line);
      if (record && typeof record === "object" && typeof (record as { msg?: unknown }).msg === "string") {
        return (record as { msg: string }).msg;
      }
    } catch {
      // not a JSON record
    }
    return line;
  });
}

/** Resolves once something accepts a TCP connection on `port`; rejects if `exited()` first. */
async function waitForSocket(port: number, exited: () => boolean, log: () => string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (exited()) throw new Error(`cadre-api exited after reporting its address:\n${log()}`);
    const open = await new Promise<boolean>((done) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        done(true);
      });
      socket.once("error", () => done(false));
    });
    if (open) return;
    await new Promise((wait) => setTimeout(wait, 50));
  }
  throw new Error(`cadre-api never accepted a connection on ${port}:\n${log()}`);
}

/** A fresh address per call, so tests sharing the database never collide on `User_email_key`. */
export function freshEmail(label: string): string {
  return `${label}-${randomBytes(6).toString("hex")}@example.test`;
}
