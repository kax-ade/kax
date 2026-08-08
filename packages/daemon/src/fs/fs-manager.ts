import { readdir, stat } from "node:fs/promises";
import { homedir as defaultHomedir, platform as defaultPlatform } from "node:os";
import { dirname, parse, sep, resolve } from "node:path";
import type { ClientCommandMsg, DaemonEventMsg, RequestCancelMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { RequestRegistry } from "../requests.js";

export interface FsManagerDeps {
  /** Override for tests. Defaults to os.homedir(). */
  homedir?: () => string;
  /** "win32" | "linux" | "darwin" | ... defaults to process.platform. */
  platform?: NodeJS.Platform | string;
  /** Probes a Windows drive letter root (`"C:\\"`). Defaults to fs.access(). */
  driveProbe?: (path: string) => Promise<boolean>;
  /** Max entries returned per fs.listDir. Defaults to 2000. */
  maxEntries?: number;
  /** Structured log for truncation. Defaults to console.warn. */
  log?: (line: string) => void;
  /** Shared in-flight registry. Defaults to one owned by this manager. */
  requests?: RequestRegistry;
}

type FsCommand = Extract<ClientCommandMsg, { type: "fs.listDir" | "fs.roots" }>;

export class FsManager {
  private readonly homedir: () => string;
  private readonly platform: string;
  private readonly driveProbe: (path: string) => Promise<boolean>;
  private readonly maxEntries: number;
  private readonly log: (line: string) => void;
  readonly requests: RequestRegistry;

  constructor(deps: FsManagerDeps = {}) {
    this.requests = deps.requests ?? new RequestRegistry();
    this.homedir = deps.homedir ?? defaultHomedir;
    this.platform = deps.platform ?? defaultPlatform();
    this.driveProbe = deps.driveProbe ?? (async (p) => {
      const { access } = await import("node:fs/promises");
      try { await access(p); return true; } catch { return false; }
    });
    this.maxEntries = deps.maxEntries ?? 2000;
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  async handle(command: FsCommand, ctx: ReplyContext): Promise<void> {
    const handle = this.requests.begin(command.requestId, ctx);
    try {
      const result = command.type === "fs.listDir" ? await this.listDir(command) : await this.roots(command);
      // `readdir` and the drive probes take no AbortSignal, so the work itself cannot be stopped
      // mid-flight; suppressing the reply is the observable half of cancellation, and the half the
      // caller actually needs — it has stopped listening. Anything that grows a signal-aware
      // syscall later reads `handle.signal` and stops for real.
      if (handle.cancelled) return;
      ctx.reply(result);
    } finally {
      handle.finish();
    }
  }

  /** Abandon one of *this caller's* in-flight requests. Always acknowledged; see
   *  {@link RequestRegistry.cancel}. */
  cancel(command: RequestCancelMsg, ctx: ReplyContext): void {
    this.requests.cancel(command, ctx);
  }

  /** A closed connection cancels everything it was waiting for. */
  onDisconnect(connectionId: string): void {
    this.requests.cancelConnection(connectionId);
  }

  private async listDir(command: Extract<FsCommand, { type: "fs.listDir" }>): Promise<DaemonEventMsg> {
    const absolute = resolve(command.path);
    const parent = computeParent(absolute, this.platform);
    try {
      const dirents = await readdir(absolute, { withFileTypes: true });
      const items: { name: string; path: string; isDir: boolean }[] = [];
      for (const d of dirents) {
        const child = joinPath(absolute, d.name, this.platform);
        let isDir = d.isDirectory();
        if (!isDir && d.isSymbolicLink()) {
          try { isDir = (await stat(child)).isDirectory(); } catch { /* dangling */ }
        }
        items.push({ name: d.name, path: child, isDir });
      }
      items.sort((a, b) => (Number(b.isDir) - Number(a.isDir)) || a.name.localeCompare(b.name));
      let truncated: boolean | undefined;
      const limited = items.length > this.maxEntries ? items.slice(0, this.maxEntries) : items;
      if (limited.length < items.length) {
        truncated = true;
        this.log(`[cadred:fs] listDir truncated path=${absolute} total=${items.length} kept=${limited.length}`);
      }
      return {
        type: "fs.listDir.result",
        requestId: command.requestId,
        machineId: command.machineId,
        path: absolute,
        parent,
        entries: limited,
        ...(truncated ? { truncated } : {}),
      };
    } catch (err) {
      return {
        type: "fs.listDir.result",
        requestId: command.requestId,
        machineId: command.machineId,
        path: absolute,
        parent,
        entries: [],
        error: err instanceof Error ? `${(err as NodeJS.ErrnoException).code ?? ""} ${err.message}`.trim() : String(err),
      };
    }
  }

  private async roots(command: Extract<FsCommand, { type: "fs.roots" }>): Promise<DaemonEventMsg> {
    const separator = this.platform === "win32" ? "\\" : "/";
    const home = this.homedir();
    if (this.platform !== "win32") {
      return {
        type: "fs.roots.result",
        requestId: command.requestId,
        machineId: command.machineId,
        home, roots: [{ name: "/", path: "/" }], separator,
      };
    }
    const candidates = "CDEFGHIJKLMNOPQRSTUVWXYZAB".split("");
    const present: { name: string; path: string }[] = [];
    for (const letter of candidates) {
      const path = `${letter}:\\`;
      if (await this.driveProbe(path)) present.push({ name: path, path });
    }
    return {
      type: "fs.roots.result",
      requestId: command.requestId,
      machineId: command.machineId,
      home, roots: present, separator,
    };
  }
}

function computeParent(p: string, platform: string | NodeJS.Platform): string | null {
  if (platform === "win32") {
    const parsed = parse(p);
    if (p.replace(/[\\/]+$/, "") === parsed.root.replace(/[\\/]+$/, "")) return null;
  } else {
    if (p === "/") return null;
  }
  const parent = dirname(p);
  if (parent === p) return null;
  return parent;
}

function joinPath(base: string, name: string, platform: string | NodeJS.Platform): string {
  const s = platform === "win32" ? "\\" : "/";
  const trimmed = base.endsWith(s) ? base.slice(0, -1) : base;
  // On POSIX root "/" we drop the trim above; re-add the separator.
  const prefix = base === "/" ? "" : trimmed;
  return `${prefix}${s}${name}`;
}
