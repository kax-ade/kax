import { describe, expect, it } from "vitest";
import { CODEX_PATH_ENV, type CodexPathDeps } from "../codex-sdk/executable.js";
import {
  CODEX_COMMAND,
  codexAppServerEnv,
  codexSpawnError,
  resolveCodexAppServerCommand,
} from "./executable.js";

/**
 * A fake filesystem for the resolver: every path in `files` is an executable file, every path in
 * `dirs` is a directory, and nothing else exists.
 */
function deps(over: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  files?: string[];
  dirs?: string[];
} = {}): CodexPathDeps {
  const files = new Set(over.files ?? []);
  const dirs = new Set(over.dirs ?? []);
  return {
    platform: over.platform ?? "linux",
    env: over.env ?? {},
    isExecutable: (p) => files.has(p),
    isDirectory: (p) => dirs.has(p),
  };
}

describe("resolveCodexAppServerCommand", () => {
  it("honours CADRE_CODEX_PATH, which is the whole point of the fix", () => {
    // The override existed but only reached the non-default codex-sdk driver, so someone who set it
    // *because* codex is not on PATH still failed on the driver they actually use.
    const resolved = resolveCodexAppServerCommand(deps({
      env: { [CODEX_PATH_ENV]: "/opt/codex/codex" },
      files: ["/opt/codex/codex"],
    }));

    expect(resolved.command).toBe("/opt/codex/codex");
    expect(resolved.lookupFailure).toBeNull();
  });

  it("finds codex on PATH when no override is set", () => {
    const resolved = resolveCodexAppServerCommand(deps({
      env: { PATH: "/usr/bin:/usr/local/bin" },
      files: ["/usr/local/bin/codex"],
    }));

    expect(resolved.command).toBe("/usr/local/bin/codex");
    expect(resolved.lookupFailure).toBeNull();
  });

  it("resolves through PATHEXT on Windows", () => {
    const resolved = resolveCodexAppServerCommand(deps({
      platform: "win32",
      env: { PATH: "C:\\tools", PATHEXT: ".COM;.EXE;.CMD" },
      files: ["C:\\tools\\codex.exe"],
    }));

    expect(resolved.command).toBe("C:\\tools\\codex.exe");
  });

  it("falls back to a bare codex, which is exactly today's behaviour", () => {
    // Deliberately not an error: the OS's own lookup sees things this walk does not - relative PATH
    // entries, Windows app-execution aliases - and it is what ships today, so it cannot regress a
    // working install. The diagnosis is prepared now and raised only if the spawn also fails.
    const resolved = resolveCodexAppServerCommand(deps({ env: { PATH: "/usr/bin" } }));

    expect(resolved.command).toBe(CODEX_COMMAND);
    expect(resolved.pathDirs).toEqual([]);
    expect(resolved.lookupFailure).toContain("not found on PATH");
    expect(resolved.lookupFailure).toContain(CODEX_PATH_ENV);
  });

  it("will not hand spawn a .cmd shim, and says so instead of 'not found'", () => {
    // Node refuses to launch a batch file without a shell, so selecting the shim would fail with
    // EINVAL; telling someone to install what they already have is the wrong diagnosis.
    const resolved = resolveCodexAppServerCommand(deps({
      platform: "win32",
      env: { PATH: "C:\\shims", PATHEXT: ".EXE;.CMD" },
      files: ["C:\\shims\\codex.cmd"],
    }));

    expect(resolved.command).toBe(CODEX_COMMAND);
    expect(resolved.lookupFailure).toContain("C:\\shims\\codex.cmd");
    expect(resolved.lookupFailure).toContain("shim");
  });

  it("carries the sidecar directory of a vendored binary", () => {
    // codex app-server is the same binary the SDK drives and does the same file searches, so it
    // needs the same vendor/<triple>/codex-path on PATH to find the ripgrep it shells out to.
    const exe = "/app/vendor/x86_64-unknown-linux-musl/bin/codex";
    const resolved = resolveCodexAppServerCommand(deps({
      env: { [CODEX_PATH_ENV]: exe },
      files: [exe],
      dirs: ["/app/vendor/x86_64-unknown-linux-musl/codex-path"],
    }));

    expect(resolved.pathDirs).toEqual(["/app/vendor/x86_64-unknown-linux-musl/codex-path"]);
  });

  it("carries it for the legacy vendored layout too", () => {
    // The two layouts name the sidecar differently: `…/bin/codex` pairs with `codex-path`, while
    // the older `…/codex/codex` pairs with `path`. Both ship, so both are resolved.
    const exe = "/app/vendor/aarch64-apple-darwin/codex/codex";
    const resolved = resolveCodexAppServerCommand(deps({
      env: { [CODEX_PATH_ENV]: exe },
      files: [exe],
      dirs: ["/app/vendor/aarch64-apple-darwin/path"],
    }));

    expect(resolved.pathDirs).toEqual(["/app/vendor/aarch64-apple-darwin/path"]);
  });

  it("finds no sidecar for a system install", () => {
    const resolved = resolveCodexAppServerCommand(deps({
      env: { PATH: "/usr/bin" },
      files: ["/usr/bin/codex"],
      dirs: ["/usr/codex-path"],
    }));

    expect(resolved.pathDirs).toEqual([]);
  });
});

describe("codexAppServerEnv", () => {
  it("passes no environment at all when there are no sidecars", () => {
    // undefined, not a copy of process.env: spawn inherits the parent environment untouched, which
    // is what ships today.
    expect(codexAppServerEnv([], { PATH: "/usr/bin" }, "linux")).toBeUndefined();
  });

  it("prepends sidecars to PATH when there are some", () => {
    const env = codexAppServerEnv(["/vendor/codex-path"], { PATH: "/usr/bin" }, "linux");
    expect(env?.PATH?.startsWith("/vendor/codex-path")).toBe(true);
    expect(env?.PATH).toContain("/usr/bin");
  });

  it("builds an environment for per-session overrides even with no sidecars", () => {
    // The channel per-conversation endpoint switching needs (§11): before this, a codex app-server
    // spawn passed no env at all, so a binding's endpoint could not reach the process.
    const env = codexAppServerEnv([], { PATH: "/usr/bin" }, "linux", { OPENAI_BASE_URL: "https://p.test" });
    expect(env).toEqual({ PATH: "/usr/bin", OPENAI_BASE_URL: "https://p.test" });
  });

  it("lets a per-session override beat the inherited value, and keeps the sidecars", () => {
    const env = codexAppServerEnv(
      ["/vendor/codex-path"],
      { PATH: "/usr/bin", OPENAI_BASE_URL: "https://inherited.test" },
      "linux",
      { OPENAI_BASE_URL: "https://session.test" },
    );
    expect(env?.OPENAI_BASE_URL).toBe("https://session.test");
    expect(env?.PATH?.startsWith("/vendor/codex-path")).toBe(true);
  });

  it("still passes nothing when the overrides are empty", () => {
    expect(codexAppServerEnv([], { PATH: "/usr/bin" }, "linux", {})).toBeUndefined();
  });
});

describe("codexSpawnError", () => {
  const bare = { command: CODEX_COMMAND, pathDirs: [], lookupFailure: "install codex or set CADRE_CODEX_PATH" };

  it("raises the prepared diagnosis when the bare spawn cannot find the program", () => {
    const error = codexSpawnError(Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }), bare);
    expect(error.message).toBe(bare.lookupFailure);
  });

  it("raises it for EINVAL too, which is how a shim fails", () => {
    const error = codexSpawnError(Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" }), bare);
    expect(error.message).toBe(bare.lookupFailure);
  });

  it("names the path that failed when we did resolve one", () => {
    // A resolved file that will not start is not a lookup problem, and "ENOENT" alone names neither
    // the problem nor the fix.
    const resolved = { command: "/opt/codex/codex", pathDirs: [], lookupFailure: null };
    const error = codexSpawnError(Object.assign(new Error("EACCES"), { code: "EACCES" }), resolved);

    expect(error.message).toContain("/opt/codex/codex");
    expect(error.message).toContain(CODEX_PATH_ENV);
  });

  it("does not claim a lookup failure for an unrelated error on a bare spawn", () => {
    const error = codexSpawnError(Object.assign(new Error("EACCES"), { code: "EACCES" }), bare);
    expect(error.message).not.toBe(bare.lookupFailure);
    expect(error.message).toContain("EACCES");
  });
});
