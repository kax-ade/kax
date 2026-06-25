import type { FileSystem } from "../fs/types.js";
import type { ThemeFileReader } from "../theme/tauriThemes.js";

export interface Platform {
  kind: "tauri" | "web";
  hasLocalDaemon: boolean;
  getAppVersion(): Promise<string>;
  themeReader(): ThemeFileReader | null;
  exportTheme(name: string, json: string): Promise<void>;
  createLocalFileSystem(root: string): Promise<FileSystem | null>;
  openExternal(url: string): void;
}
