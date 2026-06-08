import { safeDecodeTheme, type Theme } from "./schema.js";

export interface ThemeFileReader {
  /** Returns each *.json theme file's name + raw contents. Throws if no filesystem is available. */
  listJsonFiles(): Promise<{ name: string; contents: string }[]>;
}

export async function loadUserThemes(
  reader: ThemeFileReader,
  onWarn: (message: string) => void = () => {},
): Promise<Theme[]> {
  let files: { name: string; contents: string }[];
  try {
    files = await reader.listJsonFiles();
  } catch {
    return []; // no filesystem (browser/dev/headless) — built-ins only
  }

  const out: Theme[] = [];
  for (const file of files) {
    let json: unknown;
    try {
      json = JSON.parse(file.contents);
    } catch {
      onWarn(`Theme "${file.name}": invalid JSON, skipped`);
      continue;
    }
    const result = safeDecodeTheme(json);
    if (!result.success) {
      onWarn(`Theme "${file.name}": ${result.error.issues[0]?.message ?? "invalid shape"}, skipped`);
      continue;
    }
    out.push(result.data);
  }
  return out;
}

export function mergeThemes(builtins: Theme[], user: Theme[]): Theme[] {
  const builtinIds = new Set(builtins.map((t) => t.id));
  return [...builtins, ...user.filter((t) => !builtinIds.has(t.id))];
}
