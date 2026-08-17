import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Codex } from "@openai/codex-sdk";
import { describe, expect, it } from "vitest";
import { isExecutableFile } from "../internal/executable.js";
import {
  CODEX_PATH_ENV,
  codexSdkOptions,
  envWithPathDirs,
  resolveCodexExecutable,
  sdkCanResolveOwnBinary,
  sidecarPathDirs,
  type CodexExecutableDeps,
} from "./executable.js";

function deps(overrides: Partial<CodexExecutableDeps> & { files?: string[]; dirs?: string[] } = {}): CodexExecutableDeps {
  const { files = [], dirs = [], ...rest } = overrides;
  const presentFiles = new Set(files);
  const presentDirs = new Set(dirs);
  return {
    platform: "linux",
    env: { PATH: "/usr/local/bin:/usr/bin" },
    isExecutable: (path) => presentFiles.has(path),
    isDirectory: (path) => presentDirs.has(path),
    sdkCanResolve: () => false,
    ...rest,
  };
}

describe("resolveCodexExecutable", () => {
  it("prefers CADRE_CODEX_PATH over everything else", () => {
    const resolved = resolveCodexExecutable(
      deps({
        env: { PATH: "/usr/bin", [CODEX_PATH_ENV]: "  /opt/codex/codex  " },
        files: ["/opt/codex/codex", "/usr/bin/codex"],
        sdkCanResolve: () => true,
      }),
    );
    expect(resolved).toEqual({ executablePath: "/opt/codex/codex", pathDirs: [] });
  });

  it("fails loudly when the override points at nothing, rather than silently searching on", () => {
    expect(() =>
      resolveCodexExecutable(
        deps({ env: { PATH: "/usr/bin", [CODEX_PATH_ENV]: "/opt/gone" }, files: ["/usr/bin/codex"] }),
      ),
    ).toThrow(/CADRE_CODEX_PATH points at \/opt\/gone, which is not an executable file/);
  });

  it("rejects a relative override, which would resolve against the session cwd at spawn time", () => {
    expect(() =>
      resolveCodexExecutable(deps({ env: { PATH: "/usr/bin", [CODEX_PATH_ENV]: "bin/codex" }, files: ["bin/codex"] })),
    ).toThrow(/must be an absolute path/);
  });

  it("rejects an override that names a batch shim Node cannot spawn", () => {
    expect(() =>
      resolveCodexExecutable(
        deps({
          platform: "win32",
          env: { PATH: "C:\\bin", [CODEX_PATH_ENV]: "C:\\npm\\codex.cmd" },
          files: ["C:\\npm\\codex.cmd"],
        }),
      ),
    ).toThrow(/cannot spawn a batch shim without a shell/);
  });

  it("ignores an empty or whitespace-only override", () => {
    const resolved = resolveCodexExecutable(
      deps({ env: { PATH: "/usr/bin", [CODEX_PATH_ENV]: "   " }, files: ["/usr/bin/codex"] }),
    );
    expect(resolved.executablePath).toBe("/usr/bin/codex");
  });

  it("takes codex from PATH on POSIX", () => {
    expect(resolveCodexExecutable(deps({ files: ["/usr/bin/codex"] })).executablePath).toBe("/usr/bin/codex");
  });

  it("takes codex.exe from PATH on Windows, using PATHEXT", () => {
    const resolved = resolveCodexExecutable(
      deps({
        platform: "win32",
        env: { PATH: "C:\\WinGet\\Links", PATHEXT: ".COM;.EXE;.CMD" },
        files: ["C:\\WinGet\\Links\\codex.exe"],
      }),
    );
    expect(resolved.executablePath).toBe("C:\\WinGet\\Links\\codex.exe");
  });

  it("prefers PATH over the SDK's vendored binary", () => {
    const resolved = resolveCodexExecutable(deps({ files: ["/usr/bin/codex"], sdkCanResolve: () => true }));
    expect(resolved.executablePath).toBe("/usr/bin/codex");
  });

  /**
   * The branch that keeps the workspace case byte-for-byte unchanged. `null` is not "not found":
   * it is "hand the SDK nothing", the only way its own `pathDirs` survive — `codexPathOverride`
   * resets them to `[]`.
   */
  it("defers to the SDK when PATH has nothing — the dev-workspace case", () => {
    expect(resolveCodexExecutable(deps({ sdkCanResolve: () => true }))).toEqual({
      executablePath: null,
      pathDirs: [],
    });
  });

  it("walks past an npm .cmd shim to a real executable further down PATH", () => {
    const resolved = resolveCodexExecutable(
      deps({
        platform: "win32",
        env: { PATH: "C:\\npm;C:\\WinGet", PATHEXT: ".EXE;.CMD" },
        files: ["C:\\npm\\codex.cmd", "C:\\WinGet\\codex.exe"],
      }),
    );
    expect(resolved.executablePath).toBe("C:\\WinGet\\codex.exe");
  });

  it("prefers the SDK's vendored binary over a shim, and names the shim when there is nothing else", () => {
    const shimOnly = {
      platform: "win32" as const,
      env: { PATH: "C:\\npm", PATHEXT: ".EXE;.CMD" },
      files: ["C:\\npm\\codex.cmd"],
    };
    expect(resolveCodexExecutable(deps({ ...shimOnly, sdkCanResolve: () => true })).executablePath).toBeNull();
    expect(() => resolveCodexExecutable(deps(shimOnly))).toThrow(
      /The only Codex CLI on PATH is C:\\npm\\codex\.cmd, a shim CADRE cannot launch directly/,
    );
  });

  it("fails with the problem and the fix, not the SDK's dead-end message", () => {
    let thrown: unknown;
    try {
      resolveCodexExecutable(deps({ platform: "win32", env: { PATH: "C:\\bin" } }));
    } catch (err) {
      thrown = err;
    }
    const message = (thrown as Error).message;
    expect(message).toContain("Codex CLI was not found on PATH");
    expect(message).toContain("codex.exe");
    expect(message).toContain("Install Codex");
    expect(message).toContain(CODEX_PATH_ENV);
    expect(message).not.toContain("Ensure @openai/codex is installed with optional dependencies");
  });
});

/**
 * The sidecars are the reason a path override is not a one-liner: `vendor/<triple>/codex-path`
 * holds the `rg` the Codex CLI shells out to for file search, and the SDK drops its own `pathDirs`
 * the moment `codexPathOverride` is set.
 */
describe("sidecarPathDirs", () => {
  it("finds codex-path beside a vendored binary picked off PATH", () => {
    const exe = "/ws/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex";
    const sidecar = "/ws/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-path";
    expect(sidecarPathDirs(exe, deps({ dirs: [sidecar] }))).toEqual([sidecar]);
    const resolved = resolveCodexExecutable(
      deps({ env: { PATH: dirname(exe) }, files: [exe], dirs: [sidecar] }),
    );
    expect(resolved).toEqual({ executablePath: exe, pathDirs: [sidecar] });
  });

  it("matches the triple case-insensitively, since Windows paths are", () => {
    const exe = "C:\\v\\X86_64-PC-WINDOWS-MSVC\\bin\\codex.exe";
    const sidecar = "C:\\v\\X86_64-PC-WINDOWS-MSVC\\codex-path";
    expect(sidecarPathDirs(exe, deps({ platform: "win32", dirs: [sidecar] }))).toEqual([sidecar]);
  });

  it("finds the legacy layout's path/ directory", () => {
    expect(sidecarPathDirs("/v/x86_64-apple-darwin/codex/codex", deps({ dirs: ["/v/x86_64-apple-darwin/path"] })))
      .toEqual(["/v/x86_64-apple-darwin/path"]);
  });

  it("returns nothing for a system install, whose own directory is already on PATH", () => {
    // `/usr/local/bin` has a `bin` leaf like the vendored layout; only the triple tells them apart.
    expect(sidecarPathDirs("/usr/local/bin/codex", deps({ dirs: ["/usr/local/codex-path"] }))).toEqual([]);
    expect(
      sidecarPathDirs("C:\\WinGet\\Links\\codex.exe", deps({ platform: "win32", dirs: ["C:\\WinGet\\codex-path"] })),
    ).toEqual([]);
  });

  it("returns nothing when the directory the layout predicts does not exist", () => {
    expect(sidecarPathDirs("/v/x86_64-apple-darwin/bin/codex", deps())).toEqual([]);
  });
});

describe("envWithPathDirs", () => {
  it("prepends the sidecars and keeps the rest of the environment", () => {
    const out = envWithPathDirs({ PATH: "/usr/bin:/bin", HOME: "/home/x" }, ["/v/codex-path"], "linux");
    expect(out).toEqual({ PATH: "/v/codex-path:/usr/bin:/bin", HOME: "/home/x" });
  });

  it("does not duplicate a sidecar that is already on PATH", () => {
    const out = envWithPathDirs({ PATH: "/v/codex-path:/usr/bin" }, ["/v/codex-path"], "linux");
    expect(out.PATH).toBe("/v/codex-path:/usr/bin");
  });

  it("collapses Windows' case-variant PATH keys, which would otherwise shadow the edit", () => {
    const out = envWithPathDirs({ Path: "C:\\bin", PATH: "C:\\other" }, ["C:\\v\\codex-path"], "win32");
    expect(out).toEqual({ Path: "C:\\v\\codex-path;C:\\bin" });
  });

  it("drops undefined values so the result is a plain string map the SDK can pass to spawn", () => {
    const out = envWithPathDirs({ PATH: "/usr/bin", GONE: undefined }, [], "linux");
    expect(out).toEqual({ PATH: "/usr/bin" });
  });
});

describe("codexSdkOptions", () => {
  it("passes nothing at all when the SDK resolves, leaving its pathDirs intact", () => {
    expect(codexSdkOptions({ executablePath: null, pathDirs: [] }, { PATH: "/usr/bin" }, "linux")).toEqual({});
  });

  it("overrides the path, and leaves env alone when there are no sidecars to carry", () => {
    const options = codexSdkOptions(
      { executablePath: "/usr/bin/codex", pathDirs: [] },
      { PATH: "/usr/bin" },
      "linux",
    );
    // No `env` key: the SDK copies `process.env` itself, which is what it does today.
    expect(options).toEqual({ codexPathOverride: "/usr/bin/codex" });
  });

  it("carries the sidecars through env, because the override emptied the SDK's own pathDirs", () => {
    const options = codexSdkOptions(
      { executablePath: "/v/x86_64-apple-darwin/bin/codex", pathDirs: ["/v/x86_64-apple-darwin/codex-path"] },
      { PATH: "/usr/bin", HOME: "/home/x" },
      "darwin",
    );
    expect(options).toEqual({
      codexPathOverride: "/v/x86_64-apple-darwin/bin/codex",
      env: { PATH: "/v/x86_64-apple-darwin/codex-path:/usr/bin", HOME: "/home/x" },
    });
  });
});

/**
 * Run against the **real SDK**, because every assumption this fix rests on is about the SDK's own
 * behaviour, and a stub cannot show any of them. If a future `@openai/codex-sdk` fixes its
 * resolution or stops resolving in the constructor, these fail rather than the fix quietly becoming
 * either redundant or wrong.
 */
describe("the SDK behaviour this fix is built on", () => {
  /** `exec` is not part of the public typings; it is read here as the SDK's own internal state. */
  function execOf(codex: unknown): { executablePath: string; pathDirs: string[] } {
    return (codex as { exec: { executablePath: string; pathDirs: string[] } }).exec;
  }

  it("resolves eagerly in the constructor, which is why the probe can be a constructor call", () => {
    // The workspace install has the vendored binary, so this must succeed here.
    expect(sdkCanResolveOwnBinary(Codex)).toBe(true);
    const resolved = execOf(new Codex());
    expect(isExecutableFile(resolved.executablePath)).toBe(true);
  });

  it("prepends a real sidecar directory, holding the ripgrep the CLI shells out to", () => {
    const { executablePath, pathDirs } = execOf(new Codex());
    expect(pathDirs).toEqual([join(dirname(dirname(executablePath)), "codex-path")]);
    expect(existsSync(join(pathDirs[0] as string, process.platform === "win32" ? "rg.exe" : "rg"))).toBe(true);
  });

  /** The trap this fix exists to avoid: an override silently empties `pathDirs`. */
  it("discards those directories the moment codexPathOverride is set", () => {
    const { executablePath } = execOf(new Codex());
    const overridden = execOf(new (Codex as unknown as new (o: unknown) => unknown)({
      codexPathOverride: executablePath,
    }));
    expect(overridden.executablePath).toBe(executablePath);
    expect(overridden.pathDirs).toEqual([]);
  });
});
