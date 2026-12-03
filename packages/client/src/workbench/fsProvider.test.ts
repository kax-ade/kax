import { describe, it, expect, beforeEach } from "vitest";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  FileChangeType,
  FileOperationResult,
  FileSystemProviderCapabilities,
  FileSystemProviderErrorCode,
  FileType,
  type IFileChange,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files";

import { DaemonUnavailableError, FsRequestError, type DirEntry, type FileSystem } from "../fs/types.js";
import {
  CADRE_SCHEME,
  CadreFileSystemProvider,
  MachineFileSystemRegistry,
  detectWindows,
  fromCadreUri,
  fromUriPath,
  toAuthority,
  toCadreUri,
  toProviderError,
  toUriPath,
  type MachineResolver,
  type MutatingFileSystem,
} from "./fsProvider.js";

// ---------------------------------------------------------------------------
// A fake seam. Node-shaped errors on purpose: `code: "ENOENT"` plus the message
// Node produces, so the error mapping is exercised the way local.ts will throw.
// ---------------------------------------------------------------------------

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), { code: "ENOENT" });
}
function eexist(path: string): Error {
  return Object.assign(new Error(`EEXIST: file already exists, mkdir '${path}'`), { code: "EEXIST" });
}

class FakeFs implements MutatingFileSystem {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();

  constructor(dirs: string[] = [], files: Record<string, string> = {}) {
    for (const d of dirs) this.dirs.add(d);
    for (const [p, c] of Object.entries(files)) this.files.set(p, c);
  }

  private children(dir: string): DirEntry[] {
    const prefix = dir.endsWith("/") ? dir : dir + "/";
    const seen = new Map<string, DirEntry>();
    for (const [path, isDir] of [
      ...[...this.files.keys()].map((p) => [p, false] as const),
      ...[...this.dirs].map((p) => [p, true] as const),
    ]) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (!rest) continue;
      const name = rest.split("/")[0];
      const child = prefix + name;
      seen.set(name, { name, path: child, isDir: rest.includes("/") ? true : isDir });
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async readDir(path: string): Promise<DirEntry[]> {
    if (!this.dirs.has(path)) throw enoent(path);
    return this.children(path);
  }
  async readFile(path: string): Promise<string> {
    const c = this.files.get(path);
    if (c === undefined) throw enoent(path);
    return c;
  }
  async writeFile(path: string, contents: string): Promise<void> {
    this.files.set(path, contents);
  }
  async stat(path: string): Promise<{ size: number; isDir: boolean }> {
    if (this.dirs.has(path)) return { size: 0, isDir: true };
    const c = this.files.get(path);
    if (c === undefined) throw enoent(path);
    return { size: new TextEncoder().encode(c).length, isDir: false };
  }
  async mkdir(path: string): Promise<void> {
    if (this.dirs.has(path) || this.files.has(path)) throw eexist(path);
    this.dirs.add(path);
  }
  async delete(path: string, opts: { recursive: boolean }): Promise<void> {
    if (this.files.delete(path)) return;
    if (!this.dirs.has(path)) throw enoent(path);
    this.dirs.delete(path);
    if (opts.recursive) {
      const prefix = path + "/";
      for (const p of [...this.files.keys()]) if (p.startsWith(prefix)) this.files.delete(p);
      for (const p of [...this.dirs]) if (p.startsWith(prefix)) this.dirs.delete(p);
    }
  }
  async rename(from: string, to: string, _opts: { overwrite: boolean }): Promise<void> {
    if (this.files.has(from)) {
      this.files.set(to, this.files.get(from)!);
      this.files.delete(from);
      return;
    }
    if (!this.dirs.has(from)) throw enoent(from);
    this.dirs.delete(from);
    this.dirs.add(to);
  }
}

/**
 * A seam with no mkdir/delete/rename.
 *
 * `FileSystem` requires all three now, so this is deliberately a lie to the type
 * system: the point of the test it feeds is that a *JavaScript* object which does
 * not implement them - an older adapter, a hand-written fake - fails with
 * `Unavailable` rather than a TypeError the Explorer renders as nothing.
 */
function readOnlySeam(fs: FakeFs): FileSystem {
  return {
    readDir: fs.readDir.bind(fs),
    readFile: fs.readFile.bind(fs),
    writeFile: fs.writeFile.bind(fs),
    stat: fs.stat.bind(fs),
  } as unknown as FileSystem;
}

const POSIX_ROOT = "/home/u/proj";
const WIN_ROOT = "C:/work/cadre";

function posixFixture() {
  const fs = new FakeFs([POSIX_ROOT, `${POSIX_ROOT}/src`], {
    [`${POSIX_ROOT}/README.md`]: "hello",
    [`${POSIX_ROOT}/src/a.ts`]: "export const a = 1;\n",
  });
  const registry = new MachineFileSystemRegistry();
  registry.register("m-1", { fs, roots: [POSIX_ROOT] });
  const provider = new CadreFileSystemProvider({ resolve: registry.resolve, windows: false });
  return { fs, registry, provider };
}

function winFixture() {
  const fs = new FakeFs([WIN_ROOT, `${WIN_ROOT}/src`], { [`${WIN_ROOT}/src/a.ts`]: "let a = 1;\n" });
  const registry = new MachineFileSystemRegistry();
  registry.register("m-1", { fs, roots: ["C:\\work\\cadre"] });
  const provider = new CadreFileSystemProvider({ resolve: registry.resolve, windows: true });
  return { fs, provider };
}

function codeOf(err: unknown): string | undefined {
  return (err as { code?: string } | undefined)?.code;
}

async function codeFrom(op: Promise<unknown>): Promise<string | undefined> {
  try {
    await op;
  } catch (err) {
    return codeOf(err);
  }
  throw new Error("expected the operation to reject");
}

const WRITE = { create: true, overwrite: true, unlock: false, atomic: false as const };
const DEL = { recursive: false, useTrash: false, atomic: false as const };

// ---------------------------------------------------------------------------

it("announces newly imported files only within authorized roots", async () => {
  const fs = new FakeFs([POSIX_ROOT]);
  const provider = new CadreFileSystemProvider({resolve:()=>({fs, roots:[POSIX_ROOT]}),windows:false});
  const changes: { path:string; type:number }[] = [];
  const listener = provider.onDidChangeFile(events=>changes.push(...events.map(e=>({path:e.resource.path,type:e.type}))));
  await provider.notifyCreated(toCadreUri("m-1", `${POSIX_ROOT}/assets/gear-zero/model.glb`));
  expect(changes).toEqual([{path:`${POSIX_ROOT}/assets/gear-zero/model.glb`,type:FileChangeType.ADDED}]);
  await expect(provider.notifyCreated(toCadreUri("m-1", "/outside"))).rejects.toThrow();
  expect(changes).toHaveLength(1);
  listener.dispose(); provider.dispose();
});

describe("cadre:// URI encoding", () => {
  it("round-trips a POSIX path", () => {
    const uri = toCadreUri("m-1", "/home/u/proj/src/a.ts", { windows: false });
    expect(uri.scheme).toBe(CADRE_SCHEME);
    expect(uri.authority).toBe("m-1");
    expect(uri.path).toBe("/home/u/proj/src/a.ts");
    expect(uri.toString()).toBe("cadre://m-1/home/u/proj/src/a.ts");
    expect(fromCadreUri(uri, { windows: false })).toEqual({
      machineId: "m-1",
      path: "/home/u/proj/src/a.ts",
    });
  });

  it("round-trips a Windows drive path with a lower-case drive in the URI", () => {
    const uri = toCadreUri("m-1", "C:/work/cadre", { windows: true });
    // Lower-case, because URI.toString() lower-cases a drive letter and we need
    // the string form to parse back to the same URI.
    expect(uri.path).toBe("/c:/work/cadre");
    expect(uri.toString()).toBe("cadre://m-1/c%3A/work/cadre");
    expect(URI.parse(uri.toString()).path).toBe(uri.path);
    // ...and comes back upper-cased, which is how session roots are reported.
    expect(fromCadreUri(uri, { windows: true }).path).toBe("C:/work/cadre");
  });

  it("normalizes separators, redundant segments and drive case on the way in", () => {
    for (const input of ["C:\\work\\cadre\\src\\a.ts", "c:/work/cadre/src/a.ts", "C:/work/./cadre//src/a.ts"]) {
      const uri = toCadreUri("m-1", input, { windows: true });
      expect(uri.path).toBe("/c:/work/cadre/src/a.ts");
      expect(fromCadreUri(uri, { windows: true }).path).toBe("C:/work/cadre/src/a.ts");
    }
  });

  it("is idempotent: path -> uri -> path -> uri", () => {
    const once = toCadreUri("m-1", "c:/work/cadre/src/a.ts", { windows: true });
    const back = fromCadreUri(once, { windows: true }).path;
    expect(toCadreUri("m-1", back, { windows: true }).toString()).toBe(once.toString());
    expect(fromCadreUri(toCadreUri("m-1", back, { windows: true }), { windows: true }).path).toBe(back);
  });

  it("resolves .. before it can leave the URI", () => {
    expect(toCadreUri("m-1", "/home/u/proj/../secret", { windows: false }).path).toBe("/home/u/secret");
  });

  it("refuses a drive-relative path instead of promoting it to absolute", () => {
    expect(() => toUriPath("C:work\\x", { windows: true })).toThrow(/absolute/);
    expect(toUriPath("C:", { windows: true })).toBe("/c:/");
  });

  it("refuses UNC paths rather than collapsing the share host", () => {
    expect(() => toUriPath("\\\\server\\share\\x", { windows: true })).toThrow(/UNC/);
    expect(() => toCadreUri("m-1", "//server/share/x", { windows: true })).toThrow(/UNC/);
    expect(() => fromUriPath("//server/share/x")).toThrow(/UNC/);
    expect(() => fromUriPath("//server", { windows: true })).toThrow(/UNC/);
    expect(fromUriPath("//srv/project/file", { windows: false })).toBe("/srv/project/file");
  });

  it("treats /c: as a drive only on Windows", () => {
    expect(fromUriPath("/c:/work", { windows: true })).toBe("C:/work");
    expect(fromUriPath("/c:/work", { windows: false })).toBe("/c:/work");
    expect(() => toUriPath("C:/work", { windows: false })).toThrow(/absolute/);
  });

  it("lower-cases the machine id so toString/parse is exact", () => {
    const uri = toCadreUri("M-1_Ab", "/a", { windows: false });
    expect(uri.authority).toBe("m-1_ab");
    expect(URI.parse(uri.toString()).authority).toBe(uri.authority);
  });

  it("round-trips machine ids and file names needing percent-encoding", () => {
    const uri = toCadreUri("machine one", "/a/b c#d?e/é.txt", { windows: false });
    const parsed = URI.parse(uri.toString());
    expect(parsed.authority).toBe("machine one");
    expect(parsed.path).toBe("/a/b c#d?e/é.txt");
    expect(fromCadreUri(parsed, { windows: false })).toEqual({
      machineId: "machine one",
      path: "/a/b c#d?e/é.txt",
    });
  });

  it("rejects machine ids that cannot be an authority", () => {
    expect(() => toAuthority("")).toThrow(/empty/);
    expect(() => toAuthority("  ")).toThrow(/empty/);
    expect(() => toAuthority("a/b")).toThrow(/must not contain/);
    expect(() => toAuthority("a#b")).toThrow(/must not contain/);
  });

  it("rejects URIs of another scheme or with no authority", () => {
    expect(() => fromCadreUri(URI.parse("file:///a/b"))).toThrow(/not a cadre: URI/);
    expect(() => fromCadreUri(URI.from({ scheme: CADRE_SCHEME, path: "/a" }))).toThrow(/no machine id/);
  });

  it("detectWindows answers for the current platform without throwing", () => {
    expect(typeof detectWindows()).toBe("boolean");
  });
});

/**
 * #33: the path rules belong to the machine that owns the path, and to nothing else.
 *
 * These run under jsdom, whose `navigator` reports no platform and a `jsdom` user agent - i.e. a
 * **posix client**. That is the half that was broken: `toUriPath("C:/work/cadre")` threw
 * `path must be absolute`, the workbench never booted, and every session on a Windows machine was
 * unopenable from Linux or macOS. `withPlatform` then re-runs the same assertions with each
 * platform forced, because "the answer does not depend on the reader" is the actual claim.
 */
describe("path rules come from the machine, not from the client", () => {
  function withPlatform(platform: string, fn: () => void): void {
    const original = Object.getOwnPropertyDescriptor(globalThis.navigator, "platform");
    Object.defineProperty(globalThis.navigator, "platform", { value: platform, configurable: true });
    try {
      fn();
    } finally {
      if (original) Object.defineProperty(globalThis.navigator, "platform", original);
      else Reflect.deleteProperty(globalThis.navigator as unknown as object, "platform");
    }
  }

  const platforms = ["Win32", "Linux x86_64", "MacIntel"];

  it("a client of any platform addresses a Windows machine's path", () => {
    for (const platform of platforms) {
      withPlatform(platform, () => {
        expect(toUriPath("C:/work/cadre", { windows: true })).toBe("/c:/work/cadre");
        expect(toCadreUri("m-1", "C:/work/cadre", { windows: true }).toString())
          .toBe("cadre://m-1/c%3A/work/cadre");
        expect(fromUriPath("/c:/work/cadre", { windows: true })).toBe("C:/work/cadre");
      });
    }
  });

  it("a client of any platform addresses a posix machine's path", () => {
    for (const platform of platforms) {
      withPlatform(platform, () => {
        expect(toUriPath("/home/me/proj", { windows: false })).toBe("/home/me/proj");
        // `/c:` is an ordinary directory on a machine that said it is posix, so its case survives
        // - a Windows client used to upper-case it into a drive letter.
        expect(fromUriPath("/c:/data", { windows: false })).toBe("/c:/data");
      });
    }
  });

  /**
   * The machine that has not said - an older daemon, or a row that has not arrived yet.
   *
   * The rule is stated rather than accidental: the *path* decides, because a drive letter is
   * evidence a POSIX absolute path cannot carry. What it must never be is the reader's platform,
   * which is why the same expectations are run under all three.
   */
  it("falls back to the path's own shape, not to the client's platform", () => {
    for (const platform of platforms) {
      withPlatform(platform, () => {
        expect(toUriPath("C:/work/cadre")).toBe("/c:/work/cadre");
        expect(toUriPath("/home/me/proj")).toBe("/home/me/proj");
        expect(fromUriPath("/c:/work/cadre")).toBe("C:/work/cadre");
        expect(fromUriPath("/home/me/proj")).toBe("/home/me/proj");
        expect(toCadreUri("m-1", "C:/work/cadre").toString()).toBe("cadre://m-1/c%3A/work/cadre");
      });
    }
  });

  /**
   * Routing, not just conversion: a posix client reads a file on a Windows machine.
   *
   * The provider is constructed with `windows: false` - the capability bit a Linux client would
   * really have - while the machine says otherwise, which is exactly the mixed fleet #33 describes.
   */
  it("reads a Windows machine's file from a client whose own rules are posix", async () => {
    const fs = new FakeFs([WIN_ROOT], { [`${WIN_ROOT}/a.ts`]: "let a = 1;\n" });
    const registry = new MachineFileSystemRegistry();
    registry.register("m-win", { fs, roots: [WIN_ROOT], windows: true });
    const provider = new CadreFileSystemProvider({ resolve: registry.resolve, windows: false });

    const resource = toCadreUri("m-win", `${WIN_ROOT}/a.ts`, { windows: true });
    expect(new TextDecoder().decode(await provider.readFile(resource))).toBe("let a = 1;\n");
    // And the machine's folding is the machine's: a differently-cased path is inside the root, so
    // it reaches the seam (which then answers for the file itself) rather than being refused at the
    // boundary the way a posix machine's would be.
    expect(await codeFrom(provider.stat(toCadreUri("m-win", "C:/WORK/cadre/a.ts", { windows: true }))))
      .toBe(FileSystemProviderErrorCode.FileNotFound);
  });

  /**
   * The lossy corner of the URI form, read from the roots instead of from the resource.
   *
   * `toUriPath` spells the Windows path `C:/work` as `/c:/work` - which is also exactly how a POSIX
   * machine's top-level directory named `c:` is spelled. So a provider that inferred from the
   * *resource* would call both "windows", convert this machine's `/c:/repo/a.ts` to `C:/repo/a.ts`,
   * and match it against no root at all: every file under that root refused. The machine's own
   * roots are in filesystem form - the form registration inferred from - so reading them keeps the
   * two ends of the round trip agreeing.
   */
  it("reads an unadvertised machine's rules from its roots, not from the ambiguous URI", async () => {
    const fs = new FakeFs(["/c:/repo"], { "/c:/repo/a.ts": "posix\n" });
    const registry = new MachineFileSystemRegistry();
    // No `windows` on the machine: an older daemon, or a row that has not arrived.
    registry.register("m-quiet", { fs, roots: ["/c:/repo"] });
    const provider = new CadreFileSystemProvider({ resolve: registry.resolve, windows: false });

    const resource = toCadreUri("m-quiet", "/c:/repo/a.ts", { windows: false });
    expect(new TextDecoder().decode(await provider.readFile(resource))).toBe("posix\n");
  });

  /**
   * The other direction, and the reason it is not merely cosmetic.
   *
   * A Windows client must not fold a posix machine's paths: folding would let `/srv/Root/secret`
   * pass a root check for `/srv/root`, which is a boundary failure rather than a display one.
   */
  it("refuses a case-folded escape on a posix machine even from a Windows client", async () => {
    const fs = new FakeFs(["/srv/root"], { "/srv/Root/secret": "s" });
    const registry = new MachineFileSystemRegistry();
    registry.register("m-posix", { fs, roots: ["/srv/root"], windows: false });
    const provider = new CadreFileSystemProvider({ resolve: registry.resolve, windows: true });

    expect(await codeFrom(provider.stat(toCadreUri("m-posix", "/srv/Root/secret", { windows: false }))))
      .toBe(FileSystemProviderErrorCode.NoPermissions);
  });
});

describe("MachineFileSystemRegistry", () => {
  it("resolves case-insensitively and refuses colliding ids", () => {
    const registry = new MachineFileSystemRegistry();
    const machine = { fs: new FakeFs(), roots: ["/r"] };
    const handle = registry.register("M-1", machine);
    expect(registry.resolve("m-1")).toBe(machine);
    expect(registry.resolve("M-1")).toBe(machine);
    expect(() => registry.register("m-1", { fs: new FakeFs(), roots: ["/r"] })).toThrow(/collide/);
    handle.dispose();
    expect(registry.resolve("m-1")).toBeUndefined();
    // Freed, so the previously colliding id may now register.
    expect(() => registry.register("m-1", { fs: new FakeFs(), roots: ["/r"] })).not.toThrow();
  });
});

describe("CadreFileSystemProvider - capabilities and watch", () => {
  it("declares FileReadWrite, and PathCaseSensitive only off Windows", () => {
    const { provider } = posixFixture();
    expect(provider.capabilities & FileSystemProviderCapabilities.FileReadWrite).toBeTruthy();
    expect(provider.capabilities & FileSystemProviderCapabilities.PathCaseSensitive).toBeTruthy();
    expect(winFixture().provider.capabilities & FileSystemProviderCapabilities.PathCaseSensitive).toBe(0);
  });

  it("watch() is an inert disposable (documented limitation: no external-write events)", () => {
    const { provider } = posixFixture();
    const handle = provider.watch();
    expect(() => handle.dispose()).not.toThrow();
  });
});

describe("CadreFileSystemProvider - reads and writes", () => {
  let ctx: ReturnType<typeof posixFixture>;
  const uri = (p: string) => toCadreUri("m-1", p, { windows: false });

  beforeEach(() => {
    ctx = posixFixture();
  });

  it("stats files and directories", async () => {
    expect(await ctx.provider.stat(uri(`${POSIX_ROOT}/README.md`))).toEqual({
      type: FileType.File,
      size: 5,
      mtime: 0,
      ctime: 0,
    });
    expect((await ctx.provider.stat(uri(POSIX_ROOT))).type).toBe(FileType.Directory);
  });

  it("lists a directory", async () => {
    expect(await ctx.provider.readdir(uri(POSIX_ROOT))).toEqual([
      ["README.md", FileType.File],
      ["src", FileType.Directory],
    ]);
  });

  it("reads and writes UTF-8 bytes", async () => {
    expect(new TextDecoder().decode(await ctx.provider.readFile(uri(`${POSIX_ROOT}/README.md`)))).toBe("hello");
    await ctx.provider.writeFile(uri(`${POSIX_ROOT}/u.txt`), new TextEncoder().encode("héllo ✓"), WRITE);
    expect(ctx.fs.files.get(`${POSIX_ROOT}/u.txt`)).toBe("héllo ✓");
    expect(new TextDecoder().decode(await ctx.provider.readFile(uri(`${POSIX_ROOT}/u.txt`)))).toBe("héllo ✓");
  });

  /**
   * The binary read a markdown preview needs to draw a PNG.
   *
   * The fake's `readFileBytes` returns bytes the text `readFile` would refuse, so a provider that
   * still went through the text path fails here rather than merely being slower - which is what
   * makes this about the seam being *preferred*, not about a PNG happening to be valid UTF-8.
   */
  it("prefers the byte read when the seam offers one", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]);
    const resolve: MachineResolver = () => ({
      fs: {
        readDir: async () => [],
        readFile: async () => {
          throw new Error("EILSEQ: text-only");
        },
        readFileBytes: async () => png,
        writeFile: async () => {},
        stat: async () => ({ size: png.byteLength, isDir: false }),
      } as unknown as FileSystem,
      roots: [POSIX_ROOT],
    });
    const provider = new CadreFileSystemProvider({ resolve, windows: false });
    expect(await provider.readFile(uri(`${POSIX_ROOT}/logo.png`))).toEqual(png);
  });

  /** A seam without the byte read keeps the old behaviour, refusal included. */
  it("falls back to the text read, and to its refusal, when the seam has no byte read", async () => {
    const resolve: MachineResolver = () => ({
      fs: {
        readDir: async () => [],
        readFile: async () => {
          throw Object.assign(new Error("EILSEQ: not valid UTF-8"), { code: "EILSEQ" });
        },
        writeFile: async () => {},
        stat: async () => ({ size: 4, isDir: false }),
      } as unknown as FileSystem,
      roots: [POSIX_ROOT],
    });
    const provider = new CadreFileSystemProvider({ resolve, windows: false });
    await expect(provider.readFile(uri(`${POSIX_ROOT}/logo.png`))).rejects.toThrow(/EILSEQ/);
  });

  it("refuses to write bytes that are not UTF-8 rather than mangling them", async () => {
    const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
    expect(await codeFrom(ctx.provider.writeFile(uri(`${POSIX_ROOT}/bin`), binary, WRITE))).toBe(
      FileSystemProviderErrorCode.Unknown,
    );
    expect(ctx.fs.files.has(`${POSIX_ROOT}/bin`)).toBe(false);
  });

  it("honours create: false and overwrite: false", async () => {
    expect(
      await codeFrom(
        ctx.provider.writeFile(uri(`${POSIX_ROOT}/new.txt`), new Uint8Array(), { ...WRITE, create: false }),
      ),
    ).toBe(FileSystemProviderErrorCode.FileNotFound);
    expect(
      await codeFrom(
        ctx.provider.writeFile(uri(`${POSIX_ROOT}/README.md`), new Uint8Array(), { ...WRITE, overwrite: false }),
      ),
    ).toBe(FileSystemProviderErrorCode.FileExists);
    expect(
      await codeFrom(ctx.provider.writeFile(uri(`${POSIX_ROOT}/src`), new Uint8Array(), WRITE)),
    ).toBe(FileSystemProviderErrorCode.FileIsADirectory);
  });

  it("deletes recursively only when asked", async () => {
    expect(await codeFrom(ctx.provider.delete(uri(`${POSIX_ROOT}/src`), DEL))).toBe(
      FileSystemProviderErrorCode.Unknown,
    );
    await ctx.provider.delete(uri(`${POSIX_ROOT}/src`), { ...DEL, recursive: true });
    expect(ctx.fs.dirs.has(`${POSIX_ROOT}/src`)).toBe(false);
    expect(ctx.fs.files.has(`${POSIX_ROOT}/src/a.ts`)).toBe(false);
    expect(await codeFrom(ctx.provider.delete(uri(`${POSIX_ROOT}/gone`), DEL))).toBe(
      FileSystemProviderErrorCode.FileNotFound,
    );
  });

  it("renames, and refuses to clobber without overwrite", async () => {
    expect(
      await codeFrom(
        ctx.provider.rename(uri(`${POSIX_ROOT}/README.md`), uri(`${POSIX_ROOT}/src/a.ts`), { overwrite: false }),
      ),
    ).toBe(FileSystemProviderErrorCode.FileExists);
    await ctx.provider.rename(uri(`${POSIX_ROOT}/README.md`), uri(`${POSIX_ROOT}/DOC.md`), { overwrite: false });
    expect(ctx.fs.files.get(`${POSIX_ROOT}/DOC.md`)).toBe("hello");
    expect(
      await codeFrom(
        ctx.provider.rename(uri(`${POSIX_ROOT}/gone`), uri(`${POSIX_ROOT}/x`), { overwrite: true }),
      ),
    ).toBe(FileSystemProviderErrorCode.FileNotFound);
  });

  it("refuses a cross-machine rename", async () => {
    ctx.registry.register("m-2", { fs: new FakeFs([POSIX_ROOT]), roots: [POSIX_ROOT] });
    expect(
      await codeFrom(
        ctx.provider.rename(
          toCadreUri("m-1", `${POSIX_ROOT}/README.md`, { windows: false }),
          toCadreUri("m-2", `${POSIX_ROOT}/README.md`, { windows: false }),
          { overwrite: true },
        ),
      ),
    ).toBe(FileSystemProviderErrorCode.Unavailable);
  });

  it("creates directories", async () => {
    await ctx.provider.mkdir(uri(`${POSIX_ROOT}/out`));
    expect(ctx.fs.dirs.has(`${POSIX_ROOT}/out`)).toBe(true);
    expect(await codeFrom(ctx.provider.mkdir(uri(`${POSIX_ROOT}/out`)))).toBe(
      FileSystemProviderErrorCode.FileExists,
    );
  });
});

describe("CadreFileSystemProvider - change events for our own writes", () => {
  let ctx: ReturnType<typeof posixFixture>;
  let seen: IFileChange[];
  const uri = (p: string) => toCadreUri("m-1", p, { windows: false });

  beforeEach(() => {
    ctx = posixFixture();
    seen = [];
    ctx.provider.onDidChangeFile((changes) => seen.push(...changes));
  });

  it("fires ADDED for a new file and UPDATED for an existing one", async () => {
    await ctx.provider.writeFile(uri(`${POSIX_ROOT}/new.txt`), new TextEncoder().encode("a"), WRITE);
    expect(seen).toEqual([
      { type: FileChangeType.ADDED, resource: uri(`${POSIX_ROOT}/new.txt`) },
    ]);
    seen = [];
    await ctx.provider.writeFile(uri(`${POSIX_ROOT}/new.txt`), new TextEncoder().encode("b"), WRITE);
    expect(seen.map((c) => c.type)).toEqual([FileChangeType.UPDATED]);
  });

  it("fires ADDED for mkdir and DELETED for delete", async () => {
    await ctx.provider.mkdir(uri(`${POSIX_ROOT}/out`));
    expect(seen.map((c) => [c.type, c.resource.toString()])).toEqual([
      [FileChangeType.ADDED, uri(`${POSIX_ROOT}/out`).toString()],
    ]);
    seen = [];
    await ctx.provider.delete(uri(`${POSIX_ROOT}/README.md`), DEL);
    expect(seen.map((c) => [c.type, c.resource.toString()])).toEqual([
      [FileChangeType.DELETED, uri(`${POSIX_ROOT}/README.md`).toString()],
    ]);
  });

  it("fires DELETED + ADDED for a rename, in one batch", async () => {
    const batches: (readonly IFileChange[])[] = [];
    ctx.provider.onDidChangeFile((c) => batches.push(c));
    await ctx.provider.rename(uri(`${POSIX_ROOT}/README.md`), uri(`${POSIX_ROOT}/DOC.md`), { overwrite: false });
    expect(batches).toHaveLength(1);
    expect(batches[0].map((c) => [c.type, c.resource.path])).toEqual([
      [FileChangeType.DELETED, `${POSIX_ROOT}/README.md`],
      [FileChangeType.ADDED, `${POSIX_ROOT}/DOC.md`],
    ]);
  });

  it("fires UPDATED for the target of an overwriting rename", async () => {
    await ctx.provider.rename(uri(`${POSIX_ROOT}/src/a.ts`), uri(`${POSIX_ROOT}/README.md`), { overwrite: true });
    expect(seen.map((c) => c.type)).toEqual([FileChangeType.DELETED, FileChangeType.UPDATED]);
  });

  it("fires nothing when the operation fails", async () => {
    await codeFrom(ctx.provider.writeFile(uri("/etc/passwd"), new Uint8Array(), WRITE));
    await codeFrom(ctx.provider.delete(uri(`${POSIX_ROOT}/gone`), DEL));
    expect(seen).toEqual([]);
  });
});

describe("CadreFileSystemProvider - path safety", () => {
  const uri = (p: string) => URI.from({ scheme: CADRE_SCHEME, authority: "m-1", path: p });

  it("refuses a .. escape out of the root with NoPermissions", async () => {
    const { provider } = posixFixture();
    // The .. is resolved by normalization, so what actually gets refused is the
    // resulting path being outside every root.
    expect(await codeFrom(provider.readFile(uri(`${POSIX_ROOT}/../../etc/passwd`)))).toBe(
      FileSystemProviderErrorCode.NoPermissions,
    );
    expect(await codeFrom(provider.readdir(uri("/home/u")))).toBe(FileSystemProviderErrorCode.NoPermissions);
    expect(await codeFrom(provider.stat(uri("/home/u/projX")))).toBe(
      FileSystemProviderErrorCode.NoPermissions,
    );
  });

  it("refuses everything when a machine exposes no root", async () => {
    const resolve: MachineResolver = () => ({ fs: new FakeFs([POSIX_ROOT]), roots: [] });
    const provider = new CadreFileSystemProvider({ resolve, windows: false });
    expect(await codeFrom(provider.stat(uri(POSIX_ROOT)))).toBe(FileSystemProviderErrorCode.NoPermissions);
  });

  it("does not treat an empty root string as 'everything'", async () => {
    const resolve: MachineResolver = () => ({ fs: new FakeFs([POSIX_ROOT]), roots: [""] });
    const provider = new CadreFileSystemProvider({ resolve, windows: false });
    expect(await codeFrom(provider.stat(uri(POSIX_ROOT)))).toBe(FileSystemProviderErrorCode.NoPermissions);
  });

  it("does not confuse a sibling root with a prefix match", async () => {
    const { provider } = posixFixture();
    expect(await codeFrom(provider.stat(uri(`${POSIX_ROOT}2/a.ts`)))).toBe(
      FileSystemProviderErrorCode.NoPermissions,
    );
  });
});

describe("CadreFileSystemProvider - Windows", () => {
  const uri = (p: string) => URI.from({ scheme: CADRE_SCHEME, authority: "m-1", path: p });

  it("reads through a lower-case drive URI against an upper-case, backslashed root", async () => {
    const { provider } = winFixture();
    expect(new TextDecoder().decode(await provider.readFile(uri("/c:/work/cadre/src/a.ts")))).toBe("let a = 1;\n");
    expect(await provider.readdir(uri("/c:/work/cadre"))).toEqual([["src", FileType.Directory]]);
  });

  it("compares the root case-insensitively on Windows and not elsewhere", async () => {
    const { provider } = winFixture();
    // A differently-cased path is inside the root on Windows, so the boundary
    // check passes and the request reaches the seam - which answers FileNotFound
    // here only because the fake is a case-sensitive Map. (Note the real local
    // seam re-checks the root case-sensitively; see fsProvider.ts.)
    expect(await codeFrom(provider.stat(uri("/c:/WORK/Cadre/src/a.ts")))).toBe(
      FileSystemProviderErrorCode.FileNotFound,
    );

    const posix = new CadreFileSystemProvider({
      resolve: () => ({ fs: new FakeFs([POSIX_ROOT]), roots: [POSIX_ROOT] }),
      windows: false,
    });
    expect(await codeFrom(posix.stat(uri("/HOME/U/PROJ")))).toBe(FileSystemProviderErrorCode.NoPermissions);
  });

  it("refuses a Windows .. escape", async () => {
    const { provider } = winFixture();
    expect(await codeFrom(provider.stat(uri("/c:/work/cadre/../secrets/k.pem")))).toBe(
      FileSystemProviderErrorCode.NoPermissions,
    );
  });

  it("takes path semantics from the machine, not the UI host", async () => {
    // A Windows client driving a Linux host must not fold case, or /srv/root/x
    // slips past a root of /srv/Root.
    const linux = new FakeFs(["/srv/Root"], { "/srv/Root/a.ts": "a" });
    const provider = new CadreFileSystemProvider({
      resolve: () => ({ fs: linux, roots: ["/srv/Root"], windows: false }),
      windows: true, // the UI host
    });
    expect(await codeFrom(provider.stat(uri("/srv/root/secret")))).toBe(
      FileSystemProviderErrorCode.NoPermissions,
    );
    expect((await provider.stat(uri("/srv/Root/a.ts"))).type).toBe(FileType.File);
  });

  it("allows a case-only rename on a case-insensitive machine", async () => {
    // The seam's stat resolves the new name to the existing file, and VS Code
    // deliberately does not pre-empt that case, so the provider must not either.
    const fs = new FakeFs([WIN_ROOT], { [`${WIN_ROOT}/foo.ts`]: "x" });
    const caseInsensitive: MutatingFileSystem = {
      ...fs,
      readDir: (p) => fs.readDir(p),
      readFile: (p) => fs.readFile(p),
      writeFile: (p, c) => fs.writeFile(p, c),
      mkdir: (p) => fs.mkdir(p),
      delete: (p, o) => fs.delete(p, o),
      rename: (f, t, o) => fs.rename(f, t, o),
      // Case-insensitive lookup, like a real NTFS volume.
      stat: async (p) => {
        const hit = [...fs.files.keys(), ...fs.dirs].find((k) => k.toLowerCase() === p.toLowerCase());
        if (!hit) throw new Error("ENOENT: no such file or directory");
        return fs.stat(hit);
      },
    };
    const provider = new CadreFileSystemProvider({
      resolve: () => ({ fs: caseInsensitive, roots: [WIN_ROOT] }),
      windows: true,
    });
    await provider.rename(uri("/c:/work/cadre/foo.ts"), uri("/c:/work/cadre/Foo.ts"), { overwrite: false });
    expect([...fs.files.keys()]).toContain(`${WIN_ROOT}/Foo.ts`);
  });

  it("passes an upper-case drive path to the seam", async () => {
    const { fs, provider } = winFixture();
    await provider.writeFile(uri("/c:/work/cadre/x.txt"), new TextEncoder().encode("v"), WRITE);
    expect([...fs.files.keys()]).toContain("C:/work/cadre/x.txt");
  });
});

describe("CadreFileSystemProvider - routing failures", () => {
  const uri = (auth: string, p: string) => URI.from({ scheme: CADRE_SCHEME, authority: auth, path: p });

  it("maps an unknown authority to Unavailable", async () => {
    const { provider } = posixFixture();
    expect(await codeFrom(provider.stat(uri("m-9", POSIX_ROOT)))).toBe(FileSystemProviderErrorCode.Unavailable);
  });

  it("maps a missing authority to Unavailable instead of crashing", async () => {
    const { provider } = posixFixture();
    expect(await codeFrom(provider.stat(URI.from({ scheme: CADRE_SCHEME, path: POSIX_ROOT })))).toBe(
      FileSystemProviderErrorCode.Unavailable,
    );
  });

  it("maps an unreachable daemon (DaemonUnavailableError) to Unavailable", async () => {
    const provider = new CadreFileSystemProvider({
      resolve: () => {
        throw new DaemonUnavailableError('not connected to machine "m-remote"');
      },
      windows: false,
    });
    expect(await codeFrom(provider.stat(uri("m-remote", POSIX_ROOT)))).toBe(
      FileSystemProviderErrorCode.Unavailable,
    );
  });

  it("reports reading a directory as FileIsADirectory even when the OS says access denied", async () => {
    const fs = new FakeFs([POSIX_ROOT, `${POSIX_ROOT}/src`]);
    const provider = new CadreFileSystemProvider({
      resolve: () => ({
        fs: {
          ...fs,
          mkdir: (p: string) => fs.mkdir(p),
          delete: (p: string, o: { recursive: boolean }) => fs.delete(p, o),
          rename: (f: string, t: string, o: { overwrite: boolean }) => fs.rename(f, t, o),
          readDir: (p: string) => fs.readDir(p),
          writeFile: (p: string, c: string) => fs.writeFile(p, c),
          stat: (p: string) => fs.stat(p),
          // What Windows actually reports when opening a directory as a file.
          readFile: async () => {
            throw new Error("Access is denied. (os error 5)");
          },
        },
        roots: [POSIX_ROOT],
      }),
      windows: true,
    });
    expect(await codeFrom(provider.readFile(uri("m-1", `${POSIX_ROOT}/src`)))).toBe(
      FileSystemProviderErrorCode.FileIsADirectory,
    );
  });

  it("resolves the machine once for a rename, so both ends share a filesystem", async () => {
    const a = new FakeFs([POSIX_ROOT], { [`${POSIX_ROOT}/a.txt`]: "x" });
    const b = new FakeFs(["/other"], {});
    let call = 0;
    const provider = new CadreFileSystemProvider({
      // A resolver whose answer changes between awaits; the second answer must
      // not be used to authorize a path against the first filesystem.
      resolve: () => (call++ === 0 ? { fs: a, roots: [POSIX_ROOT] } : { fs: b, roots: ["/other"] }),
      windows: false,
    });
    await provider.rename(
      uri("m-1", `${POSIX_ROOT}/a.txt`),
      uri("m-1", `${POSIX_ROOT}/b.txt`),
      { overwrite: false },
    );
    expect(call).toBe(1);
    expect([...a.files.keys()]).toEqual([`${POSIX_ROOT}/b.txt`]);
    expect(b.files.size).toBe(0);
  });

  it("maps a seam with no mutation support to Unavailable", async () => {
    const fs = new FakeFs([POSIX_ROOT], { [`${POSIX_ROOT}/a.txt`]: "x" });
    const provider = new CadreFileSystemProvider({
      resolve: () => ({ fs: readOnlySeam(fs), roots: [POSIX_ROOT] }),
      windows: false,
    });
    const u = uri("m-1", `${POSIX_ROOT}/a.txt`);
    expect(await codeFrom(provider.mkdir(uri("m-1", `${POSIX_ROOT}/d`)))).toBe(
      FileSystemProviderErrorCode.Unavailable,
    );
    expect(await codeFrom(provider.delete(u, DEL))).toBe(FileSystemProviderErrorCode.Unavailable);
    expect(await codeFrom(provider.rename(u, uri("m-1", `${POSIX_ROOT}/b.txt`), { overwrite: true }))).toBe(
      FileSystemProviderErrorCode.Unavailable,
    );
    // Reads and writes still work - only the missing operations fail.
    expect(new TextDecoder().decode(await provider.readFile(u))).toBe("x");
  });
});

describe("toProviderError", () => {
  const cases: [string, unknown, FileSystemProviderErrorCode][] = [
    ["node ENOENT", Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }), FileSystemProviderErrorCode.FileNotFound],
    ["posix wording", new Error("No such file or directory (os error 2)"), FileSystemProviderErrorCode.FileNotFound],
    ["windows wording", new Error("The system cannot find the file specified. (os error 2)"), FileSystemProviderErrorCode.FileNotFound],
    ["node EEXIST", Object.assign(new Error("EEXIST"), { code: "EEXIST" }), FileSystemProviderErrorCode.FileExists],
    ["exists wording", new Error("File exists (os error 17)"), FileSystemProviderErrorCode.FileExists],
    ["node EACCES", Object.assign(new Error("EACCES"), { code: "EACCES" }), FileSystemProviderErrorCode.NoPermissions],
    ["node EPERM", Object.assign(new Error("EPERM"), { code: "EPERM" }), FileSystemProviderErrorCode.NoPermissions],
    ["permission wording", new Error("Permission denied (os error 13)"), FileSystemProviderErrorCode.NoPermissions],
    ["windows access wording", new Error("Access is denied. (os error 5)"), FileSystemProviderErrorCode.NoPermissions],
    ["node ENOTDIR", Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" }), FileSystemProviderErrorCode.FileNotADirectory],
    ["node EISDIR", Object.assign(new Error("EISDIR"), { code: "EISDIR" }), FileSystemProviderErrorCode.FileIsADirectory],
    ["no daemon", new DaemonUnavailableError("not connected"), FileSystemProviderErrorCode.Unavailable],
    // The daemon's own errno, carried on `code`, is what the mapping keys on - never re-guessed
    // from the sentence. A refusal is EACCES and must not read as "missing".
    ["daemon ENOENT", new FsRequestError("ENOENT: no such file or directory, stat '/x'", { code: "ENOENT", path: "/x" }), FileSystemProviderErrorCode.FileNotFound],
    ["daemon denial", new FsRequestError("path is outside every granted root", { code: "EACCES", denied: "outside-roots", path: "/x" }), FileSystemProviderErrorCode.NoPermissions],
    ["unrecognized", new Error("the daemon exploded"), FileSystemProviderErrorCode.Unknown],
    ["not an Error", "a string", FileSystemProviderErrorCode.Unknown],
  ];

  for (const [name, input, expected] of cases) {
    it(`maps ${name} to ${expected}`, () => {
      expect(codeOf(toProviderError(input, { windows: false }))).toBe(expected);
    });
  }

  it("does not let a path segment inside the message pick the code", () => {
    // The strongest signal wins: err.code, then the message prefix, then the
    // platform errno, and only then loose phrases.
    const err = Object.assign(new Error("EACCES: permission denied, open '/x/enoent/cache'"), {
      code: "EACCES",
    });
    expect(codeOf(toProviderError(err, { windows: false }))).toBe(FileSystemProviderErrorCode.NoPermissions);
    expect(
      codeOf(toProviderError(new Error("EACCES: permission denied, open '/x/enoent/c'"), { windows: false })),
    ).toBe(FileSystemProviderErrorCode.NoPermissions);
  });

  it("maps the quota, size and lock codes the provider API defines", () => {
    const map: [string, FileSystemProviderErrorCode][] = [
      ["ENOSPC", FileSystemProviderErrorCode.FileExceedsStorageQuota],
      ["EDQUOT", FileSystemProviderErrorCode.FileExceedsStorageQuota],
      ["EFBIG", FileSystemProviderErrorCode.FileTooLarge],
      ["EBUSY", FileSystemProviderErrorCode.FileWriteLocked],
      ["EROFS", FileSystemProviderErrorCode.NoPermissions],
    ];
    for (const [code, expected] of map) {
      expect(codeOf(toProviderError(Object.assign(new Error(code), { code }), { windows: false }))).toBe(
        expected,
      );
    }
    expect(
      codeOf(toProviderError(new Error("The process cannot access the file because it is being used by another process. (os error 32)"), { windows: true })),
    ).toBe(FileSystemProviderErrorCode.FileWriteLocked);
  });

  it("does not mistake a bare .code for an already-translated error", () => {
    // A Node error carries code: "ENOENT"; only VS Code's own marker counts as
    // "already translated".
    const err = Object.assign(new Error("boom"), { code: "EntryNotFound" });
    expect(codeOf(toProviderError(err, { windows: false }))).toBe(FileSystemProviderErrorCode.Unknown);
  });

  it("reads os error numbers per platform", () => {
    // 5 is ACCESS_DENIED on Windows; on POSIX it is EIO and must not be mistaken
    // for a permission problem.
    expect(codeOf(toProviderError(new Error("os error 5"), { windows: true }))).toBe(
      FileSystemProviderErrorCode.NoPermissions,
    );
    expect(codeOf(toProviderError(new Error("os error 5"), { windows: false }))).toBe(
      FileSystemProviderErrorCode.Unknown,
    );
    expect(codeOf(toProviderError(new Error("os error 183"), { windows: true }))).toBe(
      FileSystemProviderErrorCode.FileExists,
    );
  });

  /**
   * A caller that does not know the machine trusts only the numbers that agree on both platforms.
   *
   * The rejected alternatives are instructive. Falling back to `navigator.platform` is the reader's
   * OS answering a question about the writer's - the #33 assumption. Taking the *union* of the two
   * tables looks safe (no number appears in two rules) but is not: the columns list the numbers we
   * recognise, not the ones that exist, so POSIX 5 (EIO) would come back as Win32 ACCESS_DENIED.
   */
  it("reads an os error only where both platforms agree, when nobody said which machine it is", () => {
    // 2 is "not found" on both, so it is answerable with no platform at all.
    expect(codeOf(toProviderError(new Error("os error 2")))).toBe(FileSystemProviderErrorCode.FileNotFound);
    // 5, 17 and 183 each mean different things per platform: unknown, not a confident wrong answer.
    expect(codeOf(toProviderError(new Error("os error 5")))).toBe(FileSystemProviderErrorCode.Unknown);
    expect(codeOf(toProviderError(new Error("os error 17")))).toBe(FileSystemProviderErrorCode.Unknown);
    expect(codeOf(toProviderError(new Error("os error 183")))).toBe(FileSystemProviderErrorCode.Unknown);
    // ...and the wording, which is what these messages usually carry, still resolves either way.
    expect(codeOf(toProviderError(new Error("Access is denied. (os error 5)"))))
      .toBe(FileSystemProviderErrorCode.NoPermissions);
    expect(codeOf(toProviderError(new Error("Permission denied (os error 13)"))))
      .toBe(FileSystemProviderErrorCode.NoPermissions);
  });

  it("passes an already-translated provider error through unchanged", () => {
    const first = toProviderError(new Error("ENOENT"), { windows: false });
    expect(toProviderError(first, { windows: false })).toBe(first);
  });
});

// ---------------------------------------------------------------------------
// Through the real IFileService, not only against the provider directly.
// FileService needs nothing but an ILogService, so it runs in jsdom.
// ---------------------------------------------------------------------------

describe("through a real IFileService", () => {
  const uri = (p: string) => toCadreUri("m-1", p, { windows: false });

  async function fileService(fixture = posixFixture()) {
    const [{ FileService }, { NullLogService }] = await Promise.all([
      import("@codingame/monaco-vscode-files-service-override/vscode/vs/platform/files/common/fileService"),
      import("@codingame/monaco-vscode-api/vscode/vs/platform/log/common/log"),
    ]);
    const service = new FileService(new NullLogService());
    service.registerProvider(CADRE_SCHEME, fixture.provider);
    return { service, ...fixture };
  }

  it("resolves a directory tree", async () => {
    const { service } = await fileService();
    const stat = await service.resolve(uri(POSIX_ROOT));
    expect(stat.isDirectory).toBe(true);
    expect(stat.children?.map((c) => [c.name, c.isDirectory])).toEqual([
      ["README.md", false],
      ["src", true],
    ]);
    // Children inherit the canonical authority and scheme from the parent.
    expect(stat.children?.[0].resource.toString()).toBe(uri(`${POSIX_ROOT}/README.md`).toString());
  });

  it("reads and writes text content", async () => {
    const { service, fs } = await fileService();
    const { VSBuffer } = await import("@codingame/monaco-vscode-api/vscode/vs/base/common/buffer");
    expect((await service.readFile(uri(`${POSIX_ROOT}/README.md`))).value.toString()).toBe("hello");
    await service.writeFile(uri(`${POSIX_ROOT}/w.txt`), VSBuffer.fromString("written"));
    expect(fs.files.get(`${POSIX_ROOT}/w.txt`)).toBe("written");
  });

  it("creates folders, moves and deletes", async () => {
    const { service, fs } = await fileService();
    await service.createFolder(uri(`${POSIX_ROOT}/out`));
    expect(fs.dirs.has(`${POSIX_ROOT}/out`)).toBe(true);
    await service.move(uri(`${POSIX_ROOT}/README.md`), uri(`${POSIX_ROOT}/out/README.md`));
    expect(fs.files.has(`${POSIX_ROOT}/out/README.md`)).toBe(true);
    await service.del(uri(`${POSIX_ROOT}/out`), { recursive: true });
    expect(fs.dirs.has(`${POSIX_ROOT}/out`)).toBe(false);
  });

  it("surfaces FileNotFound as FILE_NOT_FOUND rather than a generic failure", async () => {
    const { service } = await fileService();
    await expect(service.readFile(uri(`${POSIX_ROOT}/nope.txt`))).rejects.toMatchObject({
      fileOperationResult: FileOperationResult.FILE_NOT_FOUND,
    });
  });

  it("surfaces a traversal refusal as FILE_PERMISSION_DENIED", async () => {
    const { service } = await fileService();
    await expect(service.readFile(uri("/etc/passwd"))).rejects.toMatchObject({
      fileOperationResult: FileOperationResult.FILE_PERMISSION_DENIED,
    });
  });

  it("surfaces an unreachable machine as FILE_OTHER_ERROR, not a crash", async () => {
    const fixture = posixFixture();
    const { service } = await fileService(fixture);
    await expect(
      service.stat(URI.from({ scheme: CADRE_SCHEME, authority: "m-9", path: POSIX_ROOT })),
    ).rejects.toThrow(/no filesystem is registered/);
  });

  it("propagates our own-write events to the file service's watchers", async () => {
    const { service } = await fileService();
    const { VSBuffer } = await import("@codingame/monaco-vscode-api/vscode/vs/base/common/buffer");
    const seen: string[] = [];
    service.onDidFilesChange((e) => {
      for (const change of e.rawAdded) seen.push(`added:${change.path}`);
      for (const change of e.rawUpdated) seen.push(`updated:${change.path}`);
      for (const change of e.rawDeleted) seen.push(`deleted:${change.path}`);
    });
    await service.writeFile(uri(`${POSIX_ROOT}/evented.txt`), VSBuffer.fromString("x"));
    await service.del(uri(`${POSIX_ROOT}/README.md`), { recursive: false });
    expect(seen).toEqual([
      `added:${POSIX_ROOT}/evented.txt`,
      `deleted:${POSIX_ROOT}/README.md`,
    ]);
  });
});
