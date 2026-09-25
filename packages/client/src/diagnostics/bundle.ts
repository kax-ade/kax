/**
 * The "Copy diagnostics" bundle (#750): one block of text a person can paste into a bug report, and
 * the redaction that makes it safe to paste.
 *
 * # Why a manual bundle, and no crash reporter
 *
 * CADRE is end-to-end encrypted and says so; a background uploader of crash data would contradict
 * the product's own promise, and #750 frames any crash reporting as "opt-in only, off by default".
 * The decision taken is to add none. This bundle is the mechanism instead: assembled on request,
 * **shown to the user in full before it is copied**, and never sent anywhere by the app.
 *
 * # What is redacted, and where
 *
 * The header lines are built from values this app controls — versions, commits, the platform string,
 * relay **hosts** (the URL is reduced to its host, so a token in a query string cannot ride along) —
 * and are not redacted, because a redactor tuned for secrets would eat a 40-character commit hash.
 *
 * Every free-text section — the daemon log, the transport log, the error — goes
 * through {@link redactDiagnostics}: bearer tokens and JWTs, `token=` / `"secretKey": …` style
 * assignments, long base64 or hex runs (keys, tokens, signatures), and any path under the home
 * directory, which is replaced by `~`. Over-redaction is the accepted failure mode: a log line with
 * a masked session id still helps; a log line with a live token in it is a leak.
 */

import { lastFailedServerRequest, lastServerRequest, type ServerRequestRecord } from "../relay/request-id.js";

/** Everything the bundle can say. Absent fields render as "unknown" rather than disappearing. */
export interface DiagnosticsInput {
  appVersion: string;
  appBuild?: { commit: string; committedAt: string } | null;
  engine?: {
    cadreVersion: string;
    protocolVersion: string;
    build?: { commit: string; committedAt: string } | undefined;
  } | null;
  /** Why there is no engine line, when there is none: "not running", "not available in a browser". */
  engineNote?: string;
  platform: string;
  relayUrls: readonly string[];
  /** The context's transport mode: `direct`, `relay` or `p2p`. */
  transportMode?: string | undefined;
  /** The transport's own telemetry, oldest first (`clientLog.ts`). */
  transportLog: readonly string[];
  daemonLog?: readonly string[] | null;
  /** Why there is no daemon log, when there is none. */
  daemonLogNote?: string;
  lastServerRequestId?: string | undefined;
  /** For the error boundary: what failed to render, and why. */
  error?: { label: string; message: string } | undefined;
  /** The user's home directory, when known, so paths under it can be shown as `~`. */
  homeDir?: string | undefined;
  /** When the bundle was assembled. */
  now: Date;
}

/** How many daemon-log lines the bundle carries. */
export const DAEMON_LOG_LINES = 50;
/** How many transport-log lines the bundle carries. */
export const TRANSPORT_LOG_LINES = 30;

const REDACTED = "[redacted]";

/** Escape a string for use inside a RegExp. */
function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The words a secret's *name* ends with: `refreshToken`, `client_secret`, `authKey`, `usk`. */
const SECRET_NAME =
  "[A-Za-z0-9_-]*?(?:token|secret|password|passwd|passphrase|apikey|api_key|authorization|cookie|usk|signature|credential|credentials|privatekey|private_key|key)\\d*";

/**
 * Mask secrets and home-directory paths in free text. Exported for the tests, which feed it a
 * fixture secret in every shape the bundle could meet one.
 *
 * The rules, in order, and what each one is for:
 *
 * 1. **UUIDs are set aside first** and put back last. Session and machine ids are what make a log
 *    line useful, and they look like the random runs rule 8 masks.
 * 2. **The known home directory** — in every separator style, including the doubled backslashes of
 *    a Windows path written into JSON — becomes `~`, bounded so `/srv/al` does not eat `/srv/alice`.
 * 3. **Any other home-shaped path** — `/Users/<name>`, `/home/<name>`, `/root`, `C:\Users\<name>`
 *    (single or JSON-doubled backslashes, any case), a UNC share — becomes `~`. A name with a space
 *    is caught when a separator follows it.
 * 4. **Bearer / Basic credentials and JWTs.**
 * 5. **Query-string values**, whatever the parameter is called: `?code=`, `?t=`, `&token=`.
 * 6. **`name=value` pairs whose name ends like a secret's**, quoted (to the closing quote) or not,
 *    with `=`, `:` or a URL-encoded `%3D`; and **CLI flags** such as `--key <k>`.
 * 7. **Recovery codes** (`XXXX-XXXX-XXXX-XXXX`, the account-recovery format).
 * 8. **Long random runs**: 32+ characters of base64/base64url/hex that mix letters and digits, or
 *    upper and lower case (a random token with no digit still has both). The
 *    hyphen is in the class — base64url tokens contain it — and `/` is not, so paths and routes
 *    survive. A 40-hex commit in a log line is masked too; that is the accepted cost.
 *
 * Over-redaction is the accepted failure mode, and the user reads the result before copying it.
 */
export function redactDiagnostics(text: string, homeDir?: string): string {
  const held: string[] = [];
  let out = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, (uuid) => {
    held.push(uuid);
    return `\u0000${held.length - 1}\u0000`;
  });

  // 2. The known home directory.
  if (homeDir && homeDir.length > 1) {
    const trimmed = homeDir.replace(/[\\/]+$/, "");
    const variants = new Set([
      trimmed,
      trimmed.replace(/\\/g, "/"),
      trimmed.replace(/\//g, "\\"),
      trimmed.replace(/\\/g, "\\\\"),
      trimmed.replace(/\//g, "\\\\"),
    ]);
    for (const variant of variants) {
      out = out.replace(new RegExp(`${literal(variant)}(?=[\\\\/\\s"':,;)\\]}]|$)`, "gi"), "~");
    }
  }

  // 3. Any other home-shaped path.
  out = out
    .replace(/\/(?:Users|home)\/[^/\n"']+(?=\/)/gi, "~")
    .replace(/\/(?:Users|home)\/[^/\s"']+/gi, "~")
    .replace(/\/root(?=[/\s"']|$)/g, "~")
    .replace(/[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\n"']+(?=\\|\/)/gi, "~")
    .replace(/[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s"']+/gi, "~")
    .replace(/(?:\\\\){1,2}[^\\\s"']+(?:\\\\|\\)[^\\\s"']+(?:\\\\|\\)[^\\\s"']+/g, "~");

  // 4. Bearer / Basic credentials and JWTs.
  out = out
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/\b(Basic)\s+[A-Za-z0-9+/=]{12,}/gi, `$1 ${REDACTED}`)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED);

  // 5. Query-string values.
  out = out.replace(/([?&][A-Za-z0-9_.-]+=)[^&\s"'#]+/g, `$1${REDACTED}`);

  // 6. Secret-named pairs, quoted then unquoted, and CLI flags.
  out = out
    .replace(
      new RegExp(`(["']?)\\b(${SECRET_NAME})\\1(\\s*(?::|=|%3D)\\s*)(["'])(?:\\\\.|(?!\\4)[^\\\\])*\\4`, "gi"),
      (_m, q: string, name: string, sep: string, vq: string) => `${q}${name}${q}${sep}${vq}${REDACTED}${vq}`,
    )
    .replace(
      new RegExp(`\\b(${SECRET_NAME})(\\s*(?::|=|%3D)\\s*)(?!\\[redacted\\])([^\\s"',;}&]+)`, "gi"),
      (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`,
    )
    .replace(/(--(?:key|auth-key|token|refresh-token|secret|password|usk|recovery(?:-code)?)(?:=|\s+))(\S+)/gi, `$1${REDACTED}`);

  // 7. Recovery codes.
  out = out.replace(/\b[A-Z0-9]{4}(?:-[A-Z0-9]{4}){3,}\b/g, REDACTED);

  // 8. Long random runs.
  out = out.replace(/[A-Za-z0-9+_-]{32,}={0,2}/g, (run) =>
    (/\d/.test(run) && /[A-Za-z]/.test(run)) || (/[a-z]/.test(run) && /[A-Z]/.test(run)) ? REDACTED : run,
  );

  // eslint-disable-next-line no-control-regex -- a control character, matched on purpose
  return out.replace(/\u0000(\d+)\u0000/g, (_m, at: string) => held[Number(at)] ?? "");
}

/** A relay URL reduced to its host, so nothing in its path or query can reach the bundle. */
export function relayHost(url: string): string {
  try {
    return new URL(url).host || "unknown";
  } catch {
    return "unparseable relay URL";
  }
}

/**
 * The active data path, from the transport's own telemetry: the most recent `data path open` or
 * `relay-socket floor` line wins. Named the way the issue does — direct, TURN, or the relay floor.
 */
export function activeDataPath(transportLog: readonly string[]): string | undefined {
  for (let at = transportLog.length - 1; at >= 0; at -= 1) {
    const line = transportLog[at] ?? "";
    const open = /data path open path=([a-z-]+)/.exec(line);
    if (open) {
      if (open[1] === "direct") return "direct (WebRTC)";
      if (open[1] === "relay-turn") return "TURN (WebRTC through a relay)";
      return "relay floor (frames through the relay socket)";
    }
    if (line.includes("relay-socket floor")) return "relay floor (frames through the relay socket)";
  }
  return undefined;
}

function commitLine(build: { commit: string; committedAt: string } | null | undefined): string {
  return build ? `${build.commit} (${build.committedAt})` : "unknown";
}

/** The bundle, as the text the user sees and copies. */
export function buildDiagnostics(input: DiagnosticsInput): string {
  const redact = (text: string): string => redactDiagnostics(text, input.homeDir);
  const hosts = [...new Set(input.relayUrls.map(relayHost))];
  const lines: string[] = [
    "CADRE diagnostics",
    `generated: ${input.now.toISOString()}`,
    "",
    `app: ${input.appVersion}`,
    `app build: ${commitLine(input.appBuild)}`,
    input.engine
      ? `engine: cadred ${input.engine.cadreVersion} (protocol ${input.engine.protocolVersion})`
      : `engine: ${input.engineNote ?? "unknown"}`,
    `engine build: ${commitLine(input.engine?.build)}`,
    `platform: ${input.platform}`,
    `relay: ${hosts.length > 0 ? hosts.join(", ") : "none"}`,
    `transport: ${input.transportMode ?? "not connected"}`,
    `data path: ${activeDataPath(input.transportLog) ?? "no WebRTC data path reported"}`,
    // Not redacted: #819's allowlist (`relay/request-id.ts`) admits only short `[A-Za-z0-9._:-]` ids,
    // they name one log line and nothing else, and a 32-hex id would otherwise be masked as a key.
    `last server request id: ${input.lastServerRequestId ?? "none recorded"}`,
  ];
  if (input.error) {
    lines.push("", `error in ${input.error.label}:`, redact(input.error.message));
  }
  lines.push("", `daemon log (last ${DAEMON_LOG_LINES} lines):`);
  if (input.daemonLog && input.daemonLog.length > 0) {
    lines.push(...input.daemonLog.slice(-DAEMON_LOG_LINES).map(redact));
  } else {
    lines.push(`  ${input.daemonLogNote ?? "not available"}`);
  }
  lines.push("", `transport log (last ${TRANSPORT_LOG_LINES} lines):`);
  if (input.transportLog.length > 0) {
    lines.push(...input.transportLog.slice(-TRANSPORT_LOG_LINES).map(redact));
  } else {
    lines.push("  nothing logged");
  }
  return lines.join("\n");
}

/**
 * The home directory implied by a state directory, when it is the default `<home>/.cadre`.
 *
 * The webview has no home-directory API; the daemon's state directory is the one path it is told,
 * and in the ordinary installation it sits directly under home.
 */
export function homeFromStateDir(stateDir: string | undefined | null): string | undefined {
  if (!stateDir) return undefined;
  const match = /^(.*)[\\/]\.cadre[\\/]?$/.exec(stateDir);
  return match?.[1] || undefined;
}

/**
 * The relay request ids this client has seen (#749), for the bundle's header line: the most recent
 * *failed* request first, because that is the one a bug report is about, then the latest of any
 * kind when it is a different one. `undefined` when none was recorded.
 */
export function describeServerRequests(
  failed: ServerRequestRecord | null = lastFailedServerRequest(),
  latest: ServerRequestRecord | null = lastServerRequest(),
): string | undefined {
  const show = (record: ServerRequestRecord): string => `${record.id} (HTTP ${record.status} at ${record.at})`;
  if (failed && latest && latest.id !== failed.id) return `${show(failed)}; latest ${show(latest)}`;
  const one = failed ?? latest;
  return one ? show(one) : undefined;
}
