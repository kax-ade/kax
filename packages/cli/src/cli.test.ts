import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { parseCliArgs, main, USAGE, type CliIo } from "./cli.js";
import { CADRE_VERSION } from "./version.js";
import { AsyncEventQueue } from "@cadre/adapter";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import { appendBinding, bindingIdFor, readBindings } from "./pair.js";

const prevConfigDir = process.env.CADRE_CONFIG_DIR;

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.CADRE_CONFIG_DIR;
  else process.env.CADRE_CONFIG_DIR = prevConfigDir;
});

function testIo(stdout: string[] = [], stderr: string[] = []): CliIo {
  return {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    input: new AsyncEventQueue<string>(),
    userId: "u",
    name: "cli",
    waitForShutdown: () => Promise.resolve(),
  };
}

describe("parseCliArgs", () => {
  it("parses up with default and explicit port", () => {
    expect(parseCliArgs(["up"])).toEqual({ cmd: "up", port: 7878, mirror: true });
    expect(parseCliArgs(["up", "--port", "9000"])).toEqual({ cmd: "up", port: 9000, mirror: true });
  });

  it("parses --no-mirror as the mirroring opt-out", () => {
    expect(parseCliArgs(["up", "--no-mirror"])).toEqual({ cmd: "up", port: 7878, mirror: false });
    expect(parseCliArgs(["up", "--port", "9000", "--no-mirror"])).toMatchObject({ port: 9000, mirror: false });
  });

  it("parses spawn with defaults and flags", () => {
    const parsed = parseCliArgs(["spawn", "--vendor", "codex", "--adapter", "codex-sdk", "--permissions", "allow", "--url", "ws://h:1"]);
    expect(parsed).toEqual({ cmd: "spawn", vendor: "codex", cwd: process.cwd(), adapterId: "codex-sdk", url: "ws://h:1", permissions: "allow", lock: false, relayOnly: false });
  });

  it("parses the binding's model and endpoint, and omits them when unset", () => {
    // CLI-first (§1.1): a per-conversation model the chat UI can set and the CLI cannot would break
    // parity on the very increment that introduces the capability.
    expect(parseCliArgs(["spawn", "--vendor", "claude", "--model", "opus", "--endpoint", "https://p.test"]))
      .toMatchObject({ cmd: "spawn", model: "opus", endpoint: "https://p.test" });
    expect(parseCliArgs(["spawn", "--vendor", "claude"])).not.toHaveProperty("model");
  });

  it("parses run, keeping the wrapped CLI's own flags out of its own parse", () => {
    expect(parseCliArgs(["run", "claude"])).toEqual({
      cmd: "run", vendor: "claude", cwd: process.cwd(), url: "ws://127.0.0.1:7878", cliArgs: [],
    });
    // `--model` before `--` is the *binding's* (recorded, §2); after it, passthrough. Folding both
    // into one parse would make the same spelling mean two different things.
    const parsed = parseCliArgs([
      "run", "claude", "--cwd", "/w", "--model", "opus", "--url", "ws://h:1",
      "--", "--model", "sonnet", "--dangerously-skip-permissions",
    ]);
    expect(parsed).toEqual({
      cmd: "run", vendor: "claude", cwd: "/w", url: "ws://h:1", model: "opus",
      cliArgs: ["--model", "sonnet", "--dangerously-skip-permissions"],
    });
  });

  it("refuses passthrough flags that would decouple the CLI from the session CADRE is tracking", () => {
    // `cliArgs` is appended *after* the `--session-id <uuid>` the daemon minted, so these would win
    // at the CLI: the transcript tail would watch a file nobody writes, and the guard that refuses a
    // second CLI on one transcript reads the structured args, not this array.
    //
    // The list is no longer written here — it is `RESERVED_CLI_FLAGS` in `@cadre/protocol`, which the
    // daemon enforces for every caller. This check survives as the early, local half: a refusal
    // before the socket is dialled. `--from-pr` is in the shared table and was never in the copy
    // this file used to own, which is the drift a second list guarantees.
    for (const flag of ["--session-id", "--resume", "-r", "--continue", "-c", "--fork-session", "--from-pr"]) {
      const parsed = parseCliArgs(["run", "claude", "--", flag, "x"]);
      expect(parsed.cmd, flag).toBe("error");
      expect(parsed, flag).toMatchObject({ message: expect.stringContaining(flag) });
    }
    // `--flag=value` is the same flag.
    expect(parseCliArgs(["run", "claude", "--", "--resume=abc"]).cmd).toBe("error");
    // Anything else passes through untouched.
    expect(parseCliArgs(["run", "claude", "--", "--verbose", "--add-dir", "/x"])).toMatchObject({
      cmd: "run", cliArgs: ["--verbose", "--add-dir", "/x"],
    });
  });

  it("refuses run for codex, naming why rather than failing later", () => {
    // codex-cli 0.147.0 cannot pin a session id for an interactive session (design §5.3), so a
    // wrapper would have to guess which rollout is ours — the race §3.1 exists to remove.
    const parsed = parseCliArgs(["run", "codex"]);
    expect(parsed.cmd).toBe("error");
    expect(parsed).toMatchObject({ message: expect.stringContaining("cannot pin a session id") });
    expect(parseCliArgs(["run"]).cmd).toBe("error");
    expect(parseCliArgs(["run", "claude", "extra"])).toMatchObject({
      cmd: "error", message: expect.stringContaining("go after `--`"),
    });
  });

  it("parses --relay-only for relay-mode spawns", () => {
    const parsed = parseCliArgs(["spawn", "--vendor", "claude", "--machine", "m-1", "--relay-only"]);
    expect(parsed).toMatchObject({ cmd: "spawn", machine: "m-1", relayOnly: true });
    expect(parseCliArgs(["spawn", "--vendor", "claude"])).toMatchObject({ cmd: "spawn", relayOnly: false });
  });

  it("errors on missing/invalid vendor and unknown command", () => {
    expect(parseCliArgs(["spawn"]).cmd).toBe("error");
    expect(parseCliArgs(["spawn", "--vendor", "gemini"]).cmd).toBe("error");
    expect(parseCliArgs(["spawn", "--vendor", "claude", "--permissions", "maybe"]).cmd).toBe("error");
    expect(parseCliArgs(["frobnicate"]).cmd).toBe("error");
  });

  it("parses users", () => {
    expect(parseCliArgs(["users"])).toEqual({ cmd: "users" });
  });

  it("parses bindings and logout", () => {
    expect(parseCliArgs(["bindings"])).toEqual({ cmd: "bindings" });
    expect(parseCliArgs(["logout", "--relay", "http://relay.test"])).toEqual({ cmd: "logout", relayUrl: "http://relay.test" });
    expect(parseCliArgs(["logout", "--relay", "http://relay.test", "--workspace", "w-1"])).toEqual({
      cmd: "logout",
      relayUrl: "http://relay.test",
      workspaceId: "w-1",
    });
    expect(parseCliArgs(["logout"])).toMatchObject({ cmd: "error" });
  });

  it("parses share with default and explicit role", () => {
    expect(parseCliArgs(["share", "m-1", "u-2"])).toEqual({ cmd: "share", machineId: "m-1", userId: "u-2", role: "collaborator" });
    expect(parseCliArgs(["share", "m-1", "u-2", "--role", "observer"])).toEqual({ cmd: "share", machineId: "m-1", userId: "u-2", role: "observer" });
    expect(parseCliArgs(["share", "m-1"])).toMatchObject({ cmd: "error" });
    expect(parseCliArgs(["share", "m-1", "u-2", "--role", "owner"])).toMatchObject({ cmd: "error" });
  });

  it("parses ps with optional relay url", () => {
    expect(parseCliArgs(["ps"])).toEqual({ cmd: "ps" });
    expect(parseCliArgs(["ps", "--url", "http://relay.test"])).toEqual({ cmd: "ps", url: "http://relay.test" });
  });

  it("parses attach with options and errors without a session id", () => {
    expect(parseCliArgs([
      "attach", "s-1",
      "--url", "http://relay.test",
      "--permissions", "deny",
      "--relay-only",
      "--name", "Alice",
    ])).toEqual({
      cmd: "attach",
      sessionId: "s-1",
      url: "http://relay.test",
      permissions: "deny",
      relayOnly: true,
      name: "Alice",
    });
    expect(parseCliArgs(["attach", "s-1"])).toEqual({ cmd: "attach", sessionId: "s-1", permissions: "prompt", relayOnly: false });
    expect(parseCliArgs(["attach"])).toMatchObject({ cmd: "error" });
    expect(parseCliArgs(["attach", "s-1", "--permissions", "maybe"])).toMatchObject({ cmd: "error" });
  });

  it("parses login with an auth key", () => {
    expect(parseCliArgs(["login", "http://relay.test", "--key", "K1"])).toEqual({
      cmd: "login-key",
      url: "http://relay.test",
      authKey: "K1",
      name: hostname(),
      machineOnly: false,
    });
    expect(parseCliArgs(["login", "http://relay.test", "--key", "K1", "--machine-only"])).toMatchObject({
      cmd: "login-key",
      machineOnly: true,
    });
    // --machine-only names the half of `--key` it skips, so on a device login it is a typo for
    // something, and guessing which is worse than saying so.
    expect(parseCliArgs(["login", "http://relay.test", "--machine-only"])).toMatchObject({ cmd: "error" });
  });

  it("parses login without a code as browser device login", () => {
    expect(parseCliArgs(["login", "http://x"])).toEqual({
      cmd: "login-device",
      url: "http://x",
      name: hostname(),
    });
  });

  it("parses every spelling of the version request in the subcommand slot", () => {
    expect(parseCliArgs(["--version"])).toEqual({ cmd: "version" });
    expect(parseCliArgs(["-v"])).toEqual({ cmd: "version" });
    expect(parseCliArgs(["version"])).toEqual({ cmd: "version" });
  });

  it("leaves a wrapped CLI's own --version alone", () => {
    // `cadre run claude -- --version` asks *claude* for its version. Matching the flag anywhere in
    // argv instead of in the subcommand slot would answer for CADRE and never launch anything.
    expect(parseCliArgs(["run", "claude", "--", "--version"])).toMatchObject({
      cmd: "run", vendor: "claude", cliArgs: ["--version"],
    });
  });

  it("parses `cadre invite` with the safe defaults it is meant to have", () => {
    // Defaults are the security posture: one use, one hour. The four-curl block this replaces
    // documented `maxUses: 0` with a 30-day life, which is exactly the standing secret issue #16
    // exists to stop handing out.
    expect(parseCliArgs(["invite"])).toEqual({
      cmd: "invite", verb: "create", role: "member", uses: 1, ttlSeconds: 3600, name: "invite",
    });
    expect(parseCliArgs(["invite", "--workspace", "Dev", "--role", "admin", "--uses", "3", "--ttl", "2h", "--name", "bob-laptop", "--url", "http://relay.test", "--json"]))
      .toEqual({
        cmd: "invite", verb: "create", workspace: "Dev", role: "admin", uses: 3, ttlSeconds: 7200,
        name: "bob-laptop", url: "http://relay.test", json: true,
      });
  });

  it("refuses an unlimited-use enrollment key from the CLI", () => {
    // `maxUses: 0` is the relay's spelling of "unlimited". The route still accepts it for a fleet
    // key, but the ergonomic path must not be the one that mints a secret with no use bound.
    const parsed = parseCliArgs(["invite", "--uses", "0"]);
    expect(parsed.cmd).toBe("error");
    expect((parsed as { message: string }).message).toMatch(/--uses must be at least 1/);
    expect(parseCliArgs(["invite", "--uses", "many"]).cmd).toBe("error");
  });

  it("refuses an enrollment key that would outlive the relay's cap", () => {
    const parsed = parseCliArgs(["invite", "--ttl", "90d"]);
    expect(parsed.cmd).toBe("error");
    expect((parsed as { message: string }).message).toMatch(/2592000s \(30d\)/);
  });

  it("parses the invite verbs that answer a leak", () => {
    // A credential that cannot be listed or revoked without curl has no leak response, which is
    // half of what makes it safe to paste into a chat window.
    expect(parseCliArgs(["invite", "list"])).toEqual({ cmd: "invite", verb: "list" });
    expect(parseCliArgs(["invite", "list", "--workspace", "w-1"])).toEqual({ cmd: "invite", verb: "list", workspace: "w-1" });
    expect(parseCliArgs(["invite", "revoke", "k-1"])).toEqual({ cmd: "invite", verb: "revoke", keyId: "k-1" });
    expect(parseCliArgs(["invite", "revoke"]).cmd).toBe("error");
    // A minting flag on a verb that cannot honour it is refused rather than dropped: silently
    // ignoring `--ttl` on a revoke would teach a caller that revocation has a lifetime.
    expect((parseCliArgs(["invite", "revoke", "k-1", "--ttl", "5m"]) as { message: string }).message)
      .toMatch(/--ttl only applies to minting/);
    expect((parseCliArgs(["invite", "list", "--uses", "3"]) as { message: string }).message)
      .toMatch(/--uses only applies to minting/);
    expect((parseCliArgs(["invite", "revoke", "k-1", "--json"]) as { message: string }).message)
      .toMatch(/no --json output/);
    expect((parseCliArgs(["workspaces", "create", "Dev", "--json"]) as { message: string }).message)
      .toMatch(/no --json output/);
  });

  it("refuses a repeated flag instead of taking the last one", () => {
    // `parseArgs`' last-one-wins is fine for `--cwd`. It is not fine for the flags that decide a
    // credential's scope, role and lifetime: `--role member --role admin` would mint an admin key
    // off a command line that says both words, and the transcript would not show which won.
    for (const argv of [
      ["invite", "--role", "member", "--role", "admin"],
      ["invite", "--workspace", "Prod", "--workspace", "Dev"],
      ["invite", "--ttl", "5m", "--ttl", "30d"],
      ["invite", "--uses", "1", "--uses", "50"],
      ["workspaces", "--url", "http://a.test", "--url", "http://b.test"],
    ]) {
      const parsed = parseCliArgs(argv);
      expect(parsed.cmd, argv.join(" ")).toBe("error");
      expect((parsed as { message: string }).message).toMatch(/was given 2 times/);
    }
  });

  it("refuses a --uses that is a number but not the one that was typed", () => {
    // `Number("0x10")` is 16 and `Number("1e21")` is an integer large enough to overflow the
    // relay's `Int` column, so neither mints what the caller wrote.
    for (const uses of ["0x10", "1e3", "1.5", " 4", "4 ", "+4"]) {
      expect(parseCliArgs(["invite", "--uses", uses]).cmd, uses).toBe("error");
    }
    expect((parseCliArgs(["invite", "--uses", "1e21"]) as { message: string }).message).toMatch(/whole number/);
    expect(parseCliArgs(["invite", "--uses", "2147483648"]).cmd).toBe("error");
    expect(parseCliArgs(["invite", "--uses", "4"])).toMatchObject({ uses: 4 });
  });

  it("refuses --role owner, which is the relay's rule too", () => {
    const parsed = parseCliArgs(["invite", "--role", "owner"]);
    expect(parsed.cmd).toBe("error");
    expect((parsed as { message: string }).message).toMatch(/one owner/);
  });

  it("parses the workspace verbs the curl block used to cover", () => {
    expect(parseCliArgs(["workspaces"])).toEqual({ cmd: "workspaces", verb: "list" });
    expect(parseCliArgs(["workspaces", "create", "Dev"])).toEqual({ cmd: "workspaces", verb: "create", name: "Dev" });
    expect(parseCliArgs(["workspaces", "create"]).cmd).toBe("error");
  });

  it("puts the enrollment commands in the usage block, with their defaults", () => {
    // The usage block is the only help screen there is, and an admin onboarding a teammate reads it
    // looking for the verb that replaces the curls.
    expect(USAGE).toMatch(/cadre invite \[--workspace/);
    expect(USAGE).toMatch(/cadre invite list/);
    expect(USAGE).toMatch(/cadre invite revoke <keyId>/);
    expect(USAGE).toMatch(/cadre workspaces/);
    expect(USAGE).toMatch(/single-use/);
  });

  it("keeps the retired `pair` verb out of the usage block", () => {
    // The help text is read top to bottom by people enrolling their first machine; a dead command
    // in it costs them a failed relay call before they reach the one that works.
    expect(USAGE).not.toMatch(/cadre pair/);
    expect(USAGE).toMatch(/cadre login <relay-url> --key <auth-key>/);
  });

  it("lists only the two enrollment forms the relay still answers", () => {
    // `cadre login <relay-url> <code>` POSTed to /enroll/user, a route the relay no longer has, so
    // every invocation 404s. Both surviving forms have to stay named: the device flow is the one a
    // human wants, and `--key` the one a machine wants, and the usage block is where both are found.
    expect(USAGE).not.toMatch(/cadre login <relay-url> <code>/);
    expect(USAGE).toMatch(/cadre login <relay-url> \[--name <display-name>\]/);
    expect(USAGE).toMatch(/cadre login <relay-url> --key <auth-key>/);
  });

  it("answers the retired login code form with the two that work", () => {
    const parsed = parseCliArgs(["login", "http://relay.test", "AB12CD34EF"]);
    expect(parsed.cmd).toBe("error");
    const { message } = parsed as { message: string };
    expect(message).toMatch(/login code|invite code/i);
    expect(message).toMatch(/cadre login <relay-url> --key <auth-key>/);
    expect(message).toMatch(/cadre login <relay-url>\n|cadre login <relay-url>$/m);
    // A trailing --name used to be legal on the code form, so the same pointer has to answer it
    // rather than a bare usage line about argument counts.
    expect(parseCliArgs(["login", "http://relay.test", "AB12CD34EF", "--name", "Bob"])).toEqual(parsed);
  });

  it("answers the retired `pair` verb with the enrollment command that works", () => {
    const parsed = parseCliArgs(["pair", "http://relay.test", "AB12CD34EF"]);
    expect(parsed.cmd).toBe("error");
    const { message } = parsed as { message: string };
    expect(message).toMatch(/cadre pair is retired/);
    expect(message).toMatch(/cadre login <relay-url> --key <auth-key>/);
    // Bare `cadre pair` has to land on the same pointer: someone recalling the verb but not its
    // arguments is exactly the reader this message exists for.
    expect(parseCliArgs(["pair"])).toEqual(parsed);
  });
});

describe("main", () => {
  it("returns exit code 2 and prints usage on a parse error", async () => {
    const errs: string[] = [];
    const io: CliIo = {
      stdout: () => {}, stderr: (l) => errs.push(l), input: new AsyncEventQueue<string>(),
      userId: "u", name: "cli", waitForShutdown: () => Promise.resolve(),
    };
    const code = await main(["nope"], io);
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/usage/i);
  });

  it("prints one quotable version line without a relay or a state dir", async () => {
    // A version command that needs a config directory or a daemon is useless on exactly the install
    // whose version someone is being asked to report, so the absence of both is the assertion: the
    // state dir is pointed at a path that does not exist and must still not exist afterwards.
    const stateDir = join(tmpdir(), `cadre-version-${Math.random().toString(36).slice(2)}`);
    process.env.CADRE_CONFIG_DIR = stateDir;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const outs: string[] = [];
    try {
      const code = await main(["--version"], testIo(outs));
      expect(code).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(existsSync(stateDir)).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
    expect(outs).toHaveLength(1);
    expect(outs[0]).toBe(`cadre ${CADRE_VERSION} (protocol ${PROTOCOL_VERSION}, node ${process.version})`);
    // The number itself, not just the shape: a placeholder that reached a release is the bug.
    expect(outs[0]).not.toMatch(/cadre 0\.0\.0/);
  });

  it("refuses arguments it cannot mean anything by", async () => {
    // `cadre --version --json` is a request for something that does not exist. Ignoring the extra
    // and printing anyway would teach the caller a flag that silently does nothing.
    const errs: string[] = [];
    const code = await main(["--version", "--json"], testIo([], errs));
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/usage/i);
  });

  it("prints the pair deprecation without dialling the relay", async () => {
    // The point of the message is to replace a round trip that can only come back 400, so the
    // absence of the request is half the fix and worth fencing rather than assuming.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const errs: string[] = [];
    try {
      const code = await main(["pair", "http://relay.test", "AB12CD34EF"], testIo([], errs));
      expect(code).toBe(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
    const printed = errs.join("\n");
    expect(printed).toMatch(/cadre pair is retired/);
    expect(printed).toMatch(/cadre login <relay-url> --key <auth-key>/);
  });

  it("prints the login-code deprecation without dialling the relay", async () => {
    // The old form's only effect was a 404 from /enroll/user; the pointer replaces the round trip,
    // so the absence of the request is half the fix.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const errs: string[] = [];
    try {
      const code = await main(["login", "http://relay.test", "AB12CD34EF"], testIo([], errs));
      expect(code).toBe(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
    const printed = errs.join("\n");
    expect(printed).toMatch(/cadre login <relay-url> --key <auth-key>/);
    // The usage block goes out with every parse error, so retiring the form in the parser and
    // leaving it in the help text would still put it in front of this reader. Usage entries are the
    // two-space-indented lines, which is what this excludes wherever in the output they appear —
    // the retirement message names the form too, and has to be allowed to.
    expect(printed).not.toMatch(/^ {2}cadre login <relay-url> <code>/m);
  });

  it("points a not-logged-in caller at the device flow, not the dead code form", async () => {
    // This is the commonest failure on a fresh install, and it named the one enrollment command
    // that cannot succeed — sending the reader straight into a 404 from the error that was
    // supposed to rescue them.
    process.env.CADRE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cadre-nologin-"));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      // Every command that reads user.json, including the `--machine` spawn, whose check lives in
      // its own branch further down `main` and would otherwise be free to keep the old hint.
      const argvs = [["ps"], ["attach", "s1"], ["users"], ["share", "m1", "u1"], ["spawn", "--vendor", "claude", "--machine", "m1"],
        // Minting an enrollment credential is an authenticated act, so it fails the same way.
        ["invite"], ["invite", "list"], ["invite", "revoke", "k-1"], ["workspaces"], ["workspaces", "create", "Dev"]];
      for (const argv of argvs) {
        const errs: string[] = [];
        expect(await main(argv, testIo([], errs))).toBe(1);
        const printed = errs.join("\n");
        expect(printed).toMatch(/not logged in/);
        expect(printed).toMatch(/cadre login <relay-url>` first/);
        expect(printed).not.toMatch(/<code>/);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses `cadre login --key` when no human is signed in here, rather than spending the key", async () => {
    // #51: the relay grants workspace membership to whoever *redeems* the key. Redeeming it before
    // signing in enrols the machine and nobody else, and the key is single-use by default, so the
    // teammate's `cadre ps` is empty with no second attempt. Refusing leaves the key live.
    process.env.CADRE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cadre-enroll-nologin-"));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const errs: string[] = [];
      expect(await main(["login", "http://relay.test", "--key", "K1"], testIo([], errs))).toBe(1);
      const printed = errs.join("\n");
      expect(printed).toMatch(/no human is signed in on this machine/);
      expect(printed).toMatch(/cadre login http:\/\/relay\.test/);
      expect(printed).toMatch(/--machine-only/);
      // The refusal has to happen before the request, or it has not saved the key from anything.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses `cadre login --key` when signed in to a different relay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-enroll-otherrelay-"));
    process.env.CADRE_CONFIG_DIR = dir;
    const keys = generateSigningKeyPair();
    writeFileSync(join(dir, "user.json"), JSON.stringify({
      relayUrl: "http://other.test", userId: "u-1", displayName: "Bob",
      publicKey: keys.publicKey, secretKey: keys.secretKey,
    }));

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const errs: string[] = [];
      expect(await main(["login", "http://relay.test", "--key", "K1"], testIo([], errs))).toBe(1);
      expect(errs.join("\n")).toMatch(/signed in to http:\/\/other\.test, not to http:\/\/relay\.test/);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("redeems the key with the signed-in identity, so the enrolling human joins the workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-enroll-"));
    process.env.CADRE_CONFIG_DIR = dir;
    const keys = generateSigningKeyPair();
    writeFileSync(join(dir, "user.json"), JSON.stringify({
      // A trailing slash on one side and not the other is the same relay, and must not read as
      // "signed in somewhere else".
      relayUrl: "http://relay.test/", userId: "u-bob", displayName: "Bob",
      publicKey: keys.publicKey, secretKey: keys.secretKey,
    }));

    let enrollAuth: string | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
      const path = String(url).replace("http://relay.test", "");
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body } as unknown as Response);
      if (path === "/auth/challenge") return json({ challengeId: "c-1", nonce: Buffer.alloc(32).toString("base64") });
      if (path === "/auth/verify") return json({ token: "bob-token" });
      if (path === "/enroll/machine") {
        enrollAuth = (init?.headers as Record<string, string> | undefined)?.authorization;
        return json({ machineId: "m-1", workspaceId: "w-1", role: "member", ownerUserId: "u-bob", membership: { userId: "u-bob", role: "member" } });
      }
      throw new Error(`unexpected request ${path}`);
    }) as unknown as typeof fetch);

    const out: string[] = [];
    try {
      expect(await main(["login", "http://relay.test", "--key", "K1", "--name", "bob-laptop"], testIo(out))).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }

    // The bearer token is the whole fix: without it the relay has no idea who redeemed the key.
    expect(enrollAuth).toBe("Bearer bob-token");
    const printed = out.join("\n");
    expect(printed).toMatch(/member of workspace w-1 as member/);
    expect(printed).toMatch(/cadre ps/);
  });

  it("enrols anonymously under --machine-only and says no human joined", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-enroll-headless-"));
    process.env.CADRE_CONFIG_DIR = dir;

    let enrollAuth: string | undefined;
    let sawAuthRequest = false;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
      const path = String(url).replace("http://relay.test", "");
      if (path !== "/enroll/machine") sawAuthRequest = true;
      enrollAuth = (init?.headers as Record<string, string> | undefined)?.authorization;
      return { ok: true, status: 200, json: async () => ({ machineId: "m-1", workspaceId: "w-1", role: "member", membership: null }) } as unknown as Response;
    }) as unknown as typeof fetch);

    const out: string[] = [];
    try {
      expect(await main(["login", "http://relay.test", "--key", "K1", "--machine-only"], testIo(out))).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }

    expect(sawAuthRequest).toBe(false);
    expect(enrollAuth).toBeUndefined();
    expect(out.join("\n")).toMatch(/you did not/);
  });

  it("mints an enrollment key in one command and prints the line the teammate runs", async () => {
    // The whole point of issue #16: what used to be register -> login -> create workspace -> mint,
    // four `curl`s with `jq` between them, is one command against the identity `cadre login`
    // already wrote.
    const dir = mkdtempSync(join(tmpdir(), "cadre-invite-"));
    process.env.CADRE_CONFIG_DIR = dir;
    const keys = generateSigningKeyPair();
    writeFileSync(join(dir, "user.json"), JSON.stringify({
      relayUrl: "http://relay.test", userId: "u-1", displayName: "Admin",
      publicKey: keys.publicKey, secretKey: keys.secretKey,
    }));

    const posted: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
      const path = String(url).replace("http://relay.test", "");
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body } as unknown as Response);
      if (path === "/auth/challenge") return json({ challengeId: "c-1", nonce: Buffer.alloc(32).toString("base64") });
      if (path === "/auth/verify") return json({ token: "admin-token", principal: { kind: "user", id: "u-1" } });
      if (path === "/workspaces") return json([{ workspaceId: "w-1", name: "Dev", role: "owner", createdAt: new Date(0).toISOString() }]);
      if (path === "/workspaces/w-1/auth-keys") {
        posted.push(JSON.parse(String(init?.body)));
        return json({
          authKey: "SECRET-ENROLLMENT-KEY",
          info: {
            id: "k-1", workspaceId: "w-1", role: "member", name: "invite", maxUses: 1, uses: 0,
            createdByUserId: "u-1", expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            revokedAt: null, createdAt: new Date().toISOString(),
          },
        });
      }
      throw new Error(`unexpected request ${path}`);
    }) as unknown as typeof fetch);

    const out: string[] = [];
    try {
      expect(await main(["invite"], testIo(out))).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }

    expect(posted).toEqual([{ name: "invite", role: "member", maxUses: 1, ttlSeconds: 3600 }]);
    const printed = out.join("\n");
    // The command the teammate runs, ready to paste - not a bare token they have to assemble.
    expect(printed).toMatch(/cadre login http:\/\/relay\.test --key SECRET-ENROLLMENT-KEY/);
    // ...preceded by the sign-in that has to happen first, because redeeming the key is what makes
    // the teammate a workspace member (#51) and there is only one redemption.
    expect(printed).toMatch(/cadre login http:\/\/relay\.test\n/);
    expect(printed).toMatch(/single use/);
    expect(printed).toMatch(/cadre invite revoke k-1/);
    // And what revoking does *not* undo, because a reader who over-trusts it will treat a redeemed
    // leak as handled when the machine is still in the workspace.
    expect(printed).toMatch(/already enrolled with it stays enrolled/);
  });

  it("refuses `cadre run` where there is no terminal, rather than attaching one it cannot drive", async () => {
    const errs: string[] = [];
    const io: CliIo = {
      stdout: () => {}, stderr: (l) => errs.push(l), input: new AsyncEventQueue<string>(),
      userId: "u", name: "cli", waitForShutdown: () => Promise.resolve(),
      // The shape `bin.ts` produces on a pipe: no size to create the binding at, no raw mode.
      terminal: () => undefined,
    };
    const code = await main(["run", "claude"], io);
    expect(code).toBe(1);
    expect(errs.join("\n")).toMatch(/interactive terminal/);
    // And the same when the host supplies no terminal factory at all.
    const { terminal: _dropped, ...noTerminal } = io;
    expect(await main(["run", "claude"], noTerminal)).toBe(1);
  });

  it("prints configured bindings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-cli-bindings-"));
    process.env.CADRE_CONFIG_DIR = dir;
    const b1 = {
      bindingId: bindingIdFor("http://relay-b.test", "m-b"),
      relayUrl: "http://relay-b.test",
      machineId: "m-b",
      publicKey: "pk-b",
      secretKey: "sk-b",
      workspaceId: "w-b",
    };
    const b2 = {
      bindingId: bindingIdFor("http://relay-a.test", "m-a"),
      relayUrl: "http://relay-a.test",
      machineId: "m-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      workspaceId: "w-a",
    };
    appendBinding(dir, b1);
    appendBinding(dir, b2);
    const out: string[] = [];

    const code = await main(["bindings"], testIo(out));

    expect(code).toBe(0);
    expect(out).toEqual(readBindings(dir).map((b) => `${b.bindingId}  ${b.relayUrl}  ${b.workspaceId}  ${b.machineId}`));
  });

  it("logout removes bindings for the requested relay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-cli-logout-"));
    process.env.CADRE_CONFIG_DIR = dir;
    const b1 = {
      bindingId: bindingIdFor("http://relay-a.test", "m-a"),
      relayUrl: "http://relay-a.test",
      machineId: "m-a",
      publicKey: "pk-a",
      secretKey: "sk-a",
      workspaceId: "w-a",
    };
    const b2 = {
      bindingId: bindingIdFor("http://relay-b.test", "m-b"),
      relayUrl: "http://relay-b.test",
      machineId: "m-b",
      publicKey: "pk-b",
      secretKey: "sk-b",
      workspaceId: "w-b",
    };
    appendBinding(dir, b1);
    appendBinding(dir, b2);
    const out: string[] = [];

    const code = await main(["logout", "--relay", "http://relay-a.test"], testIo(out));

    expect(code).toBe(0);
    expect(out).toEqual(["removed 1 binding"]);
    expect(readBindings(dir)).toEqual([b2]);
  });

  it("returns exit code 1 and writes error to stderr when connect is refused", async () => {
    const errs: string[] = [];
    const input = new AsyncEventQueue<string>();
    input.close();
    const io: CliIo = {
      stdout: () => {},
      stderr: (l) => errs.push(l),
      input,
      userId: "u",
      name: "cli",
      waitForShutdown: () => Promise.resolve(),
    };
    // Port 9 is the discard port; connections to it are refused immediately by the OS.
    // With Fix A in place, connect() rejects on the error event and the finally's
    // close() resolves immediately (readyState CLOSED), so main returns 1 without hanging.
    const code = await main(["spawn", "--vendor", "claude", "--url", "ws://127.0.0.1:9"], io);
    expect(code).toBe(1);
    expect(errs.join("\n")).toMatch(/error/i);
  }, 10000);
});
