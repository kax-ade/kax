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
});
