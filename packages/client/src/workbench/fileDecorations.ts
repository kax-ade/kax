/**
 * Worktree dirt, on the files themselves.
 *
 * ## What was missing
 *
 * The daemon has reported per-file VCS status all along - `worktree.status` carries `files`, the
 * store keeps it in `worktreeFiles`, and `DiffSummary` renders it as a list. The workbench showed
 * **nothing**: worktrees whose whole reason for existing is that an agent is editing them, with no
 * indication on an open file of whether it had been touched. So this is wiring plus a provider; no
 * daemon and no protocol work.
 *
 * ## Why `IDecorationsService` and not our own badges
 *
 * It is the mechanism VS Code marks its own files with (SCM, problems, unsaved), so a modified file
 * reads the way a user already expects: a letter badge and a coloured label wherever the workbench
 * names that file. With the sidebar's file tree deleted (`views.tsx`), the surface that reaches the
 * eye is the **editor tab** - `workbench.editor.decorations.badges` and `.colors` both default to
 * `true` - plus Open Editors and quick open. Painting our own would mean re-implementing each of
 * those label renderers.
 *
 * The service really is there, which is worth stating because it nearly is not: `missing-services.js`
 * registers a **no-op** `DecorationsService` (`registerDecorationsProvider` returns
 * `Disposable.None`), and the real one comes from `@codingame/monaco-vscode-base-service-override`,
 * which `initialize()` spreads for us before our own overrides. Checked in the package, not assumed
 * - a provider registered against the stub would be silently inert.
 *
 * ## The pure half is the tested half
 *
 * {@link worktreeFileDecorations} turns store shapes into `(uri, status)` pairs and knows nothing
 * about VS Code; the registration below only publishes what it returns. Same split as `roots.ts`.
 */

// Static, like `services.ts` and for the same reason: both modules are already reachable from
// `fsProvider.js`, which statically imports `uri` and `event`, so importing them dynamically here
// buys nothing and makes Rollup warn that a chunk is imported both ways.
import { Emitter } from "@codingame/monaco-vscode-api/vscode/vs/base/common/event";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  usesWindowsPaths,
  type FileEntryStatus, type FileStatusEntry, type ProjectInfo, type WorktreeInfo,
} from "@cadre/protocol";
import { normalize } from "../fs/sandbox.js";
import { toCadreUri } from "./fsProvider.js";
import { isWorkbenchStarted } from "./host.js";
import type { MachinePathStyles } from "./hostPlatform.js";
import { byProject } from "./roots.js";

/** One decorated file: the `cadre://` URI the Explorer addresses it by, and what git says about it. */
export interface FileDecorationEntry {
  uri: string;
  status: FileEntryStatus;
}

export interface FileDecorationInput {
  /** The projects in scope - the same set `explorerRoots` is given, so the roots and this agree. */
  projects: Iterable<ProjectInfo>;
  /** Keyed by `projectId`, exactly as the store holds it. */
  worktrees: ReadonlyMap<string, readonly WorktreeInfo[]>;
  /** Keyed by `worktreeId`, exactly as the store holds it. */
  worktreeFiles: ReadonlyMap<string, readonly FileStatusEntry[]>;
  /**
   * How each machine spells its paths: fold case when matching where *that machine* would, and
   * build a drive-letter URI the way `fsProvider` does for it. The same lookup `explorerRoots` is
   * given, so the URIs here and the Explorer's roots are built by the same rule - which is the only
   * way the two can match.
   *
   * **Per machine, not per client** (`MachineInfo.pathStyle`). It used to be the UI host's OS, with
   * the cost stated rather than hidden: a Windows client browsing a case-sensitive machine folded
   * two files differing only in case together, so one of the pair kept its badge and the other did
   * not. That approximation is gone. A machine that has not said falls back to the path's own
   * shape, never to the client's platform (#33).
   */
  pathStyles?: MachinePathStyles;
}

/**
 * The decorated files of every worktree in scope.
 *
 * `FileStatusEntry.path` is **relative to the worktree root** (it comes from
 * `git status --porcelain`), so the absolute path is the worktree's own path plus that - which is
 * also why this needs the worktree list and not just the project: a worktree lives outside the
 * project directory (`~/.cadre/worktrees`), and resolving a status against the project root would
 * decorate a file in the wrong checkout.
 *
 * `clean` entries are dropped rather than decorated: a provider that answers for every file makes
 * every row a decorated row, and "unchanged" is what an undecorated row already says.
 *
 * First wins on a duplicate URI, matching `explorerRoots` - two projects registered at the same
 * directory enumerate the same worktrees, and a decoration is not a thing to resolve by iteration
 * order.
 */
export function worktreeFileDecorations(input: FileDecorationInput): FileDecorationEntry[] {
  const styleFor = input.pathStyles ?? (() => undefined);
  const entries: FileDecorationEntry[] = [];
  const seen = new Set<string>();
  for (const project of [...input.projects].sort(byProject)) {
    const style = styleFor(project.machineId);
    for (const worktree of input.worktrees.get(project.projectId) ?? []) {
      const root = normalize(worktree.path);
      if (!root) continue;
      // The worktree's own path is the evidence when the machine did not say: it is the path these
      // URIs are built from, and it lives outside the project directory.
      const windows = usesWindowsPaths(style, root);
      for (const file of input.worktreeFiles.get(worktree.worktreeId) ?? []) {
        if (file.status === "clean") continue;
        const path = normalize(`${root}/${file.path}`);
        // A `path` that escapes its own worktree is not this worktree's file. `normalize` resolves
        // `..` segments, so the check is on the result rather than on the input.
        if (!path || !isInside(root, path, windows)) continue;
        const uri = toCadreUri(project.machineId, path, { windows }).toString();
        const key = decorationKey(uri, windows);
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ uri, status: file.status });
      }
    }
  }
  return entries;
}

/** How a URI is matched: identity, plus case folding on Windows. See {@link FileDecorationInput}. */
export function decorationKey(uri: string, windows: boolean): string {
  return windows ? uri.toLowerCase() : uri;
}

/**
 * {@link decorationKey} for a caller holding only the URI - the provider, which is handed one by
 * VS Code and has no project record to read a machine off.
 *
 * The machine is in the URI: `cadre://<machineId>/<path>` addresses by authority, so the same
 * lookup that decided the key at publish time decides it again here. A URI of another scheme (VS
 * Code asks about `vscode-userdata:` and friends) has no machine and no style to look up, which is
 * correct: it matches nothing in the published set either way.
 */
function keyFor(uri: string, styleFor: MachinePathStyles): string {
  const parsed = URI.parse(uri);
  return decorationKey(uri, usesWindowsPaths(styleFor(parsed.authority), parsed.path.replace(/^\//, "")));
}

function isInside(root: string, path: string, windows: boolean): boolean {
  const fold = (value: string) => (windows ? value.toLowerCase() : value);
  return fold(path).startsWith(`${fold(root)}/`);
}

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------

/**
 * How each status is drawn.
 *
 * Letters follow VS Code's git extension (`M`, `A`, `U` for untracked, `D`, `R`, `!` for a
 * conflict, `I` for ignored), because they are the ones a user has already learned - and
 * `DiffSummary` puts the same letters beside the same files.
 *
 * The colour ids are deliberately **not** `gitDecoration.*`: those are contributed by VS Code's git
 * extension, which does not exist in this build, so they resolve to no CSS variable at all and the
 * badge would be uncoloured. These four are registered by the base colour registry, and CADRE's own
 * theme maps every one of them (`workbench/theme.ts`): the warning and error ids to `--color-warn`
 * and `--destructive`, `charts.green` to `--color-ok`, `descriptionForeground` to
 * `--muted-foreground` -- the tokens `DiffSummary` and the turn card paint the same states with.
 */
const DECORATION: Record<Exclude<FileEntryStatus, "clean">, { letter: string; color: string; tooltip: string }> = {
  modified: { letter: "M", color: "list.warningForeground", tooltip: "Modified" },
  added: { letter: "A", color: "charts.green", tooltip: "Added" },
  untracked: { letter: "U", color: "descriptionForeground", tooltip: "Untracked" },
  deleted: { letter: "D", color: "list.errorForeground", tooltip: "Deleted" },
  renamed: { letter: "R", color: "charts.green", tooltip: "Renamed" },
  conflicted: { letter: "!", color: "list.errorForeground", tooltip: "Conflicted" },
  ignored: { letter: "I", color: "descriptionForeground", tooltip: "Ignored" },
};

/** What a decorated file looks like, exported so a test can assert the mapping without VS Code. */
export function decorationFor(status: FileEntryStatus): { letter: string; color: string; tooltip: string } | undefined {
  return status === "clean" ? undefined : DECORATION[status];
}

/** The published set, keyed for matching. Values keep the original URI so a change can name it. */
let published = new Map<string, FileDecorationEntry>();
/**
 * The roster the published keys were folded by, kept so a *lookup* folds the same way.
 *
 * Held rather than re-derived because the provider is asked about a URI, not about a store: without
 * it, `fileDecorationFor` would have to guess the machine's rules and a badge published under a
 * folded key would never be found again.
 */
let foldingStyles: MachinePathStyles = () => undefined;
let announce: ((uris: readonly string[]) => void) | undefined;

/**
 * Publish the decorated files.
 *
 * Called from the same store subscription that reconciles the Explorer's roots, which fires for
 * **every** store update - transcript lines included - so it does the diff itself and stays silent
 * when nothing changed. Without that every streamed token would tell the tree to re-decorate.
 *
 * Safe before the workbench exists: the set is held and the provider picks it up when it registers.
 *
 * Returns the URIs whose decoration changed - the same list the provider announces - so the diff
 * that keeps this off the hot path is assertable without a service graph.
 */
export function setFileDecorations(
  entries: readonly FileDecorationEntry[],
  pathStyles = foldingStyles,
): readonly string[] {
  foldingStyles = pathStyles;
  const next = new Map<string, FileDecorationEntry>();
  for (const entry of entries) next.set(keyFor(entry.uri, pathStyles), entry);
  const changed: string[] = [];
  for (const [key, entry] of next) {
    if (published.get(key)?.status !== entry.status) changed.push(entry.uri);
  }
  // Removals matter as much as additions: a file that was committed keeps its badge otherwise.
  for (const [key, entry] of published) {
    if (!next.has(key)) changed.push(entry.uri);
  }
  published = next;
  if (changed.length > 0) announce?.(changed);
  return changed;
}

/** What the provider would answer for this URI right now. Test/inspection seam. */
export function fileDecorationFor(uri: string): FileEntryStatus | undefined {
  return published.get(keyFor(uri, foldingStyles))?.status;
}

/** Test seam: forget the published set, as a fresh page would. */
export function resetFileDecorations(): void {
  published = new Map();
  foldingStyles = () => undefined;
  announce = undefined;
}

let registered: Promise<{ dispose(): void }> | undefined;

const INERT = { dispose() {} };

/**
 * Register the provider with `IDecorationsService`. After `initialize()`, like every other
 * contribution, and inert without a workbench so a jsdom test never reaches the service graph.
 */
export function registerFileDecorations(): Promise<{ dispose(): void }> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registered ??= (async (): Promise<{ dispose(): void }> => {
    const { getService, IDecorationsService } = await import("@codingame/monaco-vscode-api");
    const decorations = (await getService(IDecorationsService)) as unknown as {
      registerDecorationsProvider(provider: unknown): { dispose(): void };
    };
    // `ReturnType<typeof URI.parse>` rather than `InstanceType<typeof URI>`: the class has a
    // protected constructor, so TypeScript refuses to read an instance type off it.
    const emitter = new Emitter<readonly ReturnType<typeof URI.parse>[]>();
    announce = (uris) => emitter.fire(uris.map((uri) => URI.parse(uri)));
    const registration = decorations.registerDecorationsProvider({
      label: "CADRE worktree status",
      onDidChange: emitter.event,
      provideDecorations: (uri: { toString(): string }) => {
        const status = fileDecorationFor(uri.toString());
        const decoration = status === undefined ? undefined : decorationFor(status);
        if (!decoration) return undefined;
        return {
          // `bubble` is what carries the colour up to the enclosing folders, the way VS Code's own
          // git decorations do - without it a change several levels down is invisible until the
          // user expands the right folder, which is most of the value of decorating at all.
          bubble: true,
          letter: decoration.letter,
          color: decoration.color,
          tooltip: decoration.tooltip,
          weight: 10,
        };
      },
    });
    // Whatever was published before the service existed is now visible; the tree has already asked
    // for its rows by this point on a cold start.
    if (published.size > 0) announce?.([...published.values()].map((entry) => entry.uri));
    return {
      dispose() {
        registration.dispose();
        emitter.dispose();
        announce = undefined;
        registered = undefined;
      },
    };
  })().catch((err: unknown) => {
    // Not cached - see `panes.tsx`: a `??=` holding a rejection makes the failure permanent for the
    // page, and this is one of the registrations a workbench retry has to be able to redo.
    registered = undefined;
    throw err;
  });
  return registered;
}
