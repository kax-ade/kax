import { RemoteFileManager } from "@cadre/remote-file-manager-plugin/component";
import type { BundledFileManager } from "./fileManagerTypes.js";

export const FileManager: BundledFileManager | undefined = RemoteFileManager;
