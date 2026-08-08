import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { isExecutableFile } from "../internal/executable.js";
import {
  CLAUDE_PATH_ENV,
  resolveClaudeExecutable,
  resolveSdkBinary,
  sdkBinarySpecifiers,
  type ClaudeExecutableDeps,
} from "./executable.js";

const SDK_BINARY = "/ws/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude";

function deps(overrides: Partial<ClaudeExecutableDeps> & { files?: string[] } = {}): ClaudeExecutableDeps {
  const { files = [], ...rest } = overrides;
  const present = new Set(files);
  return {
    platform: "linux",
    env: { PATH: "/usr/local/bin:/usr/bin" },
    isExecutable: (path) => present.has(path),
    resolveSdkBinary: () => null,
    ...rest,
  };
}

describe("resolveClaudeExecutable", () => {
  it("prefers CADRE_CLAUDE_PATH over everything else", () => {
    const resolved = resolveClaudeExecutable(
      deps({
        env: { PATH: "/usr/bin", [CLAUDE_PATH_ENV]: "  /opt/claude/claude  " },
        files: ["/opt/claude/claude", "/usr/bin/claude"],
        resolveSdkBinary: () => SDK_BINARY,
      }),
    );
    expect(resolved).toBe("/opt/claude/claude");
  });

  it("fails loudly when the override points at nothing, rather than silently searching on", () => {
    expect(() =>
      resolveClaudeExecutable(
        deps({ env: { PATH: "/usr/bin", [CLAUDE_PATH_ENV]: "/opt/gone" }, files: ["/usr/bin/claude"] }),
      ),
    ).toThrow(/CADRE_CLAUDE_PATH points at \/opt\/gone, which is not an executable file/);
  });

  it("rejects a relative override, which would resolve against the session cwd at spawn time", () => {
    expect(() =>
      resolveClaudeExecutable(deps({ env: { PATH: "/usr/bin", [CLAUDE_PATH_ENV]: "bin/claude" }, files: ["bin/claude"] })),
    ).toThrow(/must be an absolute path/);
  });

  it("rejects an override that names a batch shim Node cannot spawn", () => {
    expect(() =>
      resolveClaudeExecutable(
        deps({
          platform: "win32",
          env: { PATH: "C:\\bin", [CLAUDE_PATH_ENV]: "C:\\npm\\claude.cmd" },
          files: ["C:\\npm\\claude.cmd"],
        }),
      ),
    ).toThrow(/cannot spawn a batch shim without a shell/);
  });

  it("ignores an empty or whitespace-only override", () => {
    const resolved = resolveClaudeExecutable(
      deps({ env: { PATH: "/usr/bin", [CLAUDE_PATH_ENV]: "   " }, files: ["/usr/bin/claude"] }),
    );
    expect(resolved).toBe("/usr/bin/claude");
  });

  it("takes claude from PATH on POSIX", () => {
    expect(resolveClaudeExecutable(deps({ files: ["/usr/bin/claude"] }))).toBe("/usr/bin/claude");
  });

  it("takes claude.exe from PATH on Windows, using PATHEXT", () => {
    const resolved = resolveClaudeExecutable(
      deps({
        platform: "win32",
        env: { PATH: "C:\\WinGet\\Links", PATHEXT: ".COM;.EXE;.CMD" },
        files: ["C:\\WinGet\\Links\\claude.exe"],
      }),
    );
    expect(resolved).toBe("C:\\WinGet\\Links\\claude.exe");
  });

  it("prefers PATH over the SDK's bundled 272 MiB binary", () => {
    const resolved = resolveClaudeExecutable(
      deps({ files: ["/usr/bin/claude"], resolveSdkBinary: () => SDK_BINARY }),
    );
    expect(resolved).toBe("/usr/bin/claude");
  });

  it("falls back to the SDK's bundled binary when PATH has nothing — the dev-workspace case", () => {
    expect(resolveClaudeExecutable(deps({ resolveSdkBinary: () => SDK_BINARY }))).toBe(SDK_BINARY);
  });

  it("walks past an npm .cmd shim to a real executable further down PATH", () => {
    const resolved = resolveClaudeExecutable(
      deps({
        platform: "win32",
        env: { PATH: "C:\\npm;C:\\WinGet", PATHEXT: ".EXE;.CMD" },
        files: ["C:\\npm\\claude.cmd", "C:\\WinGet\\claude.exe"],
      }),
    );
    expect(resolved).toBe("C:\\WinGet\\claude.exe");
  });

  it("prefers the SDK's bundled binary over a shim, and names the shim when there is nothing else", () => {
    const shimOnly = {
      platform: "win32" as const,
      env: { PATH: "C:\\npm", PATHEXT: ".EXE;.CMD" },
      files: ["C:\\npm\\claude.cmd"],
    };
    expect(resolveClaudeExecutable(deps({ ...shimOnly, resolveSdkBinary: () => SDK_BINARY }))).toBe(SDK_BINARY);
    expect(() => resolveClaudeExecutable(deps(shimOnly))).toThrow(
      /The only Claude Code on PATH is C:\\npm\\claude\.cmd, a shim CADRE cannot launch directly/,
    );
  });

  it("fails with the problem and the fix, not a MODULE_NOT_FOUND stack", () => {
    let thrown: unknown;
    try {
      resolveClaudeExecutable(deps({ platform: "win32", env: { PATH: "C:\\bin" } }));
    } catch (err) {
      thrown = err;
    }
    const message = (thrown as Error).message;
    expect(message).toContain("Claude Code was not found on PATH");
    expect(message).toContain("claude.exe");
    expect(message).toContain("Install Claude Code");
    expect(message).toContain(CLAUDE_PATH_ENV);
    expect(message).not.toContain("MODULE_NOT_FOUND");
  });
});

describe("sdkBinarySpecifiers", () => {
  it("names the platform package the SDK itself would look for", () => {
    expect(sdkBinarySpecifiers("win32", "x64")).toEqual([
      "@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe",
    ]);
    expect(sdkBinarySpecifiers("darwin", "arm64")).toEqual([
      "@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
    ]);
  });

  it("covers the two libc flavours on linux and the android variant", () => {
    expect(sdkBinarySpecifiers("linux", "x64")).toEqual([
      "@anthropic-ai/claude-agent-sdk-linux-x64/claude",
      "@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude",
    ]);
    expect(sdkBinarySpecifiers("android", "arm64")).toEqual([
      "@anthropic-ai/claude-agent-sdk-linux-arm64-android/claude",
    ]);
  });

  it("puts the musl build first on a musl host, where the glibc one cannot load", () => {
    expect(sdkBinarySpecifiers("linux", "arm64", true)).toEqual([
      "@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude",
      "@anthropic-ai/claude-agent-sdk-linux-arm64/claude",
    ]);
    // Nothing else has two flavours to choose between.
    expect(sdkBinarySpecifiers("win32", "x64", true)).toEqual(sdkBinarySpecifiers("win32", "x64"));
  });
});

/**
 * The stubbed `resolveSdkBinary` above cannot show that the real two-step `createRequire` is right:
 * the platform package is the *SDK's* optional dependency, unreachable from `@cadre/adapter` under
 * pnpm's layout, so resolving it from our own module would silently always return `null`.
 */
describe("resolveSdkBinary (the real module resolution)", () => {
  /**
   * Found by looking beside the SDK on disk rather than by resolving it, so the condition cannot
   * inherit the bug it guards: both pnpm and npm put a platform package next to the package that
   * declares it. `--omit=optional` installs have none, and skip.
   */
  const platformDir = (() => {
    try {
      const sdk = dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
      const sibling = join(sdk, "..", `claude-agent-sdk-${process.platform}-${process.arch}`);
      // Realpath because under pnpm the sibling is a symlink into the store, and module resolution
      // reports the store path.
      return existsSync(sibling) ? realpathSync(sibling) : null;
    } catch {
      return null;
    }
  })();

  it.runIf(platformDir !== null)("finds the platform package's binary from the SDK's own location", () => {
    const resolved = resolveSdkBinary();
    expect(resolved).not.toBeNull();
    expect(resolved).toBe(join(platformDir as string, process.platform === "win32" ? "claude.exe" : "claude"));
    expect(isExecutableFile(resolved as string)).toBe(true);
  });
});
