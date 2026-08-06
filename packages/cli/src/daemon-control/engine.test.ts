import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { DaemonStartError } from "./errors.js";
import {
  MIN_NODE_MAJOR,
  readRuntimeRecord,
  resolveEngineCommand,
  resolveEngineEntry,
  resolveNode,
  validateNode,
} from "./engine.js";
import { runtimePath } from "./paths.js";

function tempStateDir(): string {
  return mkdtempSync(join(tmpdir(), "cadre-engine-"));
}

/** A version reader that answers from a table, so a "Node 18" candidate needs no Node 18. */
function fakeVersions(table: Record<string, string>): (path: string) => { version: string; major: number } | null {
  return (path) => {
    const version = table[path];
    if (version === undefined) return null;
    const major = Number(/^v(\d+)\./.exec(version)?.[1]);
    return { version, major };
  };
}

describe("validateNode", () => {
  const expected = { version: process.version, major: Number(process.versions.node.split(".")[0]) };

  it("answers for the running binary without spawning it", () => {
    expect(validateNode(process.execPath)).toEqual(expected);
  });

  it("reads a real node's version by running it", () => {
    // The same executable named differently, so the no-spawn shortcut above does not apply and the
    // actual `--version` path is what is under test.
    const indirect = `${dirname(process.execPath)}${sep}.${sep}${basename(process.execPath)}`;
    expect(indirect).not.toBe(process.execPath);
    expect(validateNode(indirect)).toEqual(expected);
  });

  it("returns null for a path that is not an executable", () => {
    expect(validateNode(join(tempStateDir(), "does-not-exist"))).toBeNull();
  });
});

describe("resolveNode (§4.2)", () => {
  it("prefers CADRE_NODE over everything else", () => {
    const stateDir = tempStateDir();
    const resolved = resolveNode({
      stateDir,
      env: { CADRE_NODE: process.execPath, PATH: dirname(process.execPath) },
      wellKnown: [],
    });

    expect(resolved).toMatchObject({ path: process.execPath, version: process.version, source: "CADRE_NODE" });
  });

  it("rejects a relative CADRE_NODE rather than guessing what it means", () => {
    const err = (() => {
      try {
        resolveNode({ stateDir: tempStateDir(), env: { CADRE_NODE: "node" }, wellKnown: [] });
        return null;
      } catch (caught) {
        return caught;
      }
    })();

    expect(err).toBeInstanceOf(DaemonStartError);
    expect((err as DaemonStartError).kind).toBe("node-missing");
    expect((err as DaemonStartError).message).toContain("absolute");
  });

  it("fails fast with node-too-old when the explicit override is too old, naming the resolved path", () => {
    const old = join(tempStateDir(), "node18");
    let err: unknown;
    try {
      resolveNode({
        stateDir: tempStateDir(),
        env: { CADRE_NODE: old, PATH: dirname(process.execPath) },
        wellKnown: [],
        validate: fakeVersions({ [old]: "v18.20.4" }),
      });
    } catch (caught) {
      err = caught;
    }

    expect(err).toBeInstanceOf(DaemonStartError);
    expect((err as DaemonStartError).kind).toBe("node-too-old");
    expect((err as DaemonStartError).exitCode).toBe(5);
    expect((err as DaemonStartError).message).toContain(old);
    expect((err as DaemonStartError).message).toContain("v18.20.4");
    expect((err as DaemonStartError).message).toContain(String(MIN_NODE_MAJOR));
  });

  it("records the resolved runtime in runtime.json and reuses it next time", () => {
    const stateDir = tempStateDir();
    const first = resolveNode({ stateDir, env: { PATH: dirname(process.execPath) }, wellKnown: [] });
    expect(first.source).toBe("PATH");

    const record = readRuntimeRecord(stateDir);
    expect(record).toMatchObject({ schema: 1, path: process.execPath, version: process.version });
    expect(Date.parse(record?.validatedAt ?? "")).not.toBeNaN();

    // No PATH at all the second time: runtime.json is the only source left, and it is enough.
    const second = resolveNode({ stateDir, env: {}, wellKnown: [] });
    expect(second).toMatchObject({ path: process.execPath, source: "runtime.json" });
  });

  it("re-validates runtime.json and discards a stale entry rather than spawning it", () => {
    const stateDir = tempStateDir();
    const removed = join(stateDir, "removed-node");
    writeFileSync(
      runtimePath(stateDir),
      JSON.stringify({ schema: 1, path: removed, version: "v24.0.0", validatedAt: new Date().toISOString() }),
    );

    const resolved = resolveNode({ stateDir, env: { PATH: dirname(process.execPath) }, wellKnown: [] });

    expect(resolved).toMatchObject({ path: process.execPath, source: "PATH" });
    // The record is rewritten with what was actually validated, so the stale path does not survive.
    expect(readRuntimeRecord(stateDir)?.path).toBe(process.execPath);
  });

  it("discards a runtime.json whose binary has been downgraded below the gate", () => {
    const stateDir = tempStateDir();
    const downgraded = join(stateDir, "node-shim");
    writeFileSync(
      runtimePath(stateDir),
      JSON.stringify({ schema: 1, path: downgraded, version: "v24.0.0", validatedAt: new Date().toISOString() }),
    );
    const good = join(stateDir, "bin", "node");

    const resolved = resolveNode({
      stateDir,
      env: {},
      wellKnown: [good],
      validate: fakeVersions({ [downgraded]: "v18.20.4", [good]: "v24.3.0" }),
    });

    // A downgraded recorded path is not an error — it is simply not a hit (§4.2 step 2).
    expect(resolved).toMatchObject({ path: good, version: "v24.3.0", source: "well-known" });
  });

  it("falls back to the platform well-known locations, in order", () => {
    const stateDir = tempStateDir();
    const older = join(stateDir, "v22", "node");
    const newer = join(stateDir, "v24", "node");

    const resolved = resolveNode({
      stateDir,
      env: {},
      wellKnown: [older, newer],
      validate: fakeVersions({ [older]: "v22.11.0", [newer]: "v24.3.0" }),
    });

    expect(resolved.path).toBe(older);
    expect(resolved.source).toBe("well-known");
  });

  it("reports node-missing with the candidates it tried when nothing answers", () => {
    const stateDir = tempStateDir();
    const missing = join(stateDir, "nowhere", "node");
    let err: unknown;
    try {
      resolveNode({ stateDir, env: {}, wellKnown: [missing], validate: fakeVersions({}) });
    } catch (caught) {
      err = caught;
    }

    expect(err).toBeInstanceOf(DaemonStartError);
    expect((err as DaemonStartError).kind).toBe("node-missing");
    expect((err as DaemonStartError).exitCode).toBe(5);
    expect((err as DaemonStartError).message).toContain(missing);
    expect((err as DaemonStartError).hint).toContain("CADRE_NODE");
  });

  // process.execPath is deliberately not a candidate (the desktop app resolves Node in Rust first),
  // but failing while demonstrably running a supported Node is a dead end without this.
  it("names the interpreter it is running on when the search finds nothing", () => {
    const stateDir = tempStateDir();
    let err: unknown;
    try {
      resolveNode({ stateDir, env: {}, wellKnown: [], validate: fakeVersions({}) });
    } catch (caught) {
      err = caught;
    }

    expect((err as DaemonStartError).hint).toContain(process.execPath);
    expect((err as DaemonStartError).hint).toContain("CADRE_NODE");
  });

  it("does not suggest the running interpreter when CADRE_NODE was already set", () => {
    const stateDir = tempStateDir();
    const override = join(stateDir, "explicit-node");
    writeFileSync(override, "");
    let err: unknown;
    try {
      resolveNode({ stateDir, env: { CADRE_NODE: override }, wellKnown: [], validate: fakeVersions({}) });
    } catch (caught) {
      err = caught;
    }

    // The user already chose; repeating the suggestion would be noise.
    expect((err as DaemonStartError).hint ?? "").not.toContain(process.execPath);
  });

  it("reports node-too-old when every candidate is below the gate", () => {
    const stateDir = tempStateDir();
    const old = join(stateDir, "old", "node");
    let err: unknown;
    try {
      resolveNode({ stateDir, env: {}, wellKnown: [old], validate: fakeVersions({ [old]: "v20.11.1" }) });
    } catch (caught) {
      err = caught;
    }

    expect((err as DaemonStartError).kind).toBe("node-too-old");
    expect((err as DaemonStartError).message).toContain("v20.11.1");
    expect((err as DaemonStartError).message).toContain(old);
  });
});

describe("resolveEngineEntry (§4.3, §13.1)", () => {
  it("honours CADRE_ENGINE when it points at a real file", () => {
    const stateDir = tempStateDir();
    const entry = join(stateDir, "cadre.js");
    writeFileSync(entry, "// engine\n");

    expect(resolveEngineEntry({ CADRE_ENGINE: entry })).toBe(entry);
  });

  it("reports engine-missing, not a crash, when CADRE_ENGINE points nowhere", () => {
    const missing = join(tempStateDir(), "engine", "cadre.js");
    let err: unknown;
    try {
      resolveEngineEntry({ CADRE_ENGINE: missing });
    } catch (caught) {
      err = caught;
    }

    expect((err as DaemonStartError).kind).toBe("engine-missing");
    expect((err as DaemonStartError).message).toContain(missing);
  });

  it("finds the built engine from a source checkout and names the build command if absent", () => {
    // Running from `src/` under vitest, the dev engine path is `<pkg>/dist/bin.js` (§13.1).
    try {
      const entry = resolveEngineEntry({});
      expect(entry.replace(/\\/g, "/")).toMatch(/packages\/cli\/(dist\/bin\.js|dist-engine\/cadre\.js)$/);
    } catch (err) {
      expect((err as DaemonStartError).kind).toBe("engine-missing");
      expect((err as DaemonStartError).message).toMatch(/dist[\\/]bin\.js/);
      expect((err as DaemonStartError).hint).toContain("pnpm -r build");
    }
  });
});

describe("resolveEngineCommand (§4.3 — the single seam)", () => {
  it("builds `node <engine> up` with the state dir and origin in the environment", () => {
    const stateDir = tempStateDir();
    const entry = join(stateDir, "cadre.js");
    writeFileSync(entry, "// engine\n");

    const cmd = resolveEngineCommand("up", {
      stateDir,
      port: 7999,
      mirror: false,
      startedBy: "app",
      env: { CADRE_ENGINE: entry, CADRE_NODE: process.execPath },
    });

    expect(cmd.exe).toBe(process.execPath);
    expect(cmd.args).toEqual([entry, "up", "--port", "7999", "--no-mirror"]);
    expect(cmd.env).toMatchObject({ CADRE_CONFIG_DIR: stateDir, CADRE_STARTED_BY: "app" });
  });

  it("omits --port and --no-mirror when they are not asked for", () => {
    const stateDir = tempStateDir();
    const entry = join(stateDir, "cadre.js");
    writeFileSync(entry, "// engine\n");

    const cmd = resolveEngineCommand("up", {
      stateDir,
      env: { CADRE_ENGINE: entry, CADRE_NODE: process.execPath },
    });

    expect(cmd.args).toEqual([entry, "up"]);
    expect(cmd.env.CADRE_STARTED_BY).toBe("cli");
  });

  /** §11: a Windows Scheduled Task carries no environment, so the state dir must reach argv too. */
  it("puts the state dir on argv when asked, and leaves the spawn path's argv alone", () => {
    const stateDir = tempStateDir();
    const entry = join(stateDir, "cadre.js");
    writeFileSync(entry, "// engine\n");
    const env = { CADRE_ENGINE: entry, CADRE_NODE: process.execPath };

    expect(resolveEngineCommand("up", { stateDir, port: 7878, stateDirArg: true, env }).args)
      .toEqual([entry, "up", "--port", "7878", "--state-dir", stateDir]);
    expect(resolveEngineCommand("up", { stateDir, port: 7878, env }).args)
      .toEqual([entry, "up", "--port", "7878"]);
  });

  /** §11: the Windows login task runs the starter, so the daemon it leaves behind is windowless. */
  it("builds the starter's argv for `daemon-start`, with --wait only in that mode", () => {
    const stateDir = tempStateDir();
    const entry = join(stateDir, "cadre.js");
    writeFileSync(entry, "// engine\n");
    const env = { CADRE_ENGINE: entry, CADRE_NODE: process.execPath };

    expect(resolveEngineCommand("daemon-start", { stateDir, port: 7878, stateDirArg: true, waitMs: 3_000, mirror: false, env }).args)
      .toEqual([entry, "daemon", "start", "--port", "7878", "--state-dir", stateDir, "--wait", "3000", "--no-mirror"]);
    expect(resolveEngineCommand("up", { stateDir, port: 7878, waitMs: 3_000, env }).args)
      .toEqual([entry, "up", "--port", "7878"]);
  });

  it("surfaces the runtime failure rather than a half-built command", () => {
    const stateDir = tempStateDir();
    const entry = join(stateDir, "cadre.js");
    writeFileSync(entry, "// engine\n");
    let err: unknown;
    try {
      resolveEngineCommand("up", { stateDir, env: { CADRE_ENGINE: entry, PATH: "" }, wellKnown: [] });
    } catch (caught) {
      err = caught;
    }

    expect((err as DaemonStartError).kind).toBe("node-missing");
  });
});

describe("runtime.json", () => {
  it("ignores an unparseable record instead of throwing", () => {
    const stateDir = tempStateDir();
    writeFileSync(runtimePath(stateDir), "{not json");
    expect(readRuntimeRecord(stateDir)).toBeNull();

    const resolved = resolveNode({ stateDir, env: { PATH: dirname(process.execPath) }, wellKnown: [] });
    expect(resolved.path).toBe(process.execPath);
    expect(JSON.parse(readFileSync(runtimePath(stateDir), "utf8")).path).toBe(process.execPath);
  });
});
