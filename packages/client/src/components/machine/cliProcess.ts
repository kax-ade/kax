import type { ProviderCliProcess, Vendor } from "@cadre/protocol";

/** What a row in the CLI-update dialog says about one running process. */
export interface CliProcessRow {
  pid: number;
  /** The program, as a person would name it: `claude`, `codex`, `codex-code-mode-host`. */
  name: string;
  /** The release the path names, when it names one (`2.1.280`, `0.162.1`). */
  version?: string;
  /** The folder the program file lives in. */
  folder: string;
  /** The directory the process was started in -- the project it works on -- when the daemon could read it. */
  cwd?: string;
  executable: string;
}

/**
 * A semver at the start of a name, pre-release kept (`0.162.1-beta.1`) and a platform suffix left off
 * (`-aarch64-apple-darwin`, `-x86_64-…`): each `-segment` is part of the version unless it opens a
 * platform triple.
 */
const VERSION = /^(\d+\.\d+\.\d+(?:-(?!(?:aarch64|x86_64|arm64|amd64|i686|universal)(?:-|$))[0-9A-Za-z.]+)*)/;

/**
 * Read a process's executable path into a row. Two install layouts name the release in the path
 * rather than in the file: Claude's native installer runs `…/claude/versions/2.1.280` (the file *is*
 * the version), and Codex runs `…/releases/0.162.1-<triple>/bin/codex`. Anything else is its file
 * name, with no version claimed.
 */
export function describeCliProcess(process: ProviderCliProcess, command: string): CliProcessRow {
  const parts = process.executable.split(/[\\/]/).filter((part) => part !== "");
  const file = (parts.at(-1) ?? process.executable).replace(/\.exe$/i, "");
  const folder = process.executable.slice(0, Math.max(0, process.executable.length - (parts.at(-1)?.length ?? 0))).replace(/[\\/]$/, "");
  let name = file;
  let version: string | undefined;
  if (parts.at(-2) === "versions" && VERSION.test(file)) {
    name = command;
    version = VERSION.exec(file)?.[1];
  } else {
    // Only Codex's own layout, `releases/<version>-<platform>/bin/<file>`: a `releases` folder higher
    // up (a deployed app's, with an npm-installed CLI beneath it) names *that* app's version.
    const release = parts.length - 4;
    if (parts[release] === "releases" && parts[release + 2] === "bin") {
      version = VERSION.exec(parts[release + 1] ?? "")?.[1];
    }
  }
  return {
    pid: process.pid,
    name,
    folder,
    executable: process.executable,
    ...(version === undefined ? {} : { version }),
    ...(process.cwd === undefined ? {} : { cwd: process.cwd }),
  };
}

/** The executable name each vendor's CLI is installed under, which a versioned file is named for. */
export const CLI_COMMANDS: Record<Vendor, string> = { claude: "claude", codex: "codex", gemini: "gemini" };
