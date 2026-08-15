import { describe, expect, it } from "vitest";
import { loadRelayConfig, RelayConfigError } from "./config.js";

const SECRET = "x".repeat(32);
const DEFAULT_WEB_ROOT = "/repo/packages/relay/dist/web";

/** A minimal environment every deployment must supply, used as the base for each case. */
function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    RELAY_JWT_SECRET: SECRET,
    DATABASE_URL: "postgresql://cadre:pw@postgres:5432/cadre",
    WEB_BASE_URL: "https://relay.example",
    ...overrides,
  };
}

function load(env: NodeJS.ProcessEnv, isDirectory: (path: string) => boolean = () => true): ReturnType<typeof loadRelayConfig> {
  return loadRelayConfig(env, { defaultWebRoot: DEFAULT_WEB_ROOT, isDirectory });
}

/** The problems for one env, or [] when it loads. Keeps the assertions about messages. */
function problems(env: NodeJS.ProcessEnv, isDirectory?: (path: string) => boolean): readonly string[] {
  try {
    load(env, isDirectory);
    return [];
  } catch (err) {
    if (err instanceof RelayConfigError) return err.problems;
    throw err;
  }
}

describe("loadRelayConfig", () => {
  it("accepts a minimal deployment", () => {
    const config = load(baseEnv());
    expect(config.port).toBe(8787);
    expect(config.webBaseUrl).toBe("https://relay.example");
    expect(config.emailTransport).toBe("console");
    expect(config.requireEmailVerification).toBe(false);
    expect(config.accessTokenTtlSeconds).toBe(3600);
    expect(config.refreshTokenTtlSeconds).toBe(2_592_000);
    expect(config.archive).toBeUndefined();
  });

  it("reports every problem at once rather than one restart per typo", () => {
    const found = problems({ EMAIL_TRANSPORT: "smtp" });
    expect(found.length).toBeGreaterThanOrEqual(4);
    expect(found.join("\n")).toContain("RELAY_JWT_SECRET");
    expect(found.join("\n")).toContain("DATABASE_URL");
    expect(found.join("\n")).toContain("WEB_BASE_URL");
    expect(found.join("\n")).toContain("SMTP_URL");
  });

  it("puts every problem in the thrown message, not only in .problems", () => {
    try {
      load({});
      expect.unreachable("expected RelayConfigError");
    } catch (err) {
      expect(err).toBeInstanceOf(RelayConfigError);
      expect((err as Error).message).toContain("WEB_BASE_URL");
      expect((err as Error).message).toContain("RELAY_JWT_SECRET");
    }
  });

  it("treats an empty value as unset, because compose expands ${UNSET} to an empty string", () => {
    const config = load(baseEnv({ REDIS_URL: "", TURN_URL: "", TURN_SECRET: "", S3_BUCKET: "" }));
    expect(config.redisUrl).toBeUndefined();
    expect(config.ice.turnUrl).toBeUndefined();
    expect(config.archive).toBeUndefined();
  });

  describe("RELAY_JWT_SECRET", () => {
    it("is required", () => {
      expect(problems(baseEnv({ RELAY_JWT_SECRET: undefined })).join("\n")).toContain("RELAY_JWT_SECRET");
    });

    it("must be at least 32 characters", () => {
      expect(problems(baseEnv({ RELAY_JWT_SECRET: "short" })).join("\n")).toContain("32");
    });
  });

  describe("DATABASE_URL", () => {
    it("is required - Prisma otherwise fails later with its own message", () => {
      expect(problems(baseEnv({ DATABASE_URL: undefined })).join("\n")).toContain("DATABASE_URL");
    });

    it("must be a postgres URL, matching the Prisma datasource", () => {
      expect(problems(baseEnv({ DATABASE_URL: "mysql://cadre@db/cadre" })).join("\n")).toContain("DATABASE_URL");
    });

    it("accepts either spelling of the postgres scheme, as Prisma does", () => {
      expect(problems(baseEnv({ DATABASE_URL: "postgres://cadre:pw@postgres:5432/cadre" }))).toEqual([]);
    });

    it("rejects a scheme with no host behind it", () => {
      expect(problems(baseEnv({ DATABASE_URL: "postgresql://" })).join("\n")).toContain("no host");
    });

    it("is validated exactly as stored, since Prisma reads process.env itself", () => {
      // Trimming here would validate a string Prisma never sees.
      expect(load(baseEnv({ DATABASE_URL: " postgresql://cadre:pw@postgres:5432/cadre " })).databaseUrl)
        .toBe(" postgresql://cadre:pw@postgres:5432/cadre ");
    });
  });

  describe("secrets", () => {
    it("hands back the exact bytes, because a trimmed secret is a different secret", () => {
      // TURN_SECRET in particular: compose passes the untrimmed value to coturn, so a
      // relay that trimmed it would sign credentials coturn rejects.
      const secret = `${"s".repeat(32)} `;
      const config = load(baseEnv({ RELAY_JWT_SECRET: `${SECRET} `, TURN_URL: "turn:relay.example:3478", TURN_SECRET: secret }));
      expect(config.jwtSecret).toBe(`${SECRET} `);
      expect(config.ice.turnSecret).toBe(secret);
    });
  });

  describe("CADRE_BOOTSTRAP_ADMIN_PUBKEY", () => {
    it("is optional", () => {
      expect(load(baseEnv()).bootstrapAdminPublicKey).toBeUndefined();
    });

    it("accepts a 32-byte base64 key, padded or base64url", () => {
      const padded = Buffer.alloc(32, 7).toString("base64");
      const urlSafe = Buffer.alloc(32, 7).toString("base64url");
      expect(load(baseEnv({ CADRE_BOOTSTRAP_ADMIN_PUBKEY: padded })).bootstrapAdminPublicKey).toBe(padded);
      expect(load(baseEnv({ CADRE_BOOTSTRAP_ADMIN_PUBKEY: urlSafe })).bootstrapAdminPublicKey).toBe(urlSafe);
    });

    it("refuses the .env.example placeholder rather than seeding an admin nobody holds", () => {
      const found = problems(baseEnv({ CADRE_BOOTSTRAP_ADMIN_PUBKEY: "base64-ed25519-public-key-of-first-admin" }));
      expect(found.join("\n")).toContain("CADRE_BOOTSTRAP_ADMIN_PUBKEY");
    });
  });

  describe("WEB_BASE_URL", () => {
    it("is required: the old localhost default silently broke every onboarding link", () => {
      const found = problems(baseEnv({ WEB_BASE_URL: undefined }));
      expect(found.join("\n")).toContain("WEB_BASE_URL");
      expect(found.join("\n")).toMatch(/verification|device/i);
    });

    it("must be absolute and http(s)", () => {
      expect(problems(baseEnv({ WEB_BASE_URL: "relay.example" })).join("\n")).toContain("WEB_BASE_URL");
      expect(problems(baseEnv({ WEB_BASE_URL: "ftp://relay.example" })).join("\n")).toContain("WEB_BASE_URL");
    });

    it("rejects a query or fragment, which would corrupt the links built from it", () => {
      expect(problems(baseEnv({ WEB_BASE_URL: "https://relay.example/?a=1" })).join("\n")).toContain("WEB_BASE_URL");
      expect(problems(baseEnv({ WEB_BASE_URL: "https://relay.example/#x" })).join("\n")).toContain("WEB_BASE_URL");
    });

    it("rejects a bare '?' or '#', which parse to an empty search/hash but survive into links", () => {
      expect(problems(baseEnv({ WEB_BASE_URL: "https://relay.example/?" })).join("\n")).toContain("query string");
      expect(problems(baseEnv({ WEB_BASE_URL: "https://relay.example/#" })).join("\n")).toContain("query string");
    });

    it("rejects a URL with no host", () => {
      expect(problems(baseEnv({ WEB_BASE_URL: "https://" })).join("\n")).toContain("WEB_BASE_URL");
    });

    it("drops a trailing slash so links do not come out with '//'", () => {
      expect(load(baseEnv({ WEB_BASE_URL: "https://relay.example/" })).webBaseUrl).toBe("https://relay.example");
      expect(load(baseEnv({ WEB_BASE_URL: "https://relay.example/cadre/" })).webBaseUrl).toBe("https://relay.example/cadre");
    });
  });

  describe("email", () => {
    it("rejects a transport that is neither console nor smtp", () => {
      expect(problems(baseEnv({ EMAIL_TRANSPORT: "sendgrid" })).join("\n")).toContain("EMAIL_TRANSPORT");
    });

    it("requires SMTP_URL when the transport is smtp", () => {
      const found = problems(baseEnv({ EMAIL_TRANSPORT: "smtp", EMAIL_FROM: "cadre@relay.example" }));
      expect(found.join("\n")).toContain("SMTP_URL");
    });

    it("requires SMTP_URL to be an smtp(s) URL", () => {
      const env = baseEnv({ EMAIL_TRANSPORT: "smtp", EMAIL_FROM: "cadre@relay.example", SMTP_URL: "relay.example:25" });
      expect(problems(env).join("\n")).toContain("SMTP_URL");
    });

    it("requires SMTP_URL to name a host - 'smtp:mail' has a scheme and nothing else", () => {
      const env = baseEnv({ EMAIL_TRANSPORT: "smtp", EMAIL_FROM: "cadre@relay.example", SMTP_URL: "smtp:mail" });
      expect(problems(env).join("\n")).toContain("no host");
    });

    it("requires EMAIL_FROM when the transport is smtp - the default is undeliverable", () => {
      const found = problems(baseEnv({ EMAIL_TRANSPORT: "smtp", SMTP_URL: "smtp://mail.example:587" }));
      expect(found.join("\n")).toContain("EMAIL_FROM");
    });

    it("requires an address-shaped EMAIL_FROM", () => {
      const env = baseEnv({ EMAIL_TRANSPORT: "smtp", SMTP_URL: "smtp://mail.example:587", EMAIL_FROM: "cadre relay" });
      expect(problems(env).join("\n")).toContain("EMAIL_FROM");
    });

    it("accepts a complete smtp configuration", () => {
      const config = load(baseEnv({
        EMAIL_TRANSPORT: "smtp",
        SMTP_URL: "smtps://user:pw@mail.example:465",
        EMAIL_FROM: "CADRE <cadre@relay.example>",
      }));
      expect(config.emailTransport).toBe("smtp");
      expect(config.smtpUrl).toBe("smtps://user:pw@mail.example:465");
      expect(config.emailFrom).toBe("CADRE <cadre@relay.example>");
    });

    it("requires EMAIL_TRANSPORT to be stated when verification mail is actually sent", () => {
      const found = problems(baseEnv({ REQUIRE_EMAIL_VERIFICATION: "true" }));
      expect(found.join("\n")).toContain("EMAIL_TRANSPORT");
    });

    it("allows console transport with verification when it is chosen explicitly", () => {
      const config = load(baseEnv({ REQUIRE_EMAIL_VERIFICATION: "true", EMAIL_TRANSPORT: "console" }));
      expect(config.requireEmailVerification).toBe(true);
      expect(config.emailTransport).toBe("console");
    });

    it("rejects a REQUIRE_EMAIL_VERIFICATION that is not true or false", () => {
      const found = problems(baseEnv({ REQUIRE_EMAIL_VERIFICATION: "yes" }));
      expect(found.join("\n")).toContain("REQUIRE_EMAIL_VERIFICATION");
    });
  });

  describe("WEB_ROOT", () => {
    it("falls back to the bundle path and still degrades when it is missing", () => {
      const config = load(baseEnv(), () => false);
      expect(config.webRoot).toBe(DEFAULT_WEB_ROOT);
    });

    it("refuses to start when an explicit WEB_ROOT is not a directory", () => {
      const found = problems(baseEnv({ WEB_ROOT: "/srv/cadre/web" }), () => false);
      expect(found.join("\n")).toContain("WEB_ROOT");
    });

    it("accepts an explicit WEB_ROOT that exists", () => {
      expect(load(baseEnv({ WEB_ROOT: "/srv/cadre/web" }), () => true).webRoot).toBe("/srv/cadre/web");
    });
  });

  describe("archive storage", () => {
    it("is off when no S3 variable is set", () => {
      expect(load(baseEnv()).archive).toBeUndefined();
    });

    it("refuses a partial S3 configuration instead of silently disabling archives", () => {
      const found = problems(baseEnv({ S3_BUCKET: "cadre-archives" }));
      expect(found.join("\n")).toContain("S3_ACCESS_KEY_ID");
      expect(found.join("\n")).toContain("S3_SECRET_ACCESS_KEY");
    });

    it("accepts a complete S3 configuration", () => {
      const config = load(baseEnv({
        S3_ENDPOINT: "http://minio:9000",
        S3_ACCESS_KEY_ID: "key",
        S3_SECRET_ACCESS_KEY: "secret",
        S3_BUCKET: "cadre-archives",
      }));
      expect(config.archive).toMatchObject({
        endpoint: "http://minio:9000",
        region: "us-east-1",
        bucket: "cadre-archives",
        urlTtlSeconds: 300,
      });
    });

    it("rejects a non-numeric ARCHIVE_URL_TTL", () => {
      expect(problems(baseEnv({ ARCHIVE_URL_TTL: "five minutes" })).join("\n")).toContain("ARCHIVE_URL_TTL");
    });
  });

  describe("TURN", () => {
    it("refuses TURN_URL without TURN_SECRET, which would silently serve STUN only", () => {
      expect(problems(baseEnv({ TURN_URL: "turn:relay.example:3478" })).join("\n")).toContain("TURN_SECRET");
    });

    it("refuses TURN_SECRET without TURN_URL", () => {
      expect(problems(baseEnv({ TURN_SECRET: "s".repeat(32) })).join("\n")).toContain("TURN_URL");
    });

    it("refuses TURN_TLS_URL without TURN_URL", () => {
      expect(problems(baseEnv({ TURN_TLS_URL: "turns:relay.example:5349" })).join("\n")).toContain("TURN_URL");
    });

    it("accepts STUN on its own", () => {
      expect(load(baseEnv({ STUN_URL: "stun:relay.example:3478" })).ice.stunUrl).toBe("stun:relay.example:3478");
    });

    it("accepts a complete TURN configuration", () => {
      const config = load(baseEnv({
        STUN_URL: "stun:relay.example:3478",
        TURN_URL: "turn:relay.example:3478",
        TURN_TLS_URL: "turns:relay.example:5349",
        TURN_SECRET: "s".repeat(32),
        TURN_TTL_SECONDS: "600",
      }));
      expect(config.ice).toMatchObject({ turnUrl: "turn:relay.example:3478", turnTtlSeconds: 600 });
    });
  });

  describe("numeric variables", () => {
    it("rejects a non-numeric PORT", () => {
      expect(problems(baseEnv({ PORT: "eight-seven-eight-seven" })).join("\n")).toContain("PORT");
    });

    it("rejects an out-of-range PORT", () => {
      expect(problems(baseEnv({ PORT: "70000" })).join("\n")).toContain("PORT");
    });

    it("rejects a non-numeric or non-positive token TTL", () => {
      expect(problems(baseEnv({ ACCESS_TOKEN_TTL: "1h" })).join("\n")).toContain("ACCESS_TOKEN_TTL");
      expect(problems(baseEnv({ REFRESH_TOKEN_TTL: "0" })).join("\n")).toContain("REFRESH_TOKEN_TTL");
    });

    it("rejects a fractional interval", () => {
      expect(problems(baseEnv({ ARCHIVE_GC_INTERVAL_MS: "1.5" })).join("\n")).toContain("ARCHIVE_GC_INTERVAL_MS");
    });

    it("rejects an interval a Node timer cannot hold, which would clamp to 1ms", () => {
      expect(problems(baseEnv({ ARCHIVE_GC_INTERVAL_MS: "2592000000" })).join("\n")).toContain("ARCHIVE_GC_INTERVAL_MS");
    });

    it("checks a value even when the feature it belongs to is off", () => {
      // No TURN configured, but someone still wrote this line meaning something.
      expect(problems(baseEnv({ TURN_TTL_SECONDS: "1h" })).join("\n")).toContain("TURN_TTL_SECONDS");
    });

    it("tolerates surrounding whitespace on a number", () => {
      expect(load(baseEnv({ ACCESS_TOKEN_TTL: " 1800 " })).accessTokenTtlSeconds).toBe(1800);
    });
  });

  describe("REDIS_URL", () => {
    it("is optional - a single-node relay uses in-memory presence", () => {
      expect(load(baseEnv()).redisUrl).toBeUndefined();
    });

    it("must be a redis URL when set", () => {
      expect(problems(baseEnv({ REDIS_URL: "http://redis:6379" })).join("\n")).toContain("REDIS_URL");
    });
  });

  /**
   * The default is the interesting assertion, not the parsing. The raw ingress keeps its rooms in
   * one process while socket.io's span nodes through the Redis adapter, so a relay that served it
   * by default would silently start accepting connections that a second node breaks. Off until an
   * operator says otherwise.
   */
  describe("RELAY_RAW_WEBSOCKET", () => {
    it("leaves the raw ingress unserved by default", () => {
      expect(load(baseEnv()).rawWebSocket).toBe(false);
    });

    it("serves it when asked", () => {
      expect(load(baseEnv({ RELAY_RAW_WEBSOCKET: "true" })).rawWebSocket).toBe(true);
    });

    it("rejects anything that is not a boolean rather than guessing", () => {
      expect(problems(baseEnv({ RELAY_RAW_WEBSOCKET: "yes" })).join("\n")).toContain("RELAY_RAW_WEBSOCKET");
    });
  });

  describe("TRUST_PROXY", () => {
    // The default matters more than the parsing: it decides whether an unconfigured
    // relay believes a header any caller can write.
    it("defaults to trusting no proxy", () => {
      expect(load(baseEnv()).trustProxy).toBe(false);
    });

    it("reads the booleans, case-insensitively", () => {
      expect(load(baseEnv({ TRUST_PROXY: "true" })).trustProxy).toBe(true);
      expect(load(baseEnv({ TRUST_PROXY: "TRUE" })).trustProxy).toBe(true);
      expect(load(baseEnv({ TRUST_PROXY: "false" })).trustProxy).toBe(false);
    });

    it("reads a hop count as a number, not the string Fastify would treat as an address", () => {
      expect(load(baseEnv({ TRUST_PROXY: "1" })).trustProxy).toBe(1);
      expect(load(baseEnv({ TRUST_PROXY: " 2 " })).trustProxy).toBe(2);
    });

    it("rejects zero hops rather than accepting a second spelling of the default", () => {
      expect(problems(baseEnv({ TRUST_PROXY: "0" })).join("\n")).toContain("TRUST_PROXY");
    });

    /**
     * `Number("1".repeat(400))` is `Infinity`, and proxy-addr reads that as "trust every
     * hop" - so without an upper bound the widest possible setting is reachable by
     * typing a number too large to mean anything.
     */
    it("rejects a hop count too large to be a hop count", () => {
      expect(problems(baseEnv({ TRUST_PROXY: "11" })).join("\n")).toContain("TRUST_PROXY");
      expect(problems(baseEnv({ TRUST_PROXY: "1".repeat(400) })).join("\n")).toContain("TRUST_PROXY");
      // ...and does not fall through to `true` on the way out.
      expect(load(baseEnv({ TRUST_PROXY: "10" })).trustProxy).toBe(10);
    });

    it("reads a comma-separated list of addresses and CIDRs", () => {
      expect(load(baseEnv({ TRUST_PROXY: "10.0.0.0/8, 172.18.0.1" })).trustProxy).toEqual([
        "10.0.0.0/8",
        "172.18.0.1",
      ]);
      // proxy-addr's own names have to survive: rejecting them here would refuse values
      // that work.
      expect(load(baseEnv({ TRUST_PROXY: "loopback" })).trustProxy).toEqual(["loopback"]);
    });

    it("rejects a list with an empty entry, which is usually a trailing comma", () => {
      expect(problems(baseEnv({ TRUST_PROXY: "10.0.0.0/8," })).join("\n")).toContain("TRUST_PROXY");
    });
  });

  /**
   * Token verification (architecture §4.1). The whole group is optional and dormant: with
   * none of it set the relay verifies exactly the HS256 tokens it mints, which is what
   * makes the verifier deployable before `cadre-api` exists to issue anything.
   */
  describe("token verification", () => {
    it("defaults to today's behaviour: no JWKS, HS256 accepted, the documented audiences", () => {
      const config = load(baseEnv());
      expect(config.tokens.jwksUrl).toBeUndefined();
      expect(config.tokens.issuer).toBeUndefined();
      expect(config.tokens.acceptHs256).toBe(true);
      expect(config.tokens.userAudience).toBe("cadre-relay");
      expect(config.tokens.uplinkAudience).toBe("cadre-relay-uplink");
    });

    it("accepts an https JWKS URL with an issuer", () => {
      const config = load(
        baseEnv({ CADRE_API_JWKS_URL: "https://api.example/.well-known/jwks.json", CADRE_API_ISSUER: "cadre-api" }),
      );
      expect(config.tokens.jwksUrl).toBe("https://api.example/.well-known/jwks.json");
      expect(config.tokens.issuer).toBe("cadre-api");
    });

    /**
     * The issuer is what stops a token minted by some other EdDSA signer the relay happens
     * to trust the key set of from being accepted, so a JWKS URL without one is a verifier
     * with `iss` unpinned - refused rather than defaulted.
     */
    it("refuses a JWKS URL with no issuer to pin", () => {
      const found = problems(baseEnv({ CADRE_API_JWKS_URL: "https://api.example/jwks.json" })).join("\n");
      expect(found).toContain("CADRE_API_ISSUER");
    });

    it("refuses to retire HS256 when there is no JWKS to verify anything else with", () => {
      const found = problems(baseEnv({ RELAY_ACCEPT_HS256: "false" })).join("\n");
      expect(found).toContain("RELAY_ACCEPT_HS256");
      // ...but retiring it alongside a configured issuer is the supported end state.
      const config = load(
        baseEnv({
          RELAY_ACCEPT_HS256: "false",
          CADRE_API_JWKS_URL: "https://api.example/jwks.json",
          CADRE_API_ISSUER: "cadre-api",
        }),
      );
      expect(config.tokens.acceptHs256).toBe(false);
    });

    it("rejects a JWKS URL that is not an absolute http(s) URL", () => {
      for (const value of ["jwks.json", "/.well-known/jwks.json", "ftp://api.example/jwks.json", "api.example"]) {
        expect(problems(baseEnv({ CADRE_API_JWKS_URL: value, CADRE_API_ISSUER: "cadre-api" })).join("\n")).toContain(
          "CADRE_API_JWKS_URL",
        );
      }
    });

    /**
     * The JWKS endpoint is a trust anchor: over plaintext, anyone on the path substitutes
     * their own key and mints principals at will. Local dev has no such path, and the
     * compose stack's `cadre-api` will be reached over the loopback/host-local address
     * before TLS terminates anywhere, so http is allowed there and nowhere else - stricter
     * than the generic URL check the other variables share.
     */
    it("allows http only for loopback hosts", () => {
      for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
        expect(
          load(baseEnv({ CADRE_API_JWKS_URL: `http://${host}:8080/jwks.json`, CADRE_API_ISSUER: "cadre-api" })).tokens
            .jwksUrl,
        ).toBe(`http://${host}:8080/jwks.json`);
      }
      for (const host of ["api.example", "10.0.0.5", "localhost.example.com", "notlocalhost"]) {
        expect(
          problems(baseEnv({ CADRE_API_JWKS_URL: `http://${host}/jwks.json`, CADRE_API_ISSUER: "cadre-api" })).join(
            "\n",
          ),
        ).toContain("CADRE_API_JWKS_URL");
      }
    });

    /**
     * A JWKS is public, so credentials in the URL buy nothing - and `server.ts` logs the
     * URL at startup, so they would be copied into the log of every relay that has them.
     */
    it("refuses a JWKS URL carrying credentials", () => {
      const found = problems(
        baseEnv({ CADRE_API_JWKS_URL: "https://user:pw@api.example/jwks.json", CADRE_API_ISSUER: "cadre-api" }),
      ).join("\n");
      expect(found).toContain("CADRE_API_JWKS_URL");
      expect(found).toContain("credentials");
    });

    /** Whitespace is emptiness everywhere in this file, so "   " must not pin an issuer. */
    it("treats a whitespace-only issuer as unset rather than as an empty iss", () => {
      const found = problems(
        baseEnv({ CADRE_API_JWKS_URL: "https://api.example/jwks.json", CADRE_API_ISSUER: "   " }),
      ).join("\n");
      expect(found).toContain("CADRE_API_ISSUER");
      expect(load(baseEnv({ RELAY_TOKEN_AUDIENCE: "   " })).tokens.userAudience).toBe("cadre-relay");
    });

    it("reads the audience names, and refuses one name for both", () => {
      const config = load(baseEnv({ RELAY_TOKEN_AUDIENCE: "relay-eu", RELAY_UPLINK_AUDIENCE: "uplink-eu" }));
      expect(config.tokens.userAudience).toBe("relay-eu");
      expect(config.tokens.uplinkAudience).toBe("uplink-eu");
      // One name for both would silently undo the machine/user audience separation that
      // lets `cadre-api` reject uplink tokens on product routes by default (§4.1).
      expect(problems(baseEnv({ RELAY_UPLINK_AUDIENCE: "cadre-relay" })).join("\n")).toContain("RELAY_UPLINK_AUDIENCE");
    });

    it("rejects an RELAY_ACCEPT_HS256 that is neither true nor false", () => {
      expect(problems(baseEnv({ RELAY_ACCEPT_HS256: "no" })).join("\n")).toContain("RELAY_ACCEPT_HS256");
      expect(problems(baseEnv({ RELAY_ACCEPT_HS256: "0" })).join("\n")).toContain("RELAY_ACCEPT_HS256");
      expect(load(baseEnv({ RELAY_ACCEPT_HS256: "TRUE" })).tokens.acceptHs256).toBe(true);
    });
  });

  /**
   * The lifecycle outbox consumer (architecture §4.3), which is what turns the epoch floor
   * from a seam into revocation. Dormant as a group, for the same reason the block above is:
   * a deployment that never sets these variables cannot be affected by them.
   */
  describe("lifecycle outbox consumer", () => {
    /** Everything the consumer needs beyond the schema name, since it demands an issuer. */
    const withIssuer = (overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
      baseEnv({
        CADRE_API_JWKS_URL: "https://api.example/jwks.json",
        CADRE_API_ISSUER: "cadre-api",
        RELAY_ACCEPT_HS256: "false",
        ...overrides,
      });

    it("is absent by default, so today's relay keeps no floor and polls nothing", () => {
      expect(load(baseEnv()).apiOutbox).toBeUndefined();
      // Including alongside a fully configured EdDSA verifier: verifying `cadre-api`'s tokens
      // and consuming its outbox are two separate decisions, and 2a shipped only the first.
      expect(load(withIssuer()).apiOutbox).toBeUndefined();
    });

    it("reads the schema, and defaults the consumer identity per host and the poll to 1s", () => {
      const config = load(withIssuer({ CADRE_API_OUTBOX_SCHEMA: "api" }));
      expect(config.apiOutbox?.schema).toBe("api");
      expect(config.apiOutbox?.pollIntervalMs).toBe(1000);
      // Per process, not per deployment: two relays sharing one cursor would each consume
      // events the other never sees, leaving each with a floor full of holes.
      expect(config.apiOutbox?.consumer).toMatch(/^cadre-relay@.+/);
      const named = load(withIssuer({ CADRE_API_OUTBOX_SCHEMA: "api", CADRE_API_OUTBOX_CONSUMER: "relay-eu-1" }));
      expect(named.apiOutbox?.consumer).toBe("relay-eu-1");
    });

    /**
     * The schema name is interpolated into every statement the consumer runs, because an
     * identifier cannot be a bind parameter. This check is the whole injection defence, so it
     * is stated here as well as in the consumer's constructor.
     */
    it("refuses a schema name that is not a bare lower-case identifier", () => {
      for (const schema of ['api"; DROP SCHEMA public; --', "API", "1api", "api-1", "api.lifecycle", "a".repeat(64)]) {
        expect(problems(withIssuer({ CADRE_API_OUTBOX_SCHEMA: schema })).join("\n"), schema).toContain(
          "CADRE_API_OUTBOX_SCHEMA",
        );
      }
      expect(load(withIssuer({ CADRE_API_OUTBOX_SCHEMA: "cadre_api_v2" })).apiOutbox?.schema).toBe("cadre_api_v2");
    });

    it('refuses "public", which is the relay\'s own Prisma-managed schema', () => {
      expect(problems(withIssuer({ CADRE_API_OUTBOX_SCHEMA: "public" })).join("\n")).toContain(
        "CADRE_API_OUTBOX_SCHEMA",
      );
    });

    /**
     * The trap this rule exists to make unreachable: §4.3 requires a token with **no** `aze` to
     * be refused once a floor exists, or omitting the claim would walk around revocation. Only
     * `cadre-api` stamps `aze`. So a relay that consumes the outbox while still minting its own
     * HS256 tokens locks a principal out permanently at its *first* authorization change - a
     * role change, not only a revocation - and the failure appears one bump later, looking like
     * a broken login rather than a misconfiguration.
     */
    it("requires an issuer that stamps `aze` before revocation may be turned on", () => {
      const noJwks = problems(baseEnv({ CADRE_API_OUTBOX_SCHEMA: "api", RELAY_ACCEPT_HS256: "false" })).join("\n");
      expect(noJwks).toContain("CADRE_API_JWKS_URL");

      const hs256Live = problems(
        baseEnv({
          CADRE_API_OUTBOX_SCHEMA: "api",
          CADRE_API_JWKS_URL: "https://api.example/jwks.json",
          CADRE_API_ISSUER: "cadre-api",
        }),
      ).join("\n");
      expect(hs256Live).toContain("RELAY_ACCEPT_HS256");
    });

    /**
     * Set-but-unused reads as "revocation is on" and is not. Same rule, and the same failure
     * mode, as a TURN secret with no TURN URL.
     */
    it("refuses a consumer name or poll interval with no schema to consume", () => {
      expect(problems(baseEnv({ CADRE_API_OUTBOX_CONSUMER: "relay-eu-1" })).join("\n")).toContain(
        "CADRE_API_OUTBOX_SCHEMA",
      );
      expect(problems(baseEnv({ CADRE_API_OUTBOX_POLL_MS: "500" })).join("\n")).toContain("CADRE_API_OUTBOX_SCHEMA");
    });

    it("validates the poll interval like every other timer", () => {
      expect(load(withIssuer({ CADRE_API_OUTBOX_SCHEMA: "api", CADRE_API_OUTBOX_POLL_MS: "250" })).apiOutbox
        ?.pollIntervalMs).toBe(250);
      for (const value of ["0", "-1", "1s", "2147483648"]) {
        expect(
          problems(withIssuer({ CADRE_API_OUTBOX_SCHEMA: "api", CADRE_API_OUTBOX_POLL_MS: value })).join("\n"),
          value,
        ).toContain("CADRE_API_OUTBOX_POLL_MS");
      }
    });

    it("bounds the consumer name, which is a primary key", () => {
      expect(
        problems(withIssuer({ CADRE_API_OUTBOX_SCHEMA: "api", CADRE_API_OUTBOX_CONSUMER: "c".repeat(129) })).join("\n"),
      ).toContain("CADRE_API_OUTBOX_CONSUMER");
    });
  });

  /**
   * The identity writer generation (architecture §10.1). Unlike every other optional block, this
   * one has no dormant state: there is no environment that turns the fence off, because a fence
   * an operator can forget to arm is not a fence.
   */
  describe("the identity writer generation", () => {
    it("claims the state migration 00001 seeds when nothing is configured", () => {
      expect(load(baseEnv()).identityWriter).toEqual({ schema: "api", generation: 1 });
    });

    it("reads the schema from the same variable cadre-api reads", () => {
      // One value, two services: a schema name that could drift between them would point the
      // relay's assertion at a table nobody writes, which looks exactly like absence.
      expect(load(baseEnv({ CADRE_API_DB_SCHEMA: "cadre_api" })).identityWriter.schema).toBe("cadre_api");
    });

    it("falls back to the outbox schema a deployment already told it about", () => {
      const env = baseEnv({
        CADRE_API_OUTBOX_SCHEMA: "cadre_api",
        CADRE_API_JWKS_URL: "https://api.example/jwks",
        CADRE_API_ISSUER: "cadre-api",
        RELAY_ACCEPT_HS256: "false",
      });
      expect(load(env).identityWriter.schema).toBe("cadre_api");
    });

    it("prefers the explicit schema over the outbox one", () => {
      const env = baseEnv({
        CADRE_API_DB_SCHEMA: "explicit",
        CADRE_API_OUTBOX_SCHEMA: "cadre_api",
        CADRE_API_JWKS_URL: "https://api.example/jwks",
        CADRE_API_ISSUER: "cadre-api",
        RELAY_ACCEPT_HS256: "false",
      });
      expect(load(env).identityWriter.schema).toBe("explicit");
    });

    it("refuses a schema name it could not interpolate safely", () => {
      for (const schema of ['api"; DROP SCHEMA public; --', "API", "1api", "a".repeat(64)]) {
        expect(problems(baseEnv({ CADRE_API_DB_SCHEMA: schema })).join("\n"), schema).toContain(
          "CADRE_API_DB_SCHEMA",
        );
      }
    });

    it('refuses "public", where the assertion would find nothing and look installed', () => {
      expect(problems(baseEnv({ CADRE_API_DB_SCHEMA: "public" })).join("\n")).toContain(
        'CADRE_API_DB_SCHEMA must not be "public"',
      );
    });

    it("takes the claimed generation from the environment, for a deployment past a handoff", () => {
      expect(load(baseEnv({ CADRE_RELAY_IDENTITY_WRITER_GENERATION: "3" })).identityWriter.generation).toBe(3);
    });

    it("refuses a generation that is not a positive integer", () => {
      for (const value of ["0", "-1", "1.5", "two"]) {
        expect(
          problems(baseEnv({ CADRE_RELAY_IDENTITY_WRITER_GENERATION: value })).join("\n"),
          value,
        ).toContain("CADRE_RELAY_IDENTITY_WRITER_GENERATION");
      }
    });
  });
});
