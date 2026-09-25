/**
 * A path named in a chat, drawn as something a reader can click.
 *
 * The rules are in `filePaths.ts` (what is a path) and `pathScope.ts` (where it is, and whether
 * that is inside the work at hand), both pure and both tested there. What lives here is the part
 * that needs a session: *which machine this conversation is on*, which decides whether a path can be
 * opened at all.
 *
 * # Why a context rather than a store read per link
 *
 * A busy transcript holds hundreds of these. A store subscription each would mean hundreds of
 * snapshot comparisons per streamed line - and the answer is the same for all of them, because a
 * transcript is one session on one machine. So the session is resolved **once**, by
 * {@link FileLinkProvider} at the top of the transcript, and every link reads the result.
 *
 * # Why absence means plain text
 *
 * The provider yields `undefined` for a session the store does not know, and an archived
 * conversation is exactly that: the archive is decrypted in the page with no daemon behind it, so
 * there is no machine to read a file from. A link that could never open anything is worse than the
 * text it replaced, so those render as prose. Same rule reaches the markdown pane, which renders a
 * document rather than a chat and has no session either.
 */

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useOptionalSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { fileExists as fileExists_, openFilePath as openFilePath_, type FilePosition } from "../openFilePath.js";
import { segmentPaths, type FileRef } from "./filePaths.js";
import {
  classifyPath,
  containingFolder,
  resolveFilePath,
  type ScopeContext,
  type ScopeRoot,
} from "./pathScope.js";
import { FOCUS_RING } from "../ui/focus.js";

/** Everything a link needs that a transcript can answer once. */
export interface FileLinkHost {
  readonly machineId: string;
  /** What to call that machine in a tooltip. Falls back to its id, which is still an answer. */
  readonly machineName: string;
  readonly scope: ScopeContext;
  /** Injected so a jsdom test needs no workbench - the seam `PreviewEmpty` already uses. */
  open(machineId: string, absolute: string, position?: FilePosition): Promise<void>;
  stat(machineId: string, absolute: string): Promise<boolean | undefined>;
}

const FileLinkContext = createContext<FileLinkHost | undefined>(undefined);

export function useFileLinkHost(): FileLinkHost | undefined {
  return useContext(FileLinkContext);
}

/**
 * Every project checkout and worktree on one machine, as one comparable string.
 *
 * A **string** because `useOptionalSessionState` compares snapshots with `Object.is`: a selector
 * building an array would report a change on every store notification and loop. Parsed back into
 * roots by a memo keyed on the string, so the array identity is stable for as long as the roots are.
 *
 * `\u0000` joins the kind to the path rather than a space, for the reason `mentions.ts` gives about
 * its own key: a separator that can occur *inside* either half is not a separator. `C:/Program
 * Files/thing` is an ordinary project path, and a space would have split it into a kind nothing
 * matches — dropping every root silently, so that every file in the project read as "outside".
 * Written as an escape rather than as a literal NUL: a raw one makes git call the file binary, and
 * a source file with no reviewable diff is its own defect.
 */
export function scopeRootsKey(
  machineId: string,
  projects: Iterable<{ projectId: string; machineId: string; path: string }>,
  worktrees: ReadonlyMap<string, readonly { path: string }[]>,
): string {
  const lines: string[] = [];
  for (const project of projects) {
    if (project.machineId !== machineId) continue;
    lines.push(`project\u0000${project.path}`);
    for (const worktree of worktrees.get(project.projectId) ?? []) {
      lines.push(`worktree\u0000${worktree.path}`);
    }
  }
  return lines.join("\n");
}

function parseScopeRoots(key: string): ScopeRoot[] {
  if (key.length === 0) return [];
  return key.split("\n").flatMap((line) => {
    const [kind, path] = line.split("\u0000");
    return kind === "project" || kind === "worktree"
      ? [{ kind, path: path ?? "" } satisfies ScopeRoot]
      : [];
  });
}

/**
 * Resolve the session once and hand it to every link below.
 *
 * `host` is injectable whole, which is what lets a component test drive the states below without a
 * store: the tests that matter here are about what a link *does*, and a fake host is a smaller
 * fixture than a seeded session.
 */
export function FileLinkProvider({
  sessionId,
  host,
  children,
}: {
  sessionId: string;
  host?: FileLinkHost | undefined;
  children: ReactNode;
}) {
  const machineId = useOptionalSessionState(
    (state) => state.sessions.get(sessionId)?.machineId ?? "",
    "",
  );
  const cwd = useOptionalSessionState((state) => state.sessions.get(sessionId)?.cwd ?? "", "");
  const machineName = useOptionalSessionState(
    (state) => state.machines.get(machineId)?.name ?? "",
    "",
  );
  const pathStyle = useOptionalSessionState(
    (state) => state.machines.get(machineId)?.pathStyle ?? "",
    "",
  );
  const rootsKey = useOptionalSessionState(
    (state) => scopeRootsKey(machineId, state.projects.values(), state.worktrees),
    "",
  );

  const derived = useMemo<FileLinkHost | undefined>(() => {
    if (machineId === "") return undefined;
    return {
      machineId,
      machineName: machineName === "" ? machineId : machineName,
      scope: {
        cwd,
        roots: parseScopeRoots(rootsKey),
        ...(pathStyle === "windows" || pathStyle === "posix" ? { pathStyle } : {}),
      },
      open: openFilePath_,
      stat: fileExists_,
    };
  }, [machineId, machineName, cwd, pathStyle, rootsKey]);

  return (
    <FileLinkContext.Provider value={host ?? derived}>{children}</FileLinkContext.Provider>
  );
}

/**
 * What a stat found, remembered for a moment.
 *
 * A **TTL rather than a permanent cache**, because the agent creates files continuously: a
 * remembered "missing" would otherwise outlive the `Write` that fixes it by the whole life of the
 * page, and the reader would be told a file that exists does not. Thirty seconds is long enough
 * that moving the pointer along a line of grep output costs one stat rather than twenty.
 */
const VERIFIED = new Map<string, { at: number; exists: boolean | undefined }>();
const VERIFY_TTL_MS = 30_000;

/**
 * How many answers are kept.
 *
 * A cap rather than nothing, because the key is `(machine, path)` and the page can live for days:
 * a reader sweeping the pointer down a long grep result adds an entry per line, and nothing here
 * would ever have removed one. Oldest-first eviction, which insertion-ordered `Map` gives for free.
 * Generous enough that it is never the reason a hover re-stats in practice.
 */
const VERIFY_MAX = 512;

function remember(key: string, exists: boolean | undefined): void {
  // Deleted first so a refreshed entry moves to the back of the insertion order rather than
  // keeping its original place and being evicted while it is the one in use.
  VERIFIED.delete(key);
  VERIFIED.set(key, { at: Date.now(), exists });
  while (VERIFIED.size > VERIFY_MAX) {
    const oldest = VERIFIED.keys().next();
    if (oldest.done === true) break;
    VERIFIED.delete(oldest.value);
  }
}

/** Test seam: forget what was verified, as a fresh page would. */
export function resetVerifiedFiles(): void {
  VERIFIED.clear();
}

/**
 * One path, as a link - or as plain text when nothing here could open it.
 *
 * Three states a reader can tell apart, and each says something the others do not:
 *
 * - **inside the project** — an underlined path, and nothing else. The common case earns no mark.
 * - **outside it** — the same link with a small `↗`, and a tooltip naming the folder and machine.
 *   This is the whole of the honesty owed by the deferred permission decision (spec §6): the file
 *   opens, and the reader is told it is not part of this project.
 * - **not found** — muted, and still clickable, because a stat is a moment in time and a `Write`
 *   two lines further down the transcript may already have created it.
 */
export function FileLink({ target, children }: { target: FileRef; children: ReactNode }) {
  const t = useT();
  const host = useFileLinkHost();
  const absolute = useMemo(
    () => (host === undefined ? undefined : resolveFilePath(target, host.scope)),
    [host, target],
  );
  const [missing, setMissing] = useState(false);
  const [failure, setFailure] = useState<string | undefined>();

  const verify = useCallback(() => {
    if (host === undefined || absolute === undefined) return;
    const key = `${host.machineId}\u0000${absolute}`;
    const seen = VERIFIED.get(key);
    if (seen !== undefined && Date.now() - seen.at < VERIFY_TTL_MS) {
      setMissing(seen.exists === false);
      return;
    }
    void host
      .stat(host.machineId, absolute)
      .then((exists) => {
        remember(key, exists);
        setMissing(exists === false);
      })
      .catch(() => {
        // A stat that *threw* says nothing about the file - only that the seam failed. Marking
        // the link missing on that would blame the file for a transport error.
      });
  }, [host, absolute]);

  if (host === undefined || absolute === undefined) return <>{children}</>;

  const scope = classifyPath(absolute, host.scope);
  const outside = scope === "outside";
  const title = failure
    ? failure
    : missing
      ? t("session.transcript.fileMissing", { machine: host.machineName })
      : outside
        ? t("session.transcript.fileOutside", {
            folder: containingFolder(absolute),
            machine: host.machineName,
          })
        : t("session.transcript.fileOpen", { path: absolute });

  const click = () => {
    setFailure(undefined);
    const position =
      target.line === undefined
        ? undefined
        : { line: target.line, ...(target.column === undefined ? {} : { column: target.column }) };
    void host.open(host.machineId, absolute, position).catch((error: unknown) => {
      setFailure(
        t("session.transcript.fileOpenFailed", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    });
  };

  return (
    <button
      type="button"
      data-cadre-file-link={absolute}
      data-cadre-file-scope={scope}
      data-cadre-file-missing={missing ? "" : undefined}
      title={title}
      onClick={click}
      onPointerEnter={verify}
      onFocus={verify}
      /* `-my-0.5 py-0.5` and no horizontal padding, for the reason `MentionedText` records: a
         trigger inside a paragraph must not re-space the paragraph, and padding beside a word read
         as a double space because the text run after it already begins with the writer's own. */
      className={cn(
        "-my-0.5 rounded py-0.5 text-left underline decoration-dotted underline-offset-2 hover:decoration-solid",
        FOCUS_RING,
        missing || failure ? "text-muted-foreground [.bg-primary_&]:text-inherit" : "text-inherit",
        failure ? "decoration-destructive" : "",
      )}
    >
      {children}
      {outside ? (
        // Inside the button so a line wrap cannot separate the mark from the path it qualifies -
        // the same reason `Link`'s concealed-destination note sits inside its anchor.
        <span aria-hidden data-cadre-file-outside="" className="ml-0.5 text-[0.8em] opacity-70">
          ↗
        </span>
      ) : null}
    </button>
  );
}

/**
 * A run of plain text with its paths drawn as links.
 *
 * For the surfaces that are not markdown - a tool call's headline, a line of its output, the text
 * between two @-mentions. Markdown reaches {@link FileLink} through `remarkFilePaths` instead,
 * because splitting a rendered tree by hand is how a link ends up over the wrong words.
 */
export function LinkedPaths({ text }: { text: string }) {
  const host = useFileLinkHost();
  const segments = useMemo(() => (host === undefined ? undefined : segmentPaths(text)), [host, text]);
  if (segments === undefined) return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          // Index keys, here and below: segments are positional by nature.
          <span key={index}>{segment.text}</span>
        ) : (
          <FileLink key={index} target={segment.ref}>
            {segment.text}
          </FileLink>
        ),
      )}
    </>
  );
}
