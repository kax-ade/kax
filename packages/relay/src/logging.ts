import { randomUUID } from "node:crypto";
import type { FastifyServerOptions } from "fastify";
import type { IncomingHttpHeaders } from "node:http";

/**
 * Relay request logging (issue #15).
 *
 * The relay ran with `logger: false`, so it emitted nothing: no request line, no
 * correlation id, and - the concrete cost - no plugin warnings either. `@fastify/static`
 * warns rather than throws when its root is missing, so the relay answered 404 for its
 * own `/`, `/login` and `/device` pages with the explanation discarded (see #1 / PR #23).
 * Enabling Fastify's built-in pino closes that whole class of invisible misconfiguration.
 *
 * Everything here is deliberately fail-closed: the relay handles passwords, JWTs, auth
 * keys, key-grant ciphertext and sealed recovery shares, and a log line is the easiest
 * place in the system to leak one.
 *
 * Known limit: `err.message` and `err.stack` are free text, and no path-based redaction
 * can censor a secret a library has already interpolated into a sentence (a Prisma
 * validation error quoting the arguments it rejected, say). Structured error properties
 * *are* covered - {@link REDACT_PATHS} reaches inside the serialized `err` - so the rule
 * for relay code is: never build an Error message out of a credential or a ciphertext.
 */

export const LOG_LEVEL_ENV = "RELAY_LOG_LEVEL";
export const DEFAULT_LOG_LEVEL = "info";
export const REDACTED = "[redacted]";

export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

const LOG_LEVELS: readonly LogLevel[] = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

/**
 * Query parameters safe to log, and the shape their value has to have. This is an
 * allowlist on purpose: a denylist silently starts leaking the day someone adds a new
 * secret-bearing query parameter, and `GET /auth/verify?token=...` proves that is not
 * hypothetical - the relay mails that URL to users, and pino's default `req` serializer
 * logs `req.url` whole.
 *
 * The value pattern matters as much as the name. These two are opaque ids; a caller who
 * puts something longer in one is not sending an id, so the value is redacted rather
 * than trusted into the log.
 */
const OPAQUE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
export const LOGGABLE_QUERY_PARAMS: ReadonlyMap<string, RegExp> = new Map([
  ["grantMachineId", OPAQUE_ID],
  ["grantSessionId", OPAQUE_ID],
]);

/**
 * Field names whose values must never reach a log record, expanded below into pino
 * `redact` paths. The serializers already drop bodies and headers, so these are a second
 * fence: they hold even if a future route logs `{ body }` or a custom serializer starts
 * including headers.
 */
const SECRET_FIELDS = [
  "authorization",
  "cookie",
  "password",
  "passwordHash",
  "token",
  "accessToken",
  "refreshToken",
  "authKey",
  "apiKey",
  "secret",
  "signature",
  "boxedKey", // key grants (E2E-wrapped session/machine keys)
  "sealedShare", // recovery shares
  "ciphertext", // session frames
  "wrapped",
  "privateKey",
  "credential",
] as const;

/**
 * fast-redact wildcards are not recursive: each `*` consumes exactly one level, and an
 * array index counts as a level, so `body.shares[0].sealedShare` needs four. Measured
 * against pino 10 rather than assumed - `*.*.sealedShare` does *not* reach into an array
 * element, `*.*.*.sealedShare` does. Four levels plus a top-level array form covers every
 * request shape the relay has; deeper nesting than that is the documented limit.
 */
export const REDACT_PATHS: readonly string[] = SECRET_FIELDS.flatMap((field) => [
  field, // { password }
  `*.${field}`, // { body: { password } }
  `*.*.${field}`, // { req: { body: { password } } }
  `*.*.*.${field}`, // { body: { shares: [ { sealedShare } ] } }
  `*[*].${field}`, // { shares: [ { sealedShare } ] }
]);

export function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * `RELAY_LOG_LEVEL` -> pino level, defaulting to `info` in production. An unrecognised
 * value is reported rather than obeyed: silently downgrading to `info` would be fine,
 * but silently doing so after an operator typed `RELAY_LOG_LEVEL=verbose` and expected
 * more output is how the relay got quiet in the first place.
 */
export function resolveLogLevel(raw: string | undefined): { level: LogLevel; rejected?: string } {
  const trimmed = raw?.trim();
  if (!trimmed) return { level: DEFAULT_LOG_LEVEL };
  const normalized = trimmed.toLowerCase();
  if (isLogLevel(normalized)) return { level: normalized };
  return { level: DEFAULT_LOG_LEVEL, rejected: trimmed };
}

/**
 * Strip a URL down to what is safe to log: the path, plus the values of allowlisted
 * query parameters. Everything else becomes `[redacted]` while keeping the key, so a
 * log reader can still tell `/auth/verify?token=[redacted]` from a bare `/auth/verify`.
 */
export function sanitizeUrl(url: string): string {
  const queryStart = url.indexOf("?");
  if (queryStart < 0) return url;
  const path = url.slice(0, queryStart);
  const query = url.slice(queryStart + 1);
  if (query.length === 0) return path;
  const parts = [...new URLSearchParams(query)].map(([key, value]) => {
    const allowed = LOGGABLE_QUERY_PARAMS.get(key);
    return allowed?.test(value)
      ? `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
      : `${encodeURIComponent(key)}=${REDACTED}`;
  });
  return `${path}?${parts.join("&")}`;
}

/**
 * A request id a user can quote in a bug report.
 *
 * Fastify's own generator produces a per-process counter (`req-1`), which collides
 * across restarts and across relay nodes, so a uuid is used instead. An inbound
 * `x-request-id` is honoured - that is what makes desktop -> relay correlation possible -
 * but only after validation: Fastify's `requestIdHeader` support takes the header
 * verbatim, which would let any caller inject newlines, control characters or a megabyte
 * of text into every log line and into a response header. Anything that is not a short
 * opaque token is replaced rather than sanitised.
 */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,64}$/;

export function generateRequestId(req: { headers: IncomingHttpHeaders }): string {
  const inbound = req.headers["x-request-id"];
  const candidate = Array.isArray(inbound) ? inbound[0] : inbound;
  if (typeof candidate === "string" && REQUEST_ID_PATTERN.test(candidate)) return candidate;
  return randomUUID();
}

export interface LoggerOptionsInput {
  level: LogLevel;
  /** Test seam: pino destination. Defaults to stdout, which is where a container wants it. */
  stream?: NodeJS.WritableStream;
}

type FastifyLoggerOption = Exclude<FastifyServerOptions["logger"], boolean | undefined>;

/**
 * The one place the relay's log shape is defined, shared by the server and by the
 * redaction test so the test cannot pass against a configuration production never uses.
 */
export function buildLoggerOptions({ level, stream }: LoggerOptionsInput): FastifyLoggerOption {
  return {
    level,
    ...(stream ? { stream } : {}),
    redact: { paths: [...REDACT_PATHS], censor: REDACTED },
    serializers: {
      /**
       * Fastify's default `req` serializer logs `req.url` raw, query string included.
       * This one sanitises the url and, deliberately, emits only these four fields:
       * anything else attached to a `req` key - headers above all - is dropped rather
       * than serialised. Written defensively because a serializer that throws takes the
       * whole `log()` call with it, and `req` is just an object key any caller can set.
       */
      req(request: unknown) {
        try {
          const raw = (request ?? {}) as { method?: unknown; url?: unknown; host?: unknown; ip?: unknown };
          return {
            method: typeof raw.method === "string" ? raw.method : undefined,
            url: typeof raw.url === "string" ? sanitizeUrl(raw.url) : undefined,
            host: typeof raw.host === "string" ? raw.host : undefined,
            remoteAddress: typeof raw.ip === "string" ? raw.ip : undefined,
          };
        } catch {
          // A throwing getter must not cost the whole record, and must not fall back to
          // the raw object either - that is the unsanitised url we are here to remove.
          return { url: REDACTED };
        }
      },
    },
  } as FastifyLoggerOption;
}
