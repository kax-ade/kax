import { describe, expect, it, vi } from "vitest";
import {
  SHELL_ENV_ALLOWLIST, defaultShellFor, isElevated, shellChildEnv, spawnShell,
} from "./shell.js";

/** A node-pty stand-in: enough surface to drive `spawnShell` without a native addon or a process. */
function fakePty(overrides: Partial<{ pid: number }> = {}) {
  const exits: ((e: { exitCode: number; signal?: number }) => void)[] = [];
  const data: ((chunk: Buffer | string) => void)[] = [];
  const child = {
    pid: overrides.pid ?? 4242,
    cols: 80,
    rows: 24,
    killed: 0,
    written: [] as string[],
    spawnedWith: undefined as Record<string, unknown> | undefined,
    onData(listener: (chunk: Buffer | string) => void) {
      data.push(listener);
      return { dispose: () => data.splice(data.indexOf(listener), 1) };
    },
    onExit(listener: (e: { exitCode: number; signal?: number }) => void) {
      exits.push(listener);
      return { dispose: () => exits.splice(exits.indexOf(listener), 1) };
    },
    write(value: string | Buffer) { child.written.push(String(value)); },
    resize(cols: number, rows: number) { child.cols = cols; child.rows = rows; },
    kill() { child.killed += 1; },
    emit(chunk: Buffer | string) { for (const listener of [...data]) listener(chunk); },
    exit(code = 0) { for (const listener of [...exits]) listener({ exitCode: code }); },
  };
  const module = {
    spawn(file: string, args: string[], options: Record<string, unknown>) {
      child.spawnedWith = { file, args, ...options };
      return child;
    },
  };
  return { child, module };
}

describe("the shell's environment is built, not inherited (§4)", () => {
  it("keeps only what a shell needs to be a shell", () => {
    const env = shellChildEnv(
      { PATH: "/usr/bin", HOME: "/home/a", LANG: "en_US.UTF-8" },
      "linux",
    );
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/a", LANG: "en_US.UTF-8", TERM: "xterm-256color" });
  });

  it("drops every credential and every internal variable the daemon holds", () => {
    // The accident this prevents: material that only ever lived in `cadred`'s memory being handed to
    // a child that prints its own environment on request.
    const env = shellChildEnv({
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-secret",
      OPENAI_API_KEY: "sk-secret",
      CADRE_CONFIG_DIR: "/home/a/.cadre",
      CADRE_RELAY_ONLY: "1",
      GITHUB_TOKEN: "ghp_secret",
      AWS_SECRET_ACCESS_KEY: "secret",
      SSH_AUTH_SOCK: "/tmp/ssh",
      // Not a credential, but arbitrary code execution for anything the shell starts.
      NODE_OPTIONS: "--require /tmp/evil.js",
      NODE_PATH: "/tmp",
    }, "linux");
    expect(Object.keys(env).sort()).toEqual(["PATH", "TERM"]);
  });

  it("is an allowlist, so a secret nobody thought of is dropped by construction", () => {
    const env = shellChildEnv({ PATH: "/usr/bin", SOME_FUTURE_INTEGRATION_TOKEN: "s" }, "linux");
    expect(env.SOME_FUTURE_INTEGRATION_TOKEN).toBeUndefined();
    expect(SHELL_ENV_ALLOWLIST).not.toContain("SOME_FUTURE_INTEGRATION_TOKEN");
  });

  it("keeps SystemRoot on win32, without which CreateProcess fails with error 87", () => {
    const env = shellChildEnv({ SystemRoot: "C:\\Windows", Path: "C:\\Windows\\System32" }, "win32");
    expect(env.SystemRoot).toBe("C:\\Windows");
    // Matched case-insensitively (a `cmd` parent says `Path`), and written back in the OS's own
    // spelling so the child's block does not carry the variable twice.
    expect(env.Path).toBe("C:\\Windows\\System32");
    expect(env.PATH).toBeUndefined();
  });

  /**
   * Regression, issue #148 S8: the block was keyed by the *source* spelling, so a source carrying
   * both `Path` and `PATH` forwarded both — which the comment two lines above it said would be
   * wrong. On win32 they are one variable, and a child handed two entries for it gets whichever
   * `CreateProcess` happens to resolve; the loser is silently discarded, so a shell can start with
   * a `PATH` the user never had.
   *
   * First spelling wins, so the answer does not depend on object key order changing under it.
   */
  it("writes one entry for a win32 variable a source spells two ways", () => {
    const env = shellChildEnv({ SystemRoot: "C:\\Windows", Path: "C:\\one", PATH: "C:\\two" }, "win32");
    const forPath = Object.keys(env).filter((name) => name.toLowerCase() === "path");
    expect(forPath).toEqual(["Path"]);
    expect(env.Path).toBe("C:\\one");
  });

  it("states TERM rather than forwarding it: it describes CADRE's emulator, not the daemon's parent", () => {
    expect(shellChildEnv({ TERM: "dumb", PATH: "/usr/bin" }, "linux").TERM).toBe("xterm-256color");
  });
});

describe("choosing the program", () => {
  it("uses the platform's shell", () => {
    expect(defaultShellFor("win32", { ComSpec: "C:\\Windows\\System32\\cmd.exe" })).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(defaultShellFor("win32", {})).toBe("cmd.exe");
    expect(defaultShellFor("linux", { SHELL: "/bin/zsh" })).toBe("/bin/zsh");
    expect(defaultShellFor("linux", {})).toBe("/bin/sh");
  });
});

describe("elevation is refused, not handled (§4)", () => {
  it("is exact on POSIX", () => {
    const original = (process as NodeJS.Process & { getuid?: () => number }).getuid;
    try {
      (process as { getuid?: () => number }).getuid = () => 0;
      expect(isElevated("linux", {})).toBe(true);
      (process as { getuid?: () => number }).getuid = () => 1000;
      expect(isElevated("linux", {})).toBe(false);
    } finally {
      (process as { getuid?: () => number }).getuid = original;
    }
  });

  it("reads an administrator-only directory on win32, and answers 'no' when it cannot tell", () => {
    expect(isElevated("win32", { SystemRoot: "C:\\Windows" }, () => ["SAM"])).toBe(true);
    expect(isElevated("win32", { SystemRoot: "C:\\Windows" }, () => { throw new Error("EPERM"); })).toBe(false);
    // "An inconclusive probe must refuse" sounds like the safe default and is not: on Windows the
    // inconclusive result and the ordinary result are the *same event* — an unelevated user's read
    // of an admin-only directory fails — so refusing on failure would refuse the feature for every
    // non-administrator on the platform.
  });

  it("tries more than one administrator-only location, so one re-ACLed directory cannot silence it", () => {
    const seen: string[] = [];
    const answer = isElevated("win32", { SystemRoot: "C:\\Windows" }, (path) => {
      seen.push(path);
      if (seen.length === 1) throw new Error("EPERM");
      return ["trace.etl"];
    });
    expect(answer).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it("still probes when SystemRoot is missing, rather than declining to look", () => {
    const seen: string[] = [];
    expect(isElevated("win32", {}, (path) => { seen.push(path); return ["SAM"]; })).toBe(true);
    expect(seen[0]).toContain("Windows");
  });
});

describe("closing", () => {
  it("forces the kill and skips the grace period when asked", () => {
    // The daemon shutting down cannot wait for a timer: a process about to exit cannot promise to
    // still be here when a 2 s escalation fires.
    const killed: { signal: string; force: boolean }[] = [];
    let scheduled = 0;
    const { module } = fakePty({ pid: 55 });
    const handle = spawnShell({ cwd: "/w", cols: 80, rows: 24, shell: "/bin/sh" }, {
      loadPty: () => module,
      killGroup: (_pid, signal, force) => killed.push({ signal, force }),
      scheduleTimeout: () => { scheduled += 1; return () => {}; },
    });
    handle.close({ force: true });
    expect(killed).toEqual([{ signal: "SIGKILL", force: true }]);
    expect(scheduled, "a forced close must not leave a timer behind on the way out").toBe(0);
  });
});

describe("spawnShell", () => {
  it("hands the child the built environment and the requested geometry", () => {
    const { child, module } = fakePty();
    spawnShell(
      { cwd: "/work", cols: 100, rows: 30, shell: "/bin/sh", env: { PATH: "/usr/bin", TERM: "xterm-256color" } },
      { loadPty: () => module },
    );
    expect(child.spawnedWith).toMatchObject({
      file: "/bin/sh", cwd: "/work", cols: 100, rows: 30, encoding: null,
      env: { PATH: "/usr/bin", TERM: "xterm-256color" },
    });
  });

  it("reports the size it is now, not the size it started at", () => {
    const { module } = fakePty();
    const handle = spawnShell({ cwd: "/work", cols: 80, rows: 24, shell: "/bin/sh" }, { loadPty: () => module });
    handle.channel.resize?.(120, 40);
    // Read through a getter: a consumer that cached these would stamp every later snapshot with the
    // size the terminal used to be.
    expect(handle.channel.cols).toBe(120);
    expect(handle.channel.rows).toBe(40);
  });

  it("kills the process tree, not just the shell, and escalates when it does not go", () => {
    // node-pty's own kill signals the shell alone, so a `sleep` started from the terminal would
    // outlive it. This is the check that the group is what gets signalled.
    const killed: { pid: number; signal: string; force: boolean }[] = [];
    let escalate: (() => void) | undefined;
    const { child, module } = fakePty({ pid: 991 });
    const handle = spawnShell({ cwd: "/w", cols: 80, rows: 24, shell: "/bin/sh" }, {
      loadPty: () => module,
      killGroup: (pid, signal, force) => killed.push({ pid, signal, force }),
      scheduleTimeout: (cb) => { escalate = cb; return () => { escalate = undefined; }; },
    });
    handle.close();
    expect(killed).toEqual([{ pid: 991, signal: "SIGTERM", force: false }]);
    expect(child.killed).toBe(1);
    escalate?.();
    expect(killed[1]).toEqual({ pid: 991, signal: "SIGKILL", force: true });
  });

  it("does not escalate against a tree that already exited", () => {
    const killed: string[] = [];
    let escalate: (() => void) | undefined;
    const { child, module } = fakePty();
    const handle = spawnShell({ cwd: "/w", cols: 80, rows: 24, shell: "/bin/sh" }, {
      loadPty: () => module,
      killGroup: (_pid, signal) => killed.push(signal),
      scheduleTimeout: (cb) => { escalate = cb; return () => { escalate = undefined; }; },
    });
    handle.close();
    child.exit(0);
    escalate?.();
    expect(killed).toEqual(["SIGTERM"]);
  });

  it("is idempotent once the child has gone", () => {
    const killed: string[] = [];
    const { child, module } = fakePty();
    const handle = spawnShell({ cwd: "/w", cols: 80, rows: 24, shell: "/bin/sh" }, {
      loadPty: () => module,
      killGroup: (_pid, signal) => killed.push(signal),
      scheduleTimeout: () => () => {},
    });
    child.exit(0);
    handle.close();
    handle.close();
    expect(killed).toEqual([]);
  });

  it("delivers output as bytes whichever shape node-pty hands back", () => {
    const { child, module } = fakePty();
    const handle = spawnShell({ cwd: "/w", cols: 80, rows: 24, shell: "/bin/sh" }, { loadPty: () => module });
    const seen: Uint8Array[] = [];
    handle.channel.onData((chunk) => seen.push(chunk));
    child.emit(Buffer.from("ok"));
    child.emit("win32 hands back a string");
    expect(seen).toHaveLength(2);
    expect(seen.every((chunk) => chunk instanceof Uint8Array)).toBe(true);
    expect(Buffer.from(seen[0]!).toString()).toBe("ok");
  });

  it("swallows a resize of a terminal that has just died", () => {
    const { child, module } = fakePty();
    const handle = spawnShell({ cwd: "/w", cols: 80, rows: 24, shell: "/bin/sh" }, { loadPty: () => module });
    child.resize = () => { throw new Error("EBADF"); };
    child.exit(0);
    expect(() => handle.channel.resize?.(10, 10)).not.toThrow();
    vi.restoreAllMocks();
  });
});
