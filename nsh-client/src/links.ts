import { parseFileLinkUrl, parseFileRef } from "../../packages/client/src/components/transcript/filePaths";
import { mediaPath } from "./videoMentions";

// Markdown is untrusted prose. Unlike a structured tool argument, a link
// must qualify as a local file before it can trigger a read.
export function markdownRef(url:string) {
  const raw=parseFileLinkUrl(url);
  const target=raw && parseFileRef(raw);
  return raw && target ? {raw,target} : undefined;
}

export function markdownFile(url:string,cwd:string) {
  const ref=markdownRef(url);
  const path=ref && mediaPath(ref.target.path,cwd);
  return ref && path ? {...ref,path} : undefined;
}

export function markdownTarget(url:string,cwd:string) {
  const file=markdownFile(url,cwd);
  return file && {path:file.path,line:file.target.line};
}

/**
 * Parses file references from Markdown links (`file:///...#L42`, `src/foo.ts:18`)
 * and tool-call JSON payloads so clicking them opens the file directly in the
 * Reference Column `<Editor>` and jumps to the target line.
 */

export interface FileTarget {
  path: string;
  line?: number;
}

function isAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");
}

function joinPath(baseDir: string, rel: string): string {
  const cleanRel = rel.replace(/^\.[\\/]/, "");
  const sep = baseDir.includes("\\") ? "\\" : "/";
  const trimmedBase = baseDir.replace(/[\\/]+$/, "");
  const normalizedRel = sep === "\\" ? cleanRel.replace(/\//g, "\\") : cleanRel.replace(/\\/g, "/");
  return `${trimmedBase}${sep}${normalizedRel}`;
}

export function parseFileTarget(rawUrl: string, baseDir?: string): FileTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^(https?|mailto|tel):/i.test(trimmed)) return null;

  let pathPart = trimmed;
  let line: number | undefined;

  // Handle `file://` URLs with optional `#L123` or `#L123-L140` anchor
  if (/^file:\/\//i.test(pathPart)) {
    const hashIdx = pathPart.indexOf("#");
    if (hashIdx >= 0) {
      const fragment = pathPart.slice(hashIdx + 1);
      pathPart = pathPart.slice(0, hashIdx);
      const m = /^L?(\d+)/i.exec(fragment);
      if (m) line = Number(m[1]);
    }
    pathPart = pathPart.replace(/^file:\/\//i, "");
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      // keep raw path if malformed percent encoding
    }
    // Windows `file:///D:/kax/...` -> `D:/kax/...`
    if (/^\/[A-Za-z]:[\\/]/.test(pathPart)) {
      pathPart = pathPart.slice(1);
    }
  } else {
    // Handle `#L42` suffix on relative/plain paths
    const hashMatch = /#L?(\d+)(?:-L?\d+)?$/i.exec(pathPart);
    if (hashMatch) {
      line = Number(hashMatch[1]);
      pathPart = pathPart.slice(0, hashMatch.index);
    } else {
      // Handle `:42` or `:42:10` suffix (without clobbering Windows `D:\`)
      const colonMatch = /:(\d+)(?::\d+)?$/.exec(pathPart);
      if (colonMatch && colonMatch.index > 1) {
        line = Number(colonMatch[1]);
        pathPart = pathPart.slice(0, colonMatch.index);
      }
    }
  }

  if (!pathPart) return null;
  const resolved = isAbsolutePath(pathPart)
    ? pathPart
    : baseDir
      ? joinPath(baseDir, pathPart)
      : pathPart;

  return { path: resolved, line };
}

const FILE_PATH_KEYS = ["path", "file_path", "filePath", "target_file", "targetFile", "filename"];
const LINE_KEYS = ["line", "start_line", "startLine", "lineNumber"];

export function extractToolFileTarget(
  data: Record<string, unknown>,
  baseDir?: string,
): FileTarget | null {
  const candidates: Record<string, unknown>[] = [data];
  if (data.input && typeof data.input === "object" && !Array.isArray(data.input)) {
    candidates.push(data.input as Record<string, unknown>);
  }
  if (data.args && typeof data.args === "object" && !Array.isArray(data.args)) {
    candidates.push(data.args as Record<string, unknown>);
  }

  for (const obj of candidates) {
    for (const key of FILE_PATH_KEYS) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        const parsed = parseFileTarget(val, baseDir);
        if (!parsed) continue;
        if (parsed.line === undefined) {
          for (const lk of LINE_KEYS) {
            const lv = obj[lk];
            if (typeof lv === "number" && Number.isFinite(lv) && lv > 0) {
              parsed.line = Math.floor(lv);
              break;
            }
          }
        }
        return parsed;
      }
    }
  }
  return null;
}
