/**
 * #750: the diagnostics bundle carries what a report needs and **no token** — tested with a fixture
 * token planted in every shape the bundle can meet one: a relay URL's query, a bearer header, a JWT,
 * a JSON credential, a `key=value` pair, a bare key, and a path under the home directory.
 */
import { describe, expect, it } from "vitest";
import {
  activeDataPath,
  buildDiagnostics,
  homeFromStateDir,
  redactDiagnostics,
  relayHost,
  type DiagnosticsInput,
} from "./bundle.js";

const FIXTURE_TOKEN = "cadre_fixture_TOKEN_0123456789abcdefABCDEF0123456789";
const FIXTURE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.c2lnbmF0dXJlLWZpeHR1cmU";
const SESSION_ID = "3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b";

function input(overrides: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
  return {
    appVersion: "0.2.0",
    appBuild: { commit: "abc1234", committedAt: "2026-09-24T10:00:00Z" },
    engine: { cadreVersion: "0.2.0", protocolVersion: "0.1.0", build: { commit: "def5678", committedAt: "2026-09-24T09:00:00Z" } },
    platform: "MacIntel — Mozilla/5.0",
    relayUrls: [`https://relay.example.com/api?token=${FIXTURE_TOKEN}`, "wss://relay.example.com/ws"],
    transportMode: "p2p",
    transportLog: [
      "[cadre:webrtc] data path open path=relay-turn pairLocal=relay pairRemote=host",
      `[cadre:relay] refused a session key grant for machine=m-1 session=${SESSION_ID}`,
    ],
    daemonLog: [
      `2026-09-24T10:00:00Z INFO cadred authorization: Bearer ${FIXTURE_TOKEN}`,
      `2026-09-24T10:00:01Z WARN relay sent ${FIXTURE_JWT}`,
      `2026-09-24T10:00:02Z INFO wrote {"refreshToken":"${FIXTURE_TOKEN}","displayName":"Dee"}`,
      `2026-09-24T10:00:03Z INFO loopback token=${FIXTURE_TOKEN} accepted`,
      `2026-09-24T10:00:04Z INFO key material ${FIXTURE_TOKEN}`,
      `2026-09-24T10:00:05Z INFO opened /Users/alice/.cadre/logs/daemon.log for session ${SESSION_ID}`,
      "2026-09-24T10:00:06Z INFO C:\\Users\\alice\\AppData\\Local\\Gear Cadre\\cadre.exe started",
    ],
    lastServerRequestId: "0123456789abcdef0123456789abcdef (HTTP 403 at 2026-09-24T11:59:00Z)",
    homeDir: "/Users/alice",
    now: new Date("2026-09-24T12:00:00Z"),
    ...overrides,
  };
}

describe("the diagnostics bundle", () => {
  it("contains no fixture token and no home-directory path", () => {
    const text = buildDiagnostics(input());
    expect(text).not.toContain(FIXTURE_TOKEN);
    expect(text).not.toContain(FIXTURE_JWT);
    expect(text).not.toContain("alice");
    expect(text).toContain("~/.cadre/logs/daemon.log");
  });

  it("names the versions, commits, platform, relay host, path and request id", () => {
    const text = buildDiagnostics(input());
    expect(text).toContain("app: 0.2.0");
    expect(text).toContain("app build: abc1234 (2026-09-24T10:00:00Z)");
    expect(text).toContain("engine: cadred 0.2.0 (protocol 0.1.0)");
    expect(text).toContain("engine build: def5678");
    expect(text).toContain("platform: MacIntel");
    expect(text).toContain("relay: relay.example.com\n");
    expect(text).toContain("transport: p2p");
    expect(text).toContain("data path: TURN");
    // A 32-hex id, which the long-run redaction would mask anywhere else, survives here.
    expect(text).toContain("last server request id: 0123456789abcdef0123456789abcdef (HTTP 403");
  });

  it("keeps ids a report needs: a session UUID survives redaction", () => {
    expect(buildDiagnostics(input())).toContain(SESSION_ID);
  });

  it("says what it could not include instead of leaving it out", () => {
    const text = buildDiagnostics(input({
      engine: null, engineNote: "not running", daemonLog: null, daemonLogNote: "run cadre daemon logs",
      lastServerRequestId: undefined, relayUrls: [], transportMode: undefined, transportLog: [],
    }));
    expect(text).toContain("engine: not running");
    expect(text).toContain("run cadre daemon logs");
    expect(text).toContain("last server request id: none recorded");
    expect(text).toContain("relay: none");
  });

  it("redacts an error's message and stack too", () => {
    const text = buildDiagnostics(input({
      error: { label: "the app", message: `TypeError: x\n    at /Users/alice/app/index.js:1 token=${FIXTURE_TOKEN}` },
    }));
    expect(text).toContain("error in the app:");
    expect(text).not.toContain(FIXTURE_TOKEN);
    expect(text).not.toContain("alice");
  });
});

describe("the pieces", () => {
  it("names the last failed relay request first, then the latest when it differs", async () => {
    const { describeServerRequests } = await import("./bundle.js");
    const failed = { id: "req_bad", status: 403, at: "2026-09-24T11:00:00Z" };
    const latest = { id: "req_ok", status: 200, at: "2026-09-24T11:05:00Z" };
    expect(describeServerRequests(failed, latest)).toBe(
      "req_bad (HTTP 403 at 2026-09-24T11:00:00Z); latest req_ok (HTTP 200 at 2026-09-24T11:05:00Z)",
    );
    expect(describeServerRequests(null, latest)).toBe("req_ok (HTTP 200 at 2026-09-24T11:05:00Z)");
    expect(describeServerRequests(null, null)).toBeUndefined();
  });

  it("reads what relay/request-id.ts recorded", async () => {
    const { noteServerResponse, resetServerRequestsForTest } = await import("../relay/request-id.js");
    const { describeServerRequests } = await import("./bundle.js");
    resetServerRequestsForTest();
    noteServerResponse({ status: 502 }, "0123456789abcdef0123456789abcdef");
    expect(describeServerRequests()).toContain("0123456789abcdef0123456789abcdef (HTTP 502");
    resetServerRequestsForTest();
  });

  it("reduces a relay URL to its host", () => {
    expect(relayHost(`https://relay.example.com:8443/x?token=${FIXTURE_TOKEN}`)).toBe("relay.example.com:8443");
    expect(relayHost("not a url")).toBe("unparseable relay URL");
  });

  it("reads the newest data path", () => {
    expect(activeDataPath(["[cadre:webrtc] data path open path=direct"])).toContain("direct");
    expect(activeDataPath([
      "[cadre:webrtc] data path open path=direct",
      "[cadre:webrtc] data path closed, on relay-socket floor (retry in 1000ms)",
    ])).toContain("relay floor");
    expect(activeDataPath([])).toBeUndefined();
  });

  it("finds home from the default state directory only", () => {
    expect(homeFromStateDir("/Users/alice/.cadre")).toBe("/Users/alice");
    expect(homeFromStateDir("C:\\Users\\alice\\.cadre")).toBe("C:\\Users\\alice");
    expect(homeFromStateDir("/srv/cadre-state")).toBeUndefined();
  });

  it("masks a home directory the generic patterns would not catch", () => {
    expect(redactDiagnostics("/srv/people/alice/project", "/srv/people/alice")).toBe("~/project");
  });
});

/**
 * Every shape an independent review found leaking from the first version, one row each. A row that
 * fails names the rule that is missing; the fixture secret is always "S3cr3t…" so it is findable.
 */
describe("redaction, shape by shape", () => {
  const cases: Array<[string, string, string | undefined, string[]]> = [
    ["a base64url token with hyphens", "refresh ok: Ab3d-Ef9h_Ij2k-Lm4n_Op6q-Rs8t_Uv0w-Xy1zAb3d-Ef9", undefined, ["Ab3d", "Xy1z"]],
    ["a JSON-escaped Windows home path", '{"path":"C:\\\\Users\\\\alice\\\\proj"}', "C:\\Users\\alice", ["alice"]],
    ["the same, with no known home", '{"path":"C:\\\\Users\\\\alice\\\\proj"}', undefined, ["alice"]],
    ["a home directory with a space", "opened /Users/Alice Smith/project/x.ts", undefined, ["Alice", "Smith"]],
    ["a Windows home with a space", "opened C:\\Users\\Alice Smith\\x.ts", undefined, ["Alice", "Smith"]],
    ["a recovery code", "recovery flow threw for ABCD-EFGH-JK23-4567", undefined, ["ABCD-EFGH"]],
    ["an invite link's code", "opened cadre://join?code=ABCDEFGHJK&relay=x", undefined, ["ABCDEFGHJK"]],
    ["a short query token", "GET /verify?t=abc123 failed", undefined, ["abc123"]],
    ["a CLI key flag", "ran cadre login https://r --key ck_live_S3cr3tKeyValue", undefined, ["S3cr3tKeyValue"]],
    ["a URL-encoded pair", "redirect with password%3Dhunter2S3cr3t", undefined, ["hunter2"]],
    ["a secret name ending in a digit", "token2=S3cr3tShortValue", undefined, ["S3cr3tShortValue"]],
    ["a quoted value with spaces", 'secret: "two S3cr3t words"', undefined, ["two", "words"]],
    ["a quoted value with a comma", '{"token":"a,S3cr3t"}', undefined, ["S3cr3t"]],
    ["a UNC path", "read \\\\fileserver\\share\\alice\\notes.txt", undefined, ["alice"]],
    ["lower-case /users", "at /users/alice/app.js", undefined, ["alice"]],
    ["/root", "config at /root/.cadre/config.json", undefined, ["/root"]],
  ];
  for (const [name, line, home, forbidden] of cases) {
    it(`masks ${name}`, () => {
      const out = redactDiagnostics(line, home);
      for (const word of forbidden) expect(out, `${name}: ${out}`).not.toContain(word);
    });
  }

  it("masks thousands of random base64url tokens, hyphens and all", () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // mulberry32: deterministic, and exact in 32-bit integer arithmetic (a float LCG is not).
    let seed = 7;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    };
    for (let n = 0; n < 5000; n += 1) {
      let token = "";
      for (let i = 0; i < 43; i += 1) token += alphabet[next() % 64];
      const out = redactDiagnostics(`refresh=${token} and bare ${token}`);
      expect(out, token).not.toContain(token.slice(8, 24));
    }
  });

  it("keeps what a report needs", () => {
    const line =
      "2026-09-25T04:00:00Z WARN crates/cadred/src/gear_zero_sync/project.rs:341 "
      + "GET /api/v1/workspaces/abcdefgh/machines/ijklmnop 404 keyboard=us author=bob keyId=k-1 "
      + "exitCode=2 Basic setup done session 3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b";
    const out = redactDiagnostics(line);
    expect(out).toContain("crates/cadred/src/gear_zero_sync/project.rs:341");
    expect(out).toContain("/api/v1/workspaces/abcdefgh/machines/ijklmnop 404");
    expect(out).toContain("keyboard=us");
    expect(out).toContain("author=bob");
    expect(out).toContain("keyId=k-1");
    expect(out).toContain("exitCode=2");
    expect(out).toContain("Basic setup done");
    expect(out).toContain("3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b");
  });

  it("does not let a short known home eat a longer name", () => {
    expect(redactDiagnostics("/srv/al/x and /srv/alice/y", "/srv/al")).toBe("~/x and /srv/alice/y");
  });
});
