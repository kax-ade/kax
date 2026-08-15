import { statSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
// The audience names live with the verifier that pins them, so a default cannot drift
// between the two files.
import { DEFAULT_TOKEN_AUDIENCE, DEFAULT_UPLINK_AUDIENCE } from "./auth.js";
// Same reasoning for the writer generation: the shipped state lives with the assertion that
// enforces it, not restated here where the two could drift apart.
import { DEFAULT_API_SCHEMA, DEFAULT_IDENTITY_GENERATION, type IdentityWriterClaim } from "./writer-generation.js";

/**
 * Relay configuration, resolved from the environment once at startup (issue #4).
 *
 * The relay used to read `process.env` inline wherever a value happened to be needed,
 * with a plausible default behind every read. That is what made misconfiguration
 * invisible: `WEB_BASE_URL` fell back to `http://localhost:8787`, so a deployed relay
 * mailed every user a verification link to *their own* machine and handed the device
 * flow the same dead URL; `EMAIL_TRANSPORT` fell back to `console`, so verification mail
 * was printed into container logs nobody reads. Both deployments looked healthy.
 *
 * So the rule here is: a value the relay cannot invent is **required**, and a value that
 * only makes sense in one mode is required **in that mode** (`SMTP_URL` when the
 * transport is smtp, `TURN_SECRET` when a TURN URL is configured). Anything genuinely
 * optional - Redis, archive storage, the browser bundle - stays optional, and its
 * absence is a supported deployment rather than a defect.
 *
 * Every problem is collected before throwing. Reporting the first one turns fixing a
 * fresh `.env` into one container restart per typo.
 */

export interface ArchiveConfig {
  endpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  urlTtlSeconds: number;
  gcIntervalMs: number;
  unconfirmedTtlMs: number;
}

export interface IceConfig {
  stunUrl?: string;
  turnUrl?: string;
  turnTlsUrl?: string;
  turnSecret?: string;
  turnTtlSeconds?: number;
}

/**
 * How the relay verifies the tokens it is handed (go-services-migration architecture §4.1).
 *
 * Every field is optional in the environment and the whole group is dormant by default:
 * with no `CADRE_API_JWKS_URL` the relay verifies exactly the HS256 tokens it mints, which
 * is today's behaviour and the only behaviour available until `cadre-api` exists to sign
 * anything. Setting the URL opens a *second*, separately pinned verification path; it does
 * not change the first one.
 */
export interface TokenVerificationConfig {
  /** `cadre-api`'s JWKS endpoint. Absent disables EdDSA verification entirely. */
  jwksUrl?: string;
  /** Expected `iss` on EdDSA tokens. Required whenever `jwksUrl` is set. */
  issuer?: string;
  /** Expected `aud` for user tokens. */
  userAudience: string;
  /** Expected `aud` for machine tokens - deliberately not the user audience. */
  uplinkAudience: string;
  /** Whether the relay's own symmetric tokens are still accepted. */
  acceptHs256: boolean;
}

/**
 * The relay's consumer of `cadre-api`'s lifecycle outbox (architecture §4.3).
 *
 * Dormant as a group, like {@link TokenVerificationConfig} above and for the same reason: with
 * no `CADRE_API_OUTBOX_SCHEMA` there is no consumer, no polling, and no floor, which is exactly
 * the relay's behaviour before this existed. The outbox lives in a schema of the database the
 * relay is already connected to, so the schema name is the only fact the relay does not already
 * have — a second DSN would be a second way to point at the wrong database, and would let the
 * consumer read an outbox from one cluster while the cursor it derives lives in another, which
 * is a cursor that means nothing (a `commit_id` is one cluster's history).
 */
export interface ApiOutboxConfig {
  /** The schema `cadre-api` owns, e.g. `api`. Validated as a bare identifier. */
  schema: string;
  /** Which cursor row is this process's own. Defaults to `cadre-relay@<hostname>`. */
  consumer: string;
  pollIntervalMs: number;
}

export interface RelayConfig {
  port: number;
  jwtSecret: string;
  databaseUrl: string;
  redisUrl?: string;
  /**
   * Serve the raw-WebSocket ingress on `/relay/v1` alongside socket.io (architecture §8.3).
   *
   * **Off by default, and the default is the honest one.** The ingress works, but its rooms live in
   * one process: `@socket.io/redis-adapter` spans nodes and this does not (see `live-ws.ts`). A
   * relay that switched it on by default would, on any multi-node deployment, start accepting
   * connections whose frames may never arrive and whose revocations may never land. It is a flag
   * rather than a derivation from `REDIS_URL` because Redis is also just the presence backend on a
   * single node — the operator knows how many nodes they run and this does not.
   *
   * Nothing speaks the path yet either: §8.3 ships compatible clients *after* the relay serves it,
   * so an off-by-default ingress costs no adoption.
   */
  rawWebSocket: boolean;
  /** Origin the relay tells the outside world to visit. Never has a trailing slash. */
  webBaseUrl: string;
  /**
   * Where the browser bundle is expected. Still only a candidate: a *missing* default
   * bundle degrades to API-only (see `resolveWebRoot` in app.ts), which is why this is
   * a path rather than a validated directory. An explicitly set `WEB_ROOT` that is not
   * a directory is rejected before we get here - that one is a typo, not a deployment.
   */
  webRoot: string;
  /**
   * What Fastify should believe about `X-Forwarded-For` (issue #5). `false` - the
   * default - means the socket's peer address is the client address, which is right for
   * a directly-reachable relay and wrong for one behind the compose stack's TLS
   * terminator: there every request would be attributed to the proxy, collapsing the
   * per-IP rate limit into a single shared bucket and reducing the request log to one
   * repeated container address.
   *
   * `true` trusts the whole chain and is correct exactly when nothing but the proxy can
   * reach the relay (no published port). A number trusts that many hops from the socket
   * inward, and a list trusts named addresses or CIDRs; both are for topologies where
   * the relay is reachable by something other than the proxy, in which case trusting
   * everything would let any such caller name its own address.
   */
  trustProxy: boolean | number | string[];
  requireEmailVerification: boolean;
  emailTransport: "console" | "smtp";
  emailFrom: string;
  smtpUrl?: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  tokens: TokenVerificationConfig;
  /** Absent unless `CADRE_API_OUTBOX_SCHEMA` is set; absent means no revocation consumer. */
  apiOutbox?: ApiOutboxConfig;
  /**
   * What the relay claims when it asserts the identity tables' writer generation (§10.1).
   *
   * Never optional, unlike {@link apiOutbox}: there is no configuration that turns the fence
   * off. Whether the assertion has any effect is the database's answer, not this file's.
   */
  identityWriter: IdentityWriterClaim;
  bootstrapAdminPublicKey?: string;
  ice: IceConfig;
  archive?: ArchiveConfig;
}

export interface RelayConfigOptions {
  /** Path the built `@cadre/relay-web` bundle lands at when `WEB_ROOT` is unset. */
  defaultWebRoot: string;
  /** Test seam for the `WEB_ROOT` check; defaults to a `statSync` directory probe. */
  isDirectory?: (path: string) => boolean;
}

export class RelayConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(formatProblems(problems));
    this.name = "RelayConfigError";
    this.problems = problems;
  }
}

export function formatProblems(problems: readonly string[]): string {
  const count = problems.length === 1 ? "1 problem" : `${problems.length} problems`;
  return [
    `relay configuration is invalid (${count}); see deploy/.env.example:`,
    ...problems.map((problem) => `  - ${problem}`),
  ].join("\n");
}

const DEFAULT_EMAIL_FROM = "cadre-relay@localhost";
const DEFAULT_ACCESS_TOKEN_TTL = 3600;
const DEFAULT_REFRESH_TOKEN_TTL = 2_592_000;
const DEFAULT_ARCHIVE_URL_TTL = 300;
const DEFAULT_ARCHIVE_GC_INTERVAL_MS = 3_600_000;
const DEFAULT_ARCHIVE_UNCONFIRMED_TTL_MS = 86_400_000;
const DEFAULT_S3_REGION = "us-east-1";
const DEFAULT_PORT = 8787;
/** Largest delay `setInterval` can hold; a larger one is clamped to 1ms with a warning. */
const MAX_TIMER_MS = 2_147_483_647;
/** 32 bytes of base64 or base64url: what the deploy README's keypair one-liner prints. */
const BASE64_ED25519_KEY = /^[A-Za-z0-9+/_-]{43}=?$/;
/**
 * Ceiling on `TRUST_PROXY` as a hop count. Real deployments run one or two proxies; the
 * bound exists so that an absurd number cannot become `Infinity` (see the parse below),
 * which proxy-addr treats as "trust every hop".
 */
const MAX_TRUST_PROXY_HOPS = 10;
/** Hosts a plaintext JWKS fetch cannot be intercepted on. `URL` keeps IPv6 brackets. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** One second: the outbox is polled, and a revocation should land well inside the token TTL. */
const DEFAULT_OUTBOX_POLL_MS = 1_000;
/** What may be interpolated into a statement as a schema name. Postgres's own identifier limit. */
const BARE_SQL_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const MAX_SQL_IDENTIFIER_LENGTH = 63;
/** Bounded only so a stray value cannot become an unbounded primary key. */
const MAX_CONSUMER_NAME_LENGTH = 128;

/**
 * Compose expands an unset `${VAR}` to an empty string, so `FOO: ${FOO}` in a compose
 * file always defines `FOO`. Treating `""` as "set" would make every unused optional
 * knob look configured - a relay with `TURN_URL=""` would demand a TURN secret.
 *
 * Whitespace decides *emptiness only*; a non-empty value is returned byte for byte.
 * Trimming it would quietly hand consumers a different string than the one the
 * environment holds - a `TURN_SECRET` with a trailing space would stop matching the
 * secret compose passes coturn, and Prisma reads `DATABASE_URL` from `process.env`
 * itself, so validating a trimmed copy would validate something Prisma never sees.
 * Values where surrounding space is harmless (numbers, booleans, the transport name)
 * trim it where they are parsed.
 */
function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  return raw.trim().length > 0 ? raw : undefined;
}

function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function loadRelayConfig(env: NodeJS.ProcessEnv, options: RelayConfigOptions): RelayConfig {
  const problems: string[] = [];
  const isDirectory = options.isDirectory ?? defaultIsDirectory;

  // A value that is set at all has to be valid, even when the feature it belongs to is
  // switched off. `TURN_TTL_SECONDS=1h` next to an unconfigured TURN is still a line
  // somebody wrote expecting it to mean something.
  const integer = (name: string, fallback: number, { max }: { max?: number } = {}): number => {
    const raw = read(env, name);
    if (raw === undefined) return fallback;
    const value = Number(raw.trim());
    if (!Number.isInteger(value) || value <= 0 || (max !== undefined && value > max)) {
      problems.push(`${name}="${raw}" is not a positive integer${max !== undefined ? ` <= ${max}` : ""}`);
      return fallback;
    }
    return value;
  };

  const boolean = (name: string, fallback: boolean): boolean => {
    const raw = read(env, name);
    if (raw === undefined) return fallback;
    const normalized = raw.trim().toLowerCase();
    if (normalized !== "true" && normalized !== "false") {
      problems.push(`${name}="${raw}" must be "true" or "false"`);
      return fallback;
    }
    return normalized === "true";
  };

  /**
   * Requires an absolute URL with one of `schemes` and a host. Which part carries the
   * host depends on the scheme, and both were measured rather than assumed:
   * `new URL("smtp://mail.example:587").hostname` is "mail.example", while
   * `new URL("turn:relay.example:3478").hostname` is "" and the host is in `pathname`
   * (stun:/turn: URIs have no "//" authority). Without this, `SMTP_URL=smtp:mail`
   * passes a scheme-only check and fails at the first send instead.
   */
  const url = (
    name: string,
    value: string,
    schemes: readonly string[],
    hint: string,
    hostPart: "authority" | "opaque" = "authority",
  ): void => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      problems.push(`${name}="${value}" is not an absolute URL; ${hint}`);
      return;
    }
    if (!schemes.includes(parsed.protocol)) {
      problems.push(`${name}="${value}" must use ${schemes.join(" or ")}; ${hint}`);
      return;
    }
    const host = hostPart === "authority" ? parsed.hostname : parsed.pathname;
    if (host.length === 0) problems.push(`${name}="${value}" names no host; ${hint}`);
  };

  // --- always required -------------------------------------------------------------

  const jwtSecret = read(env, "RELAY_JWT_SECRET");
  if (jwtSecret === undefined) {
    problems.push("RELAY_JWT_SECRET is required (>= 32 chars; `openssl rand -hex 32`)");
  } else if (jwtSecret.length < 32) {
    problems.push(`RELAY_JWT_SECRET is ${jwtSecret.length} chars; at least 32 are required`);
  }

  // Prisma reads this from `process.env` itself (`env("DATABASE_URL")` in schema.prisma);
  // checking it here only moves the failure from the first query to startup, which is
  // why the value is validated exactly as it is stored rather than normalised first.
  const databaseUrl = read(env, "DATABASE_URL");
  if (databaseUrl === undefined) {
    problems.push("DATABASE_URL is required (postgresql://user:password@host:5432/cadre)");
  } else {
    // Prisma accepts both spellings of the postgres scheme.
    url("DATABASE_URL", databaseUrl, ["postgresql:", "postgres:"], "the Prisma datasource is postgres");
  }

  // The one variable a relay genuinely cannot guess. Everything the relay hands a human
  // to click - the verification link and the device-flow page - is built from it.
  const webBaseUrlRaw = read(env, "WEB_BASE_URL");
  let webBaseUrl = "";
  if (webBaseUrlRaw === undefined) {
    problems.push(
      "WEB_BASE_URL is required: it is the origin email verification links and the " +
        "device-flow verificationUrl point at, and the relay cannot guess how it is " +
        'reached from outside (e.g. "https://relay.example" or "http://localhost:8787")',
    );
  } else {
    let parsed: URL | undefined;
    try {
      parsed = new URL(webBaseUrlRaw);
    } catch {
      problems.push(`WEB_BASE_URL="${webBaseUrlRaw}" is not an absolute URL (include the scheme)`);
    }
    if (parsed) {
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        problems.push(`WEB_BASE_URL="${webBaseUrlRaw}" must use http:// or https://`);
      } else if (parsed.hostname.length === 0) {
        problems.push(`WEB_BASE_URL="${webBaseUrlRaw}" names no host`);
      } else if (/[?#]/.test(webBaseUrlRaw)) {
        // The raw string, not `parsed.search`/`parsed.hash`: a bare trailing "?" or "#"
        // parses to an empty search/hash while surviving into the value, and
        // "https://relay.example/?" + "/auth/verify" puts the whole route in a query.
        problems.push(`WEB_BASE_URL="${webBaseUrlRaw}" must not carry a query string or fragment`);
      } else {
        webBaseUrl = webBaseUrlRaw.trim().replace(/\/+$/, "");
      }
    }
  }

  // --- proxy awareness ---------------------------------------------------------------

  // Deliberately defaults to `false`, the safe direction in both topologies: a relay
  // behind a proxy that does not trust it rate-limits everyone as one client, which is
  // visible and annoying, while a directly-reachable relay that *does* trust it lets any
  // caller forge its own address and walk around the rate limit silently.
  const trustProxyRaw = read(env, "TRUST_PROXY")?.trim();
  let trustProxy: boolean | number | string[] = false;
  if (trustProxyRaw !== undefined) {
    const lowered = trustProxyRaw.toLowerCase();
    if (lowered === "true" || lowered === "false") {
      trustProxy = lowered === "true";
    } else if (/^\d+$/.test(trustProxyRaw)) {
      const hops = Number(trustProxyRaw);
      // Both bounds are load-bearing, and the upper one is not hypothetical: the regex
      // admits any number of digits, and `Number("1".repeat(400))` is `Infinity`, which
      // proxy-addr reads as "trust every hop" - i.e. the widest possible setting arrived
      // at by typing a number too big to mean anything. 0 is refused from the other end
      // because it already has a spelling (`false`), and two spellings of the default
      // means one of them looks configured.
      if (hops < 1 || hops > MAX_TRUST_PROXY_HOPS) {
        problems.push(
          `TRUST_PROXY="${trustProxyRaw}" must be a hop count between 1 and ${MAX_TRUST_PROXY_HOPS}; ` +
            'use "false" to trust no proxy',
        );
      } else {
        trustProxy = hops;
      }
    } else {
      // A comma-separated list of addresses or CIDRs, handed to Fastify as-is. Only the
      // obviously-empty entries are rejected here: `proxy-addr` owns the address grammar
      // (it accepts "loopback", "linklocal" and "uniquelocal" as well as IPs and CIDRs),
      // and re-implementing that check here would reject values that work.
      const entries = trustProxyRaw.split(",").map((entry) => entry.trim());
      if (entries.some((entry) => entry.length === 0)) {
        problems.push(
          `TRUST_PROXY="${trustProxyRaw}" has an empty entry; use "true", "false", a hop ` +
            'count, or a comma-separated list of addresses/CIDRs (e.g. "10.0.0.0/8")',
        );
      } else {
        trustProxy = entries;
      }
    }
  }

  const port = integer("PORT", DEFAULT_PORT, { max: 65535 });
  const accessTokenTtlSeconds = integer("ACCESS_TOKEN_TTL", DEFAULT_ACCESS_TOKEN_TTL);
  const refreshTokenTtlSeconds = integer("REFRESH_TOKEN_TTL", DEFAULT_REFRESH_TOKEN_TTL);

  // --- token verification (architecture §4.1) ----------------------------------------

  // Dormant as a group. Unset, all of this resolves to "verify the HS256 tokens the relay
  // mints", which is what the relay did before `cadre-api` was on the horizon - so a
  // deployment that never sets these variables cannot be affected by them.
  const jwksUrl = read(env, "CADRE_API_JWKS_URL")?.trim();
  const apiIssuer = read(env, "CADRE_API_ISSUER")?.trim();
  if (jwksUrl !== undefined) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(jwksUrl);
    } catch {
      problems.push(
        `CADRE_API_JWKS_URL="${jwksUrl}" is not an absolute URL ` +
          "(e.g. https://api.example/.well-known/jwks.json)",
      );
    }
    if (parsed) {
      // Stricter than the shared `url()` check above, and deliberately so: this endpoint is
      // a trust anchor. Fetched over plaintext, anyone on the path substitutes their own
      // signing key and mints whatever principal they like, and no other check in this file
      // would notice. http is therefore allowed only where there is no path to be on.
      // `hostname` is already lower-cased and, for http(s), never empty - `new URL("https://")`
      // and `new URL("https://:8080/")` both throw, so the "names no host" check the other
      // URL variables need has nothing to catch here (measured, not assumed).
      const loopback = LOOPBACK_HOSTS.has(parsed.hostname);
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
        problems.push(
          `CADRE_API_JWKS_URL="${jwksUrl}" must use https:// (http:// is allowed only for ` +
            "localhost/127.0.0.1): the JWKS endpoint is the trust anchor for every token the relay accepts",
        );
      }
      // A JWKS is public by definition, so credentials in the URL buy nothing - and they
      // are copied into the startup log line and into every error that quotes the URL.
      if (parsed.username.length > 0 || parsed.password.length > 0) {
        problems.push(
          "CADRE_API_JWKS_URL must not carry credentials in the URL: a JWKS is public, and " +
            "the URL is written to the relay's log at startup",
        );
      }
    }
    // Without a pinned issuer the relay would accept any token signed by any key that key
    // set happens to publish, for any issuer that ever borrows the endpoint.
    if (apiIssuer === undefined) {
      problems.push(
        'CADRE_API_ISSUER is required when CADRE_API_JWKS_URL is set (the expected "iss", e.g. "cadre-api"); ' +
          "without it the issuer is unpinned",
      );
    }
  }

  const userAudience = read(env, "RELAY_TOKEN_AUDIENCE")?.trim() ?? DEFAULT_TOKEN_AUDIENCE;
  const uplinkAudience = read(env, "RELAY_UPLINK_AUDIENCE")?.trim() ?? DEFAULT_UPLINK_AUDIENCE;
  if (userAudience === uplinkAudience) {
    // The separation is the whole point: a machine credential carrying the user audience
    // is accepted by every route that only checks "is this audience mine".
    problems.push(
      `RELAY_UPLINK_AUDIENCE="${uplinkAudience}" must differ from RELAY_TOKEN_AUDIENCE; machine ` +
        "tokens carry a separate audience so user-facing routes reject them by default",
    );
  }

  const acceptHs256 = boolean("RELAY_ACCEPT_HS256", true);
  if (!acceptHs256 && jwksUrl === undefined) {
    problems.push(
      "RELAY_ACCEPT_HS256=false requires CADRE_API_JWKS_URL: with the symmetric path retired " +
        "and no key set to verify EdDSA against, the relay would accept no token at all",
    );
  }

  // --- the lifecycle outbox consumer (architecture §4.3) -----------------------------

  // Dormant as a group, exactly like the block above: unset, the relay keeps no floor, polls
  // nothing, and `checkToken` behaves as it did before the consumer existed.
  const outboxSchema = read(env, "CADRE_API_OUTBOX_SCHEMA")?.trim();
  const outboxConsumerRaw = read(env, "CADRE_API_OUTBOX_CONSUMER")?.trim();
  const outboxPollRaw = read(env, "CADRE_API_OUTBOX_POLL_MS");
  const outboxPollIntervalMs = integer("CADRE_API_OUTBOX_POLL_MS", DEFAULT_OUTBOX_POLL_MS, { max: MAX_TIMER_MS });
  if (outboxSchema !== undefined) {
    // The schema name is interpolated into every statement the consumer runs, because an
    // identifier cannot be a bind parameter. This is the whole injection defence, so it is the
    // same rule `cadre-api`'s own config applies to the same value.
    if (!BARE_SQL_IDENTIFIER.test(outboxSchema) || outboxSchema.length > MAX_SQL_IDENTIFIER_LENGTH) {
      problems.push(
        `CADRE_API_OUTBOX_SCHEMA="${outboxSchema}" must be a lower-case bare identifier ` +
          `([a-z_][a-z0-9_]*, at most ${MAX_SQL_IDENTIFIER_LENGTH} chars): it is interpolated into every ` +
          "statement the consumer runs, since a schema name cannot be a bind parameter",
      );
    } else if (outboxSchema === "public") {
      // `public` is the schema Prisma manages. Pointing the consumer at it would either find no
      // outbox and go silently dormant, or find something else's table of that name.
      problems.push(
        'CADRE_API_OUTBOX_SCHEMA must not be "public": that is the relay\'s own Prisma-managed ' +
          "schema, and the outbox lives in the separate schema cadre-api migrates (e.g. \"api\")",
      );
    }
    // Without an issuer that stamps `aze`, enabling the floor is a lockout rather than a
    // revocation: the relay's own tokens carry no epoch, and §4.3 requires a token with no `aze`
    // to be **refused** once a floor exists (otherwise omitting the claim would walk around
    // revocation). So the first authorization change for any principal - a role change, not
    // only a revocation - would permanently refuse every token the relay can mint for them.
    // Refused here rather than documented, because the failure appears one bump later and looks
    // like a broken login.
    if (jwksUrl === undefined) {
      problems.push(
        "CADRE_API_OUTBOX_SCHEMA requires CADRE_API_JWKS_URL: the floor refuses a token that " +
          "carries no `aze`, and only cadre-api stamps one, so enabling the consumer against " +
          "relay-minted tokens locks a principal out at its first authorization change",
      );
    }
    if (acceptHs256) {
      problems.push(
        "CADRE_API_OUTBOX_SCHEMA requires RELAY_ACCEPT_HS256=false: the relay's own HS256 tokens " +
          "carry no `aze`, so every one it mints for a principal with a floor is refused. Retire " +
          "the symmetric path before turning revocation on, or leave the consumer unconfigured",
      );
    }
  } else {
    // Set-but-unused is a configuration that reads as "revocation is on" and is not. Same rule
    // as TURN_SECRET without TURN_URL below.
    for (const [name, value] of [
      ["CADRE_API_OUTBOX_CONSUMER", outboxConsumerRaw],
      ["CADRE_API_OUTBOX_POLL_MS", outboxPollRaw],
    ] as const) {
      if (value !== undefined) {
        problems.push(`CADRE_API_OUTBOX_SCHEMA is required when ${name} is set, or nothing consumes the outbox`);
      }
    }
  }
  // Per process, not per deployment. Two relay processes sharing one cursor row leave it holding
  // the furthest either has reached rather than either one's own progress, so a process that
  // restarts resumes past events it never applied. See the "cursor is a maximum too" section of
  // lifecycle-outbox.ts for what that does and does not cost - the floors survive it, the
  // guarantee that every event is seen on every node does not.
  const outboxConsumer = outboxConsumerRaw ?? `cadre-relay@${hostname()}`;
  if (outboxConsumer.length > MAX_CONSUMER_NAME_LENGTH) {
    problems.push(
      `CADRE_API_OUTBOX_CONSUMER is ${outboxConsumer.length} chars; at most ${MAX_CONSUMER_NAME_LENGTH} are allowed`,
    );
  }

  // --- the identity writer generation (architecture §10.1) ---------------------------
  //
  // Unlike every other block in this function, this one has **no dormant state**. There is no
  // "the fence is off" configuration, because a fence an operator can forget to arm is not a
  // fence: the whole hazard is a relay that keeps writing after `cadre-api` took the tables, and
  // that is exactly the moment somebody would have forgotten. So the relay always asserts, and
  // whether the assertion does anything is decided by the *database* — the mechanism being
  // installed or not — never by this file. See writer-generation.ts.
  //
  // What is configured is only *where to look* and *what to claim*.
  //
  // The schema is read from `CADRE_API_DB_SCHEMA`, the same variable `cadre-api` reads, because
  // it is the same fact and one value that two services share cannot drift. `CADRE_API_OUTBOX_SCHEMA`
  // is honoured as a fallback so a deployment that already told the relay where `api` lives does
  // not have to say it twice. The default is `api`, which is what the migration, the deploy
  // scripts and `deploy/sql/*.sql` all use.
  //
  // **Getting the schema wrong is the one silent failure here**: a name that matches no schema
  // looks exactly like a deployment where cadre-api was never introduced, and the relay writes
  // unfenced. That is the price of absence being permitted at all, and it is why the name is
  // taken from the same variable rather than invented.
  const identityWriterSchema = read(env, "CADRE_API_DB_SCHEMA")?.trim() ?? outboxSchema ?? DEFAULT_API_SCHEMA;
  if (!BARE_SQL_IDENTIFIER.test(identityWriterSchema) || identityWriterSchema.length > MAX_SQL_IDENTIFIER_LENGTH) {
    problems.push(
      `CADRE_API_DB_SCHEMA="${identityWriterSchema}" must be a lower-case bare identifier ` +
        `([a-z_][a-z0-9_]*, at most ${MAX_SQL_IDENTIFIER_LENGTH} chars): it is interpolated into the ` +
        "writer-generation assertion, since a schema name cannot be a bind parameter",
    );
  } else if (identityWriterSchema === "public") {
    problems.push(
      'CADRE_API_DB_SCHEMA must not be "public": that is the relay\'s own Prisma-managed schema, ' +
        "and writer_generation lives in the schema cadre-api migrates (e.g. \"api\")",
    );
  }
  // The generation this process claims. Defaults to 1 — what migration 00001 seeds, held by
  // `cadre-relay` — so a deployment that has never performed a cutover configures nothing.
  //
  // After a reverse handoff (a bump back to `cadre-relay` at a higher generation) this must be
  // set, and a relay still claiming 1 is refused as `stale`. That is the same arrangement
  // `recovery.NewWriter` uses on the Go side and it is deliberate: a process that re-read the
  // generation from the database would simply adopt whatever number it found, which would make
  // "bump to the same holder to fence every in-flight writer" do nothing at all.
  const identityWriterGeneration = integer("CADRE_RELAY_IDENTITY_WRITER_GENERATION", DEFAULT_IDENTITY_GENERATION);

  // --- email: mode-conditional -------------------------------------------------------

  const requireVerificationRaw = read(env, "REQUIRE_EMAIL_VERIFICATION");
  let requireEmailVerification = false;
  if (requireVerificationRaw !== undefined) {
    const normalized = requireVerificationRaw.trim().toLowerCase();
    if (normalized !== "true" && normalized !== "false") {
      problems.push(`REQUIRE_EMAIL_VERIFICATION="${requireVerificationRaw}" must be "true" or "false"`);
    }
    requireEmailVerification = normalized === "true";
  }

  const transportRaw = read(env, "EMAIL_TRANSPORT")?.trim();
  let emailTransport: "console" | "smtp" = "console";
  if (transportRaw !== undefined) {
    if (transportRaw !== "console" && transportRaw !== "smtp") {
      problems.push(`EMAIL_TRANSPORT="${transportRaw}" must be "console" or "smtp"`);
    } else {
      emailTransport = transportRaw;
    }
  } else if (requireEmailVerification) {
    // Verification mail is only sent in this mode, and this is the mode where defaulting
    // to `console` means every user waits forever for an email that went to a log file.
    problems.push(
      'REQUIRE_EMAIL_VERIFICATION=true requires EMAIL_TRANSPORT to be set: "smtp" to ' +
        'deliver verification mail, or "console" to accept that it is only printed to the relay log',
    );
  }

  const smtpUrl = read(env, "SMTP_URL");
  const emailFromRaw = read(env, "EMAIL_FROM");
  if (emailTransport === "smtp") {
    if (smtpUrl === undefined) {
      problems.push('SMTP_URL is required when EMAIL_TRANSPORT="smtp" (smtp://user:password@host:587)');
    } else {
      url("SMTP_URL", smtpUrl, ["smtp:", "smtps:"], "use smtp:// or smtps://");
    }
    if (emailFromRaw === undefined) {
      problems.push(
        `EMAIL_FROM is required when EMAIL_TRANSPORT="smtp": the default ${DEFAULT_EMAIL_FROM} is not a deliverable address`,
      );
    } else if (!/[^@\s]@[^@\s]/.test(emailFromRaw)) {
      // Deliberately shallow - "Name <a@b>" and "a@b" both have to pass, and RFC 5322 is
      // not a thing to reimplement here. It catches the shapes that are certainly wrong.
      problems.push(`EMAIL_FROM="${emailFromRaw}" is not an email address`);
    }
  }

  // --- browser bundle ----------------------------------------------------------------

  // A missing *default* bundle is a supported API-only deployment (PR #23), so it is not
  // checked here at all - app.ts degrades and logs. An explicitly set WEB_ROOT is an
  // operator saying "the bundle is here"; if it is not, that is a typo worth refusing.
  const webRootRaw = read(env, "WEB_ROOT");
  if (webRootRaw !== undefined && !isDirectory(resolve(webRootRaw))) {
    problems.push(
      `WEB_ROOT="${webRootRaw}" is not a directory. Unset it to serve the bundle the ` +
        "image builds, or to run API-only",
    );
  }
  const webRoot = webRootRaw ?? options.defaultWebRoot;

  // --- optional dependencies ---------------------------------------------------------

  const redisUrl = read(env, "REDIS_URL");
  if (redisUrl !== undefined) url("REDIS_URL", redisUrl, ["redis:", "rediss:"], "use redis:// or rediss://");

  const rawWebSocket = boolean("RELAY_RAW_WEBSOCKET", false);

  const stunUrl = read(env, "STUN_URL");
  const turnUrl = read(env, "TURN_URL");
  const turnTlsUrl = read(env, "TURN_TLS_URL");
  const turnSecret = read(env, "TURN_SECRET");
  const turnTtlSeconds = integer("TURN_TTL_SECONDS", 3600);
  if (stunUrl !== undefined) url("STUN_URL", stunUrl, ["stun:", "stuns:"], "use stun:host:port", "opaque");
  if (turnUrl !== undefined) url("TURN_URL", turnUrl, ["turn:", "turns:"], "use turn:host:port", "opaque");
  if (turnTlsUrl !== undefined) url("TURN_TLS_URL", turnTlsUrl, ["turns:"], "use turns:host:port", "opaque");
  // GET /ice-servers only issues TURN credentials when both are present, so half a TURN
  // configuration is a relay quietly serving STUN-only to clients behind symmetric NAT.
  if (turnUrl !== undefined && turnSecret === undefined) {
    problems.push("TURN_SECRET is required when TURN_URL is set, or no TURN credentials are issued");
  }
  if (turnSecret !== undefined && turnUrl === undefined) {
    problems.push("TURN_URL is required when TURN_SECRET is set, or the secret is never used");
  }
  if (turnTlsUrl !== undefined && turnUrl === undefined) {
    problems.push("TURN_URL is required when TURN_TLS_URL is set; the TLS URL is offered alongside it");
  }

  // Applied on first boot only, and only while the users table is empty - so a wrong
  // value is not a login failure anyone can retry, it is an admin account nobody holds
  // the key to, occupying the slot the real admin needed. Refusing it also catches
  // .env.example's placeholder being copied through unedited.
  const bootstrapAdminPublicKey = read(env, "CADRE_BOOTSTRAP_ADMIN_PUBKEY")?.trim();
  if (bootstrapAdminPublicKey !== undefined && !BASE64_ED25519_KEY.test(bootstrapAdminPublicKey)) {
    problems.push(
      `CADRE_BOOTSTRAP_ADMIN_PUBKEY="${bootstrapAdminPublicKey}" is not a base64 ed25519 public ` +
        "key (32 bytes). Comment it out to seed no admin; deploy/README.md prints a keypair",
    );
  }

  const s3Endpoint = read(env, "S3_ENDPOINT");
  const s3AccessKey = read(env, "S3_ACCESS_KEY_ID");
  const s3Secret = read(env, "S3_SECRET_ACCESS_KEY");
  const s3Bucket = read(env, "S3_BUCKET");
  const s3Region = read(env, "S3_REGION") ?? DEFAULT_S3_REGION;
  const archiveUrlTtl = integer("ARCHIVE_URL_TTL", DEFAULT_ARCHIVE_URL_TTL);
  // The cap is load-bearing: `setInterval` holds its delay in a 32-bit int and clamps a
  // larger one to 1ms, so an "every 30 days" sweep would instead run continuously.
  const archiveGcIntervalMs = integer("ARCHIVE_GC_INTERVAL_MS", DEFAULT_ARCHIVE_GC_INTERVAL_MS, { max: MAX_TIMER_MS });
  const archiveUnconfirmedTtlMs = integer("ARCHIVE_UNCONFIRMED_TTL_MS", DEFAULT_ARCHIVE_UNCONFIRMED_TTL_MS, {
    max: MAX_TIMER_MS,
  });
  if (s3Endpoint !== undefined) url("S3_ENDPOINT", s3Endpoint, ["http:", "https:"], "use http:// or https://");
  const s3Parts: Array<[string, string | undefined]> = [
    ["S3_ACCESS_KEY_ID", s3AccessKey],
    ["S3_SECRET_ACCESS_KEY", s3Secret],
    ["S3_BUCKET", s3Bucket],
  ];
  const s3Missing = s3Parts.filter(([, value]) => value === undefined).map(([name]) => name);
  const archiveConfigured = s3Missing.length === 0;
  if (s3Missing.length > 0 && s3Missing.length < s3Parts.length) {
    // Previously the relay just skipped archive storage, so a one-line typo turned
    // transcript archival off with no message anywhere.
    problems.push(
      `archive storage is partly configured: ${s3Missing.join(", ")} ${s3Missing.length === 1 ? "is" : "are"} missing. ` +
        "Set all of S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET, or none of them",
    );
  }

  if (problems.length > 0) throw new RelayConfigError(problems);

  return {
    port,
    jwtSecret: jwtSecret as string,
    databaseUrl: databaseUrl as string,
    redisUrl,
    rawWebSocket,
    webBaseUrl,
    webRoot,
    trustProxy,
    requireEmailVerification,
    emailTransport,
    emailFrom: emailFromRaw ?? DEFAULT_EMAIL_FROM,
    smtpUrl,
    accessTokenTtlSeconds,
    refreshTokenTtlSeconds,
    tokens: { jwksUrl, issuer: apiIssuer, userAudience, uplinkAudience, acceptHs256 },
    apiOutbox:
      outboxSchema === undefined
        ? undefined
        : { schema: outboxSchema, consumer: outboxConsumer, pollIntervalMs: outboxPollIntervalMs },
    identityWriter: { schema: identityWriterSchema, generation: identityWriterGeneration },
    bootstrapAdminPublicKey,
    ice: { stunUrl, turnUrl, turnTlsUrl, turnSecret, turnTtlSeconds },
    archive: archiveConfigured
      ? {
          endpoint: s3Endpoint,
          region: s3Region,
          accessKeyId: s3AccessKey as string,
          secretAccessKey: s3Secret as string,
          bucket: s3Bucket as string,
          urlTtlSeconds: archiveUrlTtl,
          gcIntervalMs: archiveGcIntervalMs,
          unconfirmedTtlMs: archiveUnconfirmedTtlMs,
        }
      : undefined,
  };
}
