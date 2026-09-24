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
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startWebOrigin } from "./origin.js";

export type StackOptions = {
  /** Sets `ALTCHA_HMAC_KEY`, which is the whole subject of #745. */
  altcha: boolean;
  /** `CADRE_API_REQUIRE_EMAIL_VERIFICATION=true`, with console mail so the link can be read back. */
  verification: boolean;
};

export type Stack = {
  /** Where to point the browser. */
  origin: string;
  /** Where to point a request that plays the part of the CLI (`/auth/device/start`). */
  apiOrigin: string;
  /** The most recent verification link the console mail transport printed for `email`. */
  verificationToken(email: string): Promise<string>;
  /** Everything `cadre-api` has written, for a failure message. */
  log(): string;
  stop(): Promise<void>;
};

const HERE = fileURLToPath(new URL(".", import.meta.url));
const DIST = resolve(HERE, "..", "dist");

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => done(port));
    });
  });
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is unset -- e2e/global-setup.ts should have set it`);
  return value;
}

export async function startStack(options: StackOptions): Promise<Stack> {
  const apiPort = await freePort();
  const webPort = await freePort();
  const webOrigin = `http://127.0.0.1:${webPort}`;

  /*
   * The environment is **assembled, not inherited**, for the reason the transport package's Go
   * relay harness gives: a development machine's `DATABASE_URL` names a live database, and its
   * `CADRE_RELAY_REDIS_URL` would join this process to somebody's cluster. Only PATH and HOME come
   * through, and only because a Go binary on some platforms wants them.
   */
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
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
  };
  if (options.altcha) env.ALTCHA_HMAC_KEY = randomBytes(32).toString("hex");
  if (options.verification) {
    env.CADRE_API_REQUIRE_EMAIL_VERIFICATION = "true";
    // Console, which prints the mail -- verification link and all -- to stderr. internal/config
    // refuses verification mode unless the transport is *stated*, so this is not a default.
    env.EMAIL_TRANSPORT = "console";
    env.WEB_BASE_URL = webOrigin;
  }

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
      if (/cadre-api listening on /.test(output)) {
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

  const web = await startWebOrigin({ root: DIST, port: webPort, apiPort });

  return {
    origin: web.origin,
    apiOrigin: `http://127.0.0.1:${apiPort}`,
    log: () => output,
    async verificationToken(email: string): Promise<string> {
      // `[email:console] to=<addr> subject="Verify your email" text="<WEB_BASE_URL>/auth/verify?token=<t>"`
      // -- internal/email's ConsoleTransport, whose format is copied to the character on purpose.
      // The send happens *after* the register transaction commits, so it can land a moment after
      // the 200; poll briefly rather than race it.
      //
      // Note the path: `/auth/verify`, the API route, which caddy sends to `cadre-api` and which
      // answers `{"ok":true}` as JSON -- not `/verify`, the page in this package that calls it and
      // says so in words. So a user who clicks the mailed link today sees raw JSON. Out of scope for
      // #745/#751 (it is a server-side link, kept byte-identical to the relay's on purpose); the
      // spec redeems the token through the page, which is what the page is for.
      const pattern = new RegExp(`\\[email:console\\] to=${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} .*?token=([A-Za-z0-9_-]+)`);
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const match = pattern.exec(output);
        if (match?.[1]) return match[1];
        await new Promise((wait) => setTimeout(wait, 100));
      }
      throw new Error(`no verification mail for ${email} in cadre-api's output:\n${output}`);
    },
    async stop(): Promise<void> {
      await web.stop();
      if (child.exitCode === null) {
        await new Promise<void>((done) => {
          child.once("exit", () => done());
          child.kill("SIGTERM");
        });
      }
    },
  };
}

/** A fresh address per call, so tests sharing the database never collide on `User_email_key`. */
export function freshEmail(label: string): string {
  return `${label}-${randomBytes(6).toString("hex")}@example.test`;
}
