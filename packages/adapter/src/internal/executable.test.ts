import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BATCH_SHIM_EXTENSIONS,
  DEFAULT_PATHEXT,
  findExecutableOnPath,
  isExecutableFile,
  pathExtensions,
  type PathSearchDeps,
} from "./executable.js";

/** A filesystem that is a list of paths, so a Windows walk is assertable from any host. */
function deps(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, files: string[]): PathSearchDeps {
  const present = new Set(files.map((f) => (platform === "win32" ? f.toLowerCase() : f)));
  return {
    platform,
    env,
    isExecutable: (path) => present.has(platform === "win32" ? path.toLowerCase() : path),
  };
}

describe("pathExtensions", () => {
  it("falls back to cmd.exe's built-in list", () => {
    expect(pathExtensions({})).toEqual(DEFAULT_PATHEXT.split(";"));
  });

  it("normalizes, de-duplicates and preserves order", () => {
    expect(pathExtensions({ PATHEXT: "EXE; .cmd ;.CMD;;.bat" })).toEqual([".EXE", ".cmd", ".bat"]);
  });
});

describe("findExecutableOnPath (POSIX)", () => {
  const env = { PATH: "/usr/local/bin:/usr/bin" };

  it("returns the first PATH entry that has the file", () => {
    const found = findExecutableOnPath("claude", deps("linux", env, ["/usr/bin/claude", "/usr/local/bin/claude"]));
    expect(found).toBe("/usr/local/bin/claude");
  });

  it("skips directories that do not have it", () => {
    expect(findExecutableOnPath("claude", deps("linux", env, ["/usr/bin/claude"]))).toBe("/usr/bin/claude");
  });

  it("does not append a Windows extension", () => {
    expect(findExecutableOnPath("claude", deps("linux", env, ["/usr/bin/claude.exe"]))).toBeNull();
  });

  it("returns null when nothing matches, including an empty or absent PATH", () => {
    expect(findExecutableOnPath("claude", deps("linux", env, ["/opt/claude"]))).toBeNull();
    expect(findExecutableOnPath("claude", deps("linux", { PATH: "" }, ["/usr/bin/claude"]))).toBeNull();
    expect(findExecutableOnPath("claude", deps("linux", {}, ["/usr/bin/claude"]))).toBeNull();
  });
});

describe("findExecutableOnPath (Windows)", () => {
  const env = { PATH: "C:\\tools;C:\\Users\\a\\bin", PATHEXT: ".COM;.EXE;.BAT;.CMD" };

  it("appends PATHEXT entries in order, so a real .exe beats a .cmd shim in the same directory", () => {
    const found = findExecutableOnPath(
      "claude",
      deps("win32", env, ["C:\\tools\\claude.cmd", "C:\\tools\\claude.exe"]),
    );
    expect(found).toBe("C:\\tools\\claude.exe");
  });

  it("prefers an earlier PATH entry over a preferred extension later on", () => {
    const found = findExecutableOnPath(
      "claude",
      deps("win32", env, ["C:\\tools\\claude.cmd", "C:\\Users\\a\\bin\\claude.exe"]),
    );
    expect(found).toBe("C:\\tools\\claude.cmd");
  });

  it("uses the standard PATHEXT list when the variable is unset", () => {
    const found = findExecutableOnPath("claude", deps("win32", { PATH: "C:\\tools" }, ["C:\\tools\\claude.exe"]));
    expect(found).toBe("C:\\tools\\claude.exe");
  });

  it("matches PATH and PATHEXT case-insensitively, as the OS does", () => {
    const found = findExecutableOnPath(
      "claude",
      deps("win32", { Path: "C:\\tools", PathExt: ".EXE" }, ["c:\\TOOLS\\CLAUDE.EXE"]),
    );
    expect(found).toBe("C:\\tools\\claude.exe");
  });

  it("strips the quotes a Windows PATH entry may carry", () => {
    const found = findExecutableOnPath(
      "claude",
      deps("win32", { PATH: '"C:\\Program Files\\c"', PATHEXT: ".EXE" }, ["C:\\Program Files\\c\\claude.exe"]),
    );
    expect(found).toBe("C:\\Program Files\\c\\claude.exe");
  });

  it("does not double-suffix a name that already has a PATHEXT extension", () => {
    const found = findExecutableOnPath("claude.exe", deps("win32", env, ["C:\\tools\\claude.exe"]));
    expect(found).toBe("C:\\tools\\claude.exe");
    expect(findExecutableOnPath("claude.exe", deps("win32", env, ["C:\\tools\\claude.exe.com"]))).toBeNull();
  });

  it("returns null when no extension matches", () => {
    expect(findExecutableOnPath("claude", deps("win32", env, ["C:\\tools\\claude"]))).toBeNull();
  });
});

describe("findExecutableOnPath (paths that must not be searched)", () => {
  it("skips relative PATH entries, which would resolve against a different cwd at spawn time", () => {
    expect(
      findExecutableOnPath("claude", deps("linux", { PATH: ".:bin:/usr/bin" }, ["./claude", "bin/claude"])),
    ).toBeNull();
    expect(
      findExecutableOnPath("claude", deps("win32", { PATH: ".;tools;C:\\x", PATHEXT: ".EXE" }, ["tools\\claude.exe"])),
    ).toBeNull();
  });
});

describe("findExecutableOnPath (exclude)", () => {
  const env = { PATH: "C:\\shim;C:\\real", PATHEXT: ".COM;.EXE;.CMD;.BAT" };

  it("passes over an excluded extension and keeps looking down PATH", () => {
    const files = ["C:\\shim\\claude.cmd", "C:\\real\\claude.exe"];
    expect(findExecutableOnPath("claude", deps("win32", env, files))).toBe("C:\\shim\\claude.cmd");
    expect(findExecutableOnPath("claude", deps("win32", env, files), { exclude: BATCH_SHIM_EXTENSIONS }))
      .toBe("C:\\real\\claude.exe");
  });

  it("returns null when only excluded candidates exist", () => {
    const only = deps("win32", env, ["C:\\shim\\claude.cmd", "C:\\real\\claude.bat"]);
    expect(findExecutableOnPath("claude", only, { exclude: BATCH_SHIM_EXTENSIONS })).toBeNull();
  });

  it("excludes an explicitly-named file too, on either platform", () => {
    const win = deps("win32", env, ["C:\\shim\\claude.cmd"]);
    expect(findExecutableOnPath("claude.cmd", win, { exclude: BATCH_SHIM_EXTENSIONS })).toBeNull();
    const nix = deps("linux", { PATH: "/usr/bin" }, ["/usr/bin/claude.bat"]);
    expect(findExecutableOnPath("claude.bat", nix, { exclude: BATCH_SHIM_EXTENSIONS })).toBeNull();
  });
});

describe("BATCH_SHIM_EXTENSIONS", () => {
  // The premise the exclusion rests on. If a future Node learns to launch these, this fails and the
  // exclusion can go.
  it.runIf(process.platform === "win32")("names extensions Node genuinely refuses to spawn", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-shim-"));
    for (const ext of BATCH_SHIM_EXTENSIONS) {
      const shim = join(dir, `probe${ext}`);
      writeFileSync(shim, "@echo off\r\necho probe\r\n");
      const result = spawnSync(shim, [], { encoding: "utf8", windowsHide: true });
      expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe("EINVAL");
    }
  });
});

describe("isExecutableFile", () => {
  it("is false for a directory and for a path that does not exist", () => {
    expect(isExecutableFile(process.cwd())).toBe(false);
    expect(isExecutableFile(`${process.cwd()}/definitely-not-here-9d3f`)).toBe(false);
  });

  it("is true for the running Node binary", () => {
    expect(isExecutableFile(process.execPath)).toBe(true);
  });
});
