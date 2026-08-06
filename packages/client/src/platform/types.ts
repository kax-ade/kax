import type { FileSystem } from "../fs/types.js";
import type { ThemeFileReader } from "../theme/tauriThemes.js";
import type { LocalDaemon } from "./localDaemon.js";

export interface Platform {
  kind: "tauri" | "web";
  hasLocalDaemon: boolean;
  /**
   * Start, stop and inspect the daemon on this machine. `null` where there is no local process to
   * manage (the web build), so callers must handle its absence rather than assume a desktop host.
   *
   * Distinct from `hasLocalDaemon`, which answers "can this target talk to a local daemon at all";
   * this answers "can it *manage* one". A contributor running `cadre up` by hand has the former
   * without the app needing the latter.
   */
  localDaemon: LocalDaemon | null;
  getAppVersion(): Promise<string>;
  themeReader(): ThemeFileReader | null;
  exportTheme(name: string, json: string): Promise<void>;
  createLocalFileSystem(root: string): Promise<FileSystem | null>;
  openExternal(url: string): void;
}
