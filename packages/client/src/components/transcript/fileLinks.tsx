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
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useOptionalController, useOptionalSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { fileExists as fileExists_, openFilePath as openFilePath_, type FilePosition } from "../openFilePath.js";
import { formatFileTargetPath, segmentPaths, type FileRef } from "./filePaths.js";
import {
  classifyPath,
  containingFolder,
  resolveCandidates,
  type ScopeContext,
  type ScopeRoot,
} from "./pathScope.js";
import { FOCUS_RING } from "../ui/focus.js";
import { FilePathTooltip } from "../ui/tooltip.js";
import { reportWorkbenchProblem } from "../../workbench/problems.js";
import { isTauri } from "../../theme/tauriThemes.js";
import { selectLocalMachineId } from "../../store/context.js";
import {
  FileRunConfirmDialog,
  hasNativeShell,
  isExecutableRefusal,
  nativeAvailability,
  registerFileLinkContextTarget,
  type NativeFileActions,
} from "./fileActions.js";

/** Everything a link needs that a transcript can answer once. */
export interface FileLinkHost {
  readonly machineId: string;
  /** What to call that machine in a tooltip. Falls back to its id, which is still an answer. */
  readonly machineName: string;
  readonly scope: ScopeContext;
  /** Injected so a jsdom test needs no workbench - the seam `PreviewEmpty` already uses. */
  open(machineId: string, absolute: string, position?: FilePosition): Promise<void>;
  stat(machineId: string, absolute: string): Promise<boolean | undefined>;
  /**
   * Show in folder / open with the default program (#1378). Absent hides both: a browser tab has no
   * desktop of the machine's to open anything on. See `fileActions.tsx`.
   */
  readonly native?: NativeFileActions | undefined;
  /**
   * Register the containing folder as a project when an out-of-project read is refused (#996 §3).
   * Only wired when the caller's role is permitted to add projects on this machine (`owner`).
   */
  registerProject?(machineId: string, folder: string): Promise<void>;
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
  const home = useMachineHome(machineId);
  const controller = useOptionalController();
  const availability = useOptionalSessionState(
    (state) =>
      nativeAvailability({
        tauri: hasNativeShell(isTauri),
        activeContextId: state.active.contextId,
        localMachineId: selectLocalMachineId(state),
        machineId,
      }),
    "hidden",
  );
  const t = useT();

  /*
    The native pair, when the shell can offer it. Through the controller rather than a module
    import: it owns the daemon client, and a fixture controller without `openNative` simply has no
    native actions — the same tolerance `useMachineHome` extends to `browseRoots`.
  */
  const native = useMemo<NativeFileActions | undefined>(() => {
    if (availability === "hidden" || machineId === "") return undefined;
    if (controller === undefined || typeof controller.openNative !== "function") return undefined;
    const named = machineName === "" ? machineId : machineName;
    return {
      unavailable:
        availability === "available"
          ? undefined
          : availability === "relay"
            ? t("session.transcript.fileActionViaServer")
            : t("session.transcript.fileActionNotLocal", { machine: named }),
      reveal: (path) => controller.openNative(machineId, path, { action: "reveal", sessionId }),
      open: (path, allowExecutable) =>
        controller.openNative(machineId, path, {
          action: "open",
          sessionId,
          ...(allowExecutable ? { allowExecutable: true } : {}),
        }),
    };
  }, [availability, controller, machineId, machineName, sessionId, t]);

  const canRegisterProject = useOptionalSessionState(
    (state) => {
      if (machineId === "") return false;
      if (machineId === selectLocalMachineId(state)) return true;
      const machine = state.machines.get(machineId);
      const activeUserId = state.contexts.get(state.active.contextId)?.identity?.userId;
      return (
        machine !== undefined &&
        activeUserId !== undefined &&
        machine.ownerUserId === activeUserId
      );
    },
    false,
  );

  const derived = useMemo<FileLinkHost | undefined>(() => {
    if (machineId === "") return undefined;
    const registerProject =
      canRegisterProject && controller !== undefined && typeof controller.addProject === "function"
        ? async (mId: string, folder: string) => {
            await controller.addProject(mId, folder);
          }
        : undefined;
    return {
      machineId,
      machineName: machineName === "" ? machineId : machineName,
      scope: {
        cwd,
        roots: parseScopeRoots(rootsKey),
        ...(pathStyle === "windows" || pathStyle === "posix" ? { pathStyle } : {}),
        ...(home === "" ? {} : { home }),
      },
      open: openFilePath_,
      stat: fileExists_,
      ...(native === undefined ? {} : { native }),
      ...(registerProject === undefined ? {} : { registerProject }),
    };
  }, [machineId, machineName, cwd, pathStyle, rootsKey, home, native, canRegisterProject, controller]);

  return (
    <FileLinkContext.Provider value={host ?? derived}>{children}</FileLinkContext.Provider>
  );
}

/**
 * The session machine's home directory, for the `~` a path may open with. Empty until it is known.
 *
 * **This is not `os.homedir()` and must not become it.** The home has to be the *session machine's*,
 * which for a remote session is a different machine's — and the daemon refuses a path that is not
 * fully qualified, so a `~` joined to the client's own home could only ever be a link that fails.
 *
 * **And it is not a share grant either**, which is the subtle half. `fs.roots` answers with the
 * daemon user's home for an owner, but with the caller's *first grant* for a scoped caller
 * (`manager.rs`) — and a directory somebody was given access to is not where `~` points. Expanding
 * `~/.cadre/config.json` to `/srv/project/config.json` would confirm and open an unrelated file that
 * happens to sit there, presented with exactly the confidence of a right answer. So the response's
 * own `scoped` flag is honoured: a scoped caller gets no home, and their `~/…` paths render as
 * prose.
 *
 * Fetched **once per machine** and then cached forever, unlike a stat: a home directory does not
 * change under a running daemon, and this would otherwise be a round trip per provider mount.
 * Failure is silent and permanent for that machine — no `~` path links, and every other path is
 * unaffected, because this only ever decides what a `~` resolves to.
 *
 * **State rather than a bare `home`, and the machine id travels with it.** Returning the string
 * alone would leave a reader that has just switched machines holding the *previous* machine's home
 * for one render — long enough for a mounted `~` link to resolve against it, and long enough for
 * that wrong answer to be what gets cached under the new machine's key.
 */
interface MachineHome {
  readonly machineId: string;
  readonly home: string;
}

const HOMES = new Map<string, string>();
const NO_HOME: MachineHome = { machineId: "", home: "" };

/** Test seam: forget the homes, as a fresh page would. */
export function resetMachineHomes(): void {
  HOMES.clear();
}

function useMachineHome(machineId: string): string {
  const controller = useOptionalController();
  const [known, setKnown] = useState<MachineHome>(() =>
    machineId === "" ? NO_HOME : { machineId, home: HOMES.get(machineId) ?? "" },
  );

  useEffect(() => {
    if (machineId === "" || controller === undefined) return;
    /*
      `browseRoots` is asked for by name rather than assumed, because a controller in this tree is
      sometimes a partial fixture — the transcript's own component tests mount an `AppProvider` over
      an object literal, and a test that stubs three methods should not be the reason a message stops
      drawing. A controller without it is a controller that cannot answer this question, which is the
      same outcome as one that fails: no `~` links, and every other path unaffected.
    */
    if (typeof controller.browseRoots !== "function") return;
    const cached = HOMES.get(machineId);
    if (cached !== undefined) {
      setKnown({ machineId, home: cached });
      return;
    }
    let alive = true;
    /* Started from a resolved promise so a fixture that throws or returns nothing is a rejected
       chain rather than a render-time exception — the test seam should not be able to take the
       transcript down, and the `catch` below is the only thing that has to handle it. */
    void Promise.resolve()
      .then(() => controller.browseRoots(machineId))
      .then((answer) => {
        // A scoped answer's `home` is the caller's first grant, not a home — see the doc above.
        const home = answer.scoped === true ? "" : answer.home;
        HOMES.set(machineId, home);
        if (alive) setKnown({ machineId, home });
      })
      .catch(() => {
        // No daemon, no answer. The `~` paths in this conversation render as prose, which is what
        // they did before this hook existed.
      });
    return () => {
      alive = false;
    };
  }, [controller, machineId]);

  // Never another machine's home, even for the one render before the effect above has run.
  return known.machineId === machineId ? known.home : "";
}

/**
 * What a stat found, remembered for a moment.
 *
 * A **TTL rather than a permanent cache**, because the agent creates files continuously: a
 * remembered "missing" would otherwise outlive the `Write` that fixes it by the whole life of the
 * page.
 *
 * Two TTLs, because the two answers age at completely different rates. A file that exists stays
 * existing: five minutes, and a reader scrolling a long transcript up and down pays for it once. A
 * file that is *not* there is the answer most likely to become wrong, and the one the owner is
 * complaining about — so it is held for seconds, which is long enough to collapse a line of twenty
 * grep hits into one question and short enough that the `Write` two messages later starts linking
 * while the reader is still looking at it.
 */
const VERIFIED = new Map<string, { at: number; path: string | undefined }>();
const EXISTS_TTL_MS = 5 * 60_000;
const MISSING_TTL_MS = 15_000;

/**
 * How many answers are kept.
 *
 * A cap rather than nothing, because the key is `(machine, spelling)` and the page can live for
 * days: a reader sweeping through a long transcript adds an entry per distinct path, and nothing
 * here would ever have removed one. Oldest-first eviction, which insertion-ordered `Map` gives for
 * free.
 */
const VERIFY_MAX = 512;

/**
 * The answer for a key, with the time it was learned — or `undefined` when there is none to trust.
 *
 * **Three results, and the difference is the whole point.** A `{ path }` that has one is a file the
 * machine confirmed. A `{ path: null }` is a remembered negative — nothing was there. `undefined` is
 * *nothing known*, which is both "never asked" and "asked, and the answer has expired"; the caller
 * then asks again.
 *
 * `undefined` and `{ path: null }` must stay distinct all the way to the renderer: one says the
 * check has not run, the other says the machine looked and found nothing, and only the second is a
 * reason to take an underline away.
 *
 * The age is returned with the answer because the **TTL is measured from when it was learned, not
 * from when it was read**. A reader who mounts a link fourteen seconds after a miss was cached must
 * re-check in one second, not fifteen: otherwise a stale answer's life restarts every time the
 * transcript is scrolled back, and a file the agent wrote in between never gets its underline.
 */
function answerFor(key: string): { path: string | null; age: number } | undefined {
  const seen = VERIFIED.get(key);
  if (seen === undefined) return undefined;
  const ttl = seen.path === undefined ? MISSING_TTL_MS : EXISTS_TTL_MS;
  const age = Date.now() - seen.at;
  if (age >= ttl) return undefined;
  return { path: seen.path ?? null, age };
}

function remember(key: string, path: string | undefined): void {
  // Deleted first so a refreshed entry moves to the back of the insertion order rather than
  // keeping its original place and being evicted while it is the one in use.
  VERIFIED.delete(key);
  VERIFIED.set(key, { at: Date.now(), path });
  while (VERIFIED.size > VERIFY_MAX) {
    const oldest = VERIFIED.keys().next();
    if (oldest.done === true) break;
    VERIFIED.delete(oldest.value);
  }
}


/**
 * What a probe learned — **three outcomes, and they are not two**.
 *
 * `unknown` is the one that matters: it is not a miss, and treating it as one is how a file this
 * machine simply could not be asked about gets silently unlinked.
 *
 * `missing` on the unknown arm is the **decided** half of a partly-unknown probe: the candidates
 * that answered "not there". Without it, a link previously confirmed at `A` would survive a
 * re-check in which `A` itself answered `false` and only some *other* candidate was unknown — the
 * reader would keep a destination this machine had just said is gone.
 */
type ProbeResult =
  | { readonly kind: "found"; readonly path: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown"; readonly missing: readonly string[] };

/**
 * Probes that are already in the air, so a repeated path is asked about **once even before the
 * first answer lands**.
 *
 * The cache above only helps the *second* render. A transcript that names one file in twenty
 * consecutive lines mounts twenty links in one commit, all of which find the cache empty and ask.
 * Kept per resolved question, the same width as the cache, so one path that resolves three ways is
 * one three-step probe rather than three. Dropped the moment it settles, so a stale rejection can
 * never be handed out.
 *
 * **Uncapped, and bounded by construction rather than by a number.** It holds only requests that
 * are *in flight*, and every one of them settles on its own: the daemon client's own timers close a
 * request (10s idle, five minutes whole-life), the no-filesystem case returns without a request at
 * all, and the provider's own seam is awaited rather than left dangling. So the map's size is the
 * number of distinct paths rendered in one burst, and it drains — which is the opposite of the cache
 * above, whose entries persist by design and therefore do need a cap.
 *
 * An earlier version of this carried a cap *and* a sequence number, because evicting a probe that
 * had not settled let a second probe start for the same question, and the older one could then
 * deliver a stale miss over the newer one's answer. Removing the eviction removes the race rather
 * than guarding it: with nothing evicted, a question has exactly one probe, and there is no
 * ordering left to get wrong.
 */
const PENDING = new Map<string, Promise<ProbeResult>>();

/** Test seam: forget what was verified, as a fresh page would. */
export function resetVerifiedFiles(): void {
  VERIFIED.clear();
  PENDING.clear();
}

/**
 * How many `fs.stat` questions this module may have in the air at once, **across every link on the
 * page**.
 *
 * A reference resolves against the session cwd and then every project and worktree root, so one
 * link is a **chain** of round trips, and it used to be walked strictly one after another: the
 * common case, a file in the cwd, still paid for nothing, but a file two roots away waited for each
 * miss in front of it. Links did overlap with each other, but every long chain is that much longer,
 * and a transcript of them keeps a page's worth of half-answered links on screen at once.
 *
 * Asking a chain's candidates together removes the queueing inside it. The pool is what keeps that
 * from becoming a stampede: a page of links mounts in one commit, and unbounded they become however
 * many candidates there are all at once, which a daemon serving one request at a time absorbs no
 * faster and a relay queues in front of everything else. Eight is enough to keep a local socket
 * busy — the cost per request is the daemon's, not the wire's.
 *
 * **The queue is not cancellable, and does not need to be.** Its length is bounded by the
 * candidates of the links currently rendered, each of which settles on its own (the daemon client's
 * timers close a request at 10s idle, five minutes whole-life), so the worst a page can do is delay
 * a later page's links by one burst. It is FIFO with no eviction, deliberately: a dropped entry
 * would leave the probe waiting on an answer nobody was going to ask for.
 */
const PROBE_CONCURRENCY = 8;

let probeSlots = PROBE_CONCURRENCY;
const probeQueue: (() => void)[] = [];

async function withProbeSlot<T>(run: () => Promise<T>): Promise<T> {
  if (probeSlots > 0) probeSlots -= 1;
  else await new Promise<void>((resolve) => probeQueue.push(resolve));
  try {
    return await run();
  } finally {
    const next = probeQueue.shift();
    // Hand the slot straight over rather than releasing and re-taking it: a wake-up that has to wait
    // for a microtask would let a later arrival jump the queue.
    if (next === undefined) probeSlots += 1;
    else next();
  }
}

/**
 * Did any of the candidates exist?
 *
 * **A miss is only reported when every candidate reported a miss.** A missing filesystem seam, an
 * unreachable machine, a refusal — anything that leaves the answer *unknown* — makes the whole
 * result unknown rather than missing, because the candidate that came back unknown may have been
 * the file. That distinction is what keeps a relay sharee's confirmed files linked.
 *
 * The candidates are asked **concurrently**, but answered in their own order: the result is the
 * first that exists, exactly as a sequential walk would have said, so "nearest root wins" is still
 * the rule. Running them together is worth it because a reference resolves against the cwd *and*
 * every root, and the roots that do not hold the file are the common case — those misses used to be
 * paid for one round trip at a time before the hit could even be asked about.
 */
async function probe(host: FileLinkHost, candidates: readonly string[]): Promise<ProbeResult> {
  // Every candidate goes out together; the answers are then read **in candidate order**, and the
  // walk stops at the first hit. So a link whose cwd holds the file settles as soon as that one
  // answer lands - a slower later candidate is never waited for - while a reference that is nowhere
  // still needs every answer before it can say so.
  const answers = candidates.map((candidate) =>
    withProbeSlot(async () => {
      try {
        return await host.stat(host.machineId, candidate);
      } catch {
        // A stat that *threw* says nothing about the file - only that the seam failed.
        return undefined;
      }
    }),
  );
  let unknown = false;
  const missing: string[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const exists = await answers[i]!;
    if (exists === true) return { kind: "found", path: candidates[i]! };
    if (exists === undefined) unknown = true;
    else missing.push(candidates[i]!);
  }
  return unknown ? { kind: "unknown", missing } : { kind: "missing" };
}

/**
 * Resolve, then probe, remembering a **decided** answer and nothing else.
 *
 * An `unknown` writes to no cache at all — neither map — so the next reader asks again rather than
 * reading a negative nobody confirmed. Rejects are impossible by construction ({@link probe}
 * swallows what the seam throws), so the `.then` below is the only continuation.
 */
function verify(host: FileLinkHost, key: string, candidates: readonly string[]): Promise<ProbeResult> {
  const pending = PENDING.get(key);
  if (pending !== undefined) return pending;
  const run = probe(host, candidates).then((result) => {
    if (result.kind !== "unknown") {
      remember(key, result.kind === "found" ? result.path : undefined);
    }
    // Identity-checked: a settled probe removes itself and only itself, so a later one for the same
    // question — which `resetVerifiedFiles` can force in a test — is never dropped by its successor.
    if (PENDING.get(key) === run) PENDING.delete(key);
    return result;
  });
  PENDING.set(key, run);
  return run;
}

/**
 * Where a path is, asked the way {@link FileLink} asks - same key, same caches, same in-flight
 * probe - so a surface that needs the answer without drawing a link (a video an answer names,
 * `MentionedVideos.tsx`) never stats a file the link beside it is already asking about.
 *
 * The confirmed absolute path, `null` when the machine said nothing is there, or `undefined` when
 * it could not say.
 */
export async function confirmFile(host: FileLinkHost, candidates: readonly string[]): Promise<string | null | undefined> {
  if (candidates.length === 0) return undefined;
  const key = `${host.machineId}\u0000${candidates.join("\u0000")}`;
  const seen = answerFor(key);
  if (seen !== undefined) return seen.path;
  const result = await verify(host, key, candidates);
  return result.kind === "found" ? result.path : result.kind === "missing" ? null : undefined;
}

/** How long a "not there" is believed - the interval a surface re-asks on. */
export const MISSING_RECHECK_MS = MISSING_TTL_MS;

/**
 * One path, as a link - or as plain text when this machine does not have it.
 *
 * **Existence decides whether there is a link at all**, which is the rule that used to be the other
 * way round: the link was drawn on the grammar's say-so and a stat only muted its colour, so a path
 * nobody could open was still underlined, still clickable, and still pointed at by the cursor. The
 * reader is told the truth by what is *there*: a file this machine confirms opens and is
 * underlined; anything else is the words it was written as.
 *
 * Three things follow from asking the machine, and each is the reason for a piece of the shape
 * above. The answer is not available at render time, so the text draws plain first and the
 * underline appears when the answer does - never a spinner, never a broken link, and a check that
 * fails or hangs leaves prose. The answer is cached both ways, so a transcript that repeats a path
 * asks once. And it is asked about several candidates in order, because a reading of *where* the
 * writer meant is a guess only the filesystem can settle.
 *
 * `unverified` is the escape hatch for a caller that already holds a file rather than a reading of
 * one - see {@link FileLinkProps.unverified}. It skips the question entirely, and the link is drawn.
 */
export function FileLink({
  target,
  unverified = false,
  fallbackTooltip,
  children,
}: {
  target: FileRef;
  unverified?: boolean;
  /** Full path tooltip to show even when the file cannot be verified/opened (e.g. archived or deleted). */
  fallbackTooltip?: string;
  children: ReactNode;
}) {
  const t = useT();
  const host = useFileLinkHost();
  const candidates = useMemo(
    () => (host === undefined ? [] : resolveCandidates(target, host.scope)),
    [host, target],
  );
  /*
    Keyed on the **candidates** rather than on the spelling alone, and the machine in front of them.
    A spelling is not a question: `src/App.tsx` under session A's cwd and the same words under
    session B's are two different files, and a cache that merged them would hand one conversation
    the other's answer — a confirmed file that opens the wrong path, or a miss that hides a real
    one. The resolved list *is* the question, so it is the key. The machine stays in it because a
    transcript can be read beside another machine's, where the same absolute path is another file
    again.
  */
  const key = useMemo(
    () => (host === undefined ? undefined : `${host.machineId}\u0000${candidates.join("\u0000")}`),
    [host, candidates],
  );
  /*
    **The answer carries its key.** `found` is not "the file this link has" but "what was learned
    about *this* question", so a link whose target or machine changes renders from the new question
    rather than from the last one's answer — without this, a component reused across two paths would
    draw the second one's label over the first one's `absolute` until its own check landed, and a
    link that is not clickable would be.
  */
  const [answer, setAnswer] = useState<{ key: string; path: string | null } | undefined>(() => {
    if (key === undefined || unverified) return undefined;
    const seen = answerFor(key);
    return seen === undefined ? undefined : { key, path: seen.path };
  });
  const [failure, setFailure] = useState<string | undefined>();
  const [offerRegisterFolder, setOfferRegisterFolder] = useState(false);
  const [registeringFolder, setRegisteringFolder] = useState(false);
  const [confirmingRun, setConfirmingRun] = useState(false);

  useEffect(() => {
    if (unverified || host === undefined || key === undefined || candidates.length === 0) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /*
      What is currently on screen for **this** key, carried in the closure chain rather than read off
      the render this effect belongs to.

      A closure over the `answer` state would be stale by exactly one settle: this effect does not
      re-run when `answer` changes, so a re-check that confirmed a miss and a later one that came
      back unknown would resurrect the original positive — a file the machine had already said is
      gone. A plain local, reassigned on every settle, is the value the last settle actually wrote.
    */
    let shown: string | null | undefined;

    /*
      **`unknown` is not `missing`, but it is not a licence to keep a denied path either.** The rule
      is about the *path*, not the probe: a candidate that answered `false` inside an unknown probe
      has been denied, so a link shown at that exact candidate goes with it. Anything the unknown
      probe could not rule out leaves what is on screen alone.

      The re-check is then scheduled from the answer that resulted, so **the TTL is a timer rather
      than a thing only consulted when the effect happens to re-run**: `host`, `target` and
      `candidates` are stable for a transcript nobody is editing, so nothing would otherwise revisit
      a path that was missing when it was first read — and the `Write` two messages later would
      never bring its underline back.
    */
    const settle = (next: ProbeResult): void => {
      if (!alive) return;
      timer = undefined;
      const kept =
        typeof shown === "string" && next.kind === "unknown" && !next.missing.includes(shown)
          ? shown
          : next.kind === "found"
            ? next.path
            : next.kind === "missing"
              ? null
              : // Unknown, and the shown path was among the denied: nothing is known and nothing
                // may be claimed, so the link goes rather than being carried on a stale answer.
                shown === null
                ? null
                : undefined;
      shown = kept;
      setAnswer(kept === undefined ? undefined : { key, path: kept });
      if (kept !== undefined) {
        timer = setTimeout(tick, kept === null ? MISSING_TTL_MS : EXISTS_TTL_MS);
      }
    };

    /** Ask again. A positive stays on screen while this runs; a negative has nothing to keep. */
    const tick = (): void => {
      if (!alive) return;
      void verify(host, key, candidates).then(settle);
    };

    const seen = answerFor(key);
    if (seen !== undefined) {
      shown = seen.path;
      setAnswer({ key, path: seen.path });
      // The remainder of the cached answer's life, not a fresh one — see `answerFor`.
      const ttl = seen.path === null ? MISSING_TTL_MS : EXISTS_TTL_MS;
      timer = setTimeout(tick, Math.max(0, ttl - seen.age));
      return () => {
        alive = false;
        if (timer !== undefined) clearTimeout(timer);
      };
    }
    void verify(host, key, candidates).then(settle);
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [unverified, host, key, candidates]);

  /*
    **An unknown answer never takes a link away.** The live effect's `settle` reads the previous
    answer for that case, and this reads the cache for a key the component has not settled on yet —
    a link whose target changed shows the new question's cached answer rather than flashing back to
    prose for a frame. That read is a `Map` lookup on a module-level cache and mutates nothing; the
    only thing in it that varies is the clock, which is what the TTL is about.
  */
  const settled =
    key === undefined || unverified
      ? undefined
      : answer !== undefined && answer.key === key
        ? answer.path
        : (answerFor(key)?.path ?? undefined);

  /*
    `unverified` is the escape hatch for a caller that already holds a file rather than a reading of
    one — the `Edit` / `Write` tool call's own `file_path`, which `ToolCall.tsx` takes from the
    vendor's schema. That path is the file the tool acted on, so it links whether or not this machine
    can be asked about it: an agent writes into a path this client cannot stat precisely when the
    reader most wants to look. The check is not *skipped* so much as never asked, and the first
    candidate is what opens.
  */
  const absolute = unverified ? candidates[0] : (settled ?? undefined);
  if (absolute === undefined || host === undefined) {
    if (fallbackTooltip !== undefined) {
      const resolvedFallback =
        candidates[0] !== undefined ? formatFileTargetPath(candidates[0], target) : fallbackTooltip;
      return (
        <FilePathTooltip label={resolvedFallback} side="top" anchorClassName="inline" dismissOnPointerLeave>
          <span data-cadre-file-mention={resolvedFallback}>{children}</span>
        </FilePathTooltip>
      );
    }
    return <>{children}</>;
  }

  const scope = classifyPath(absolute, host.scope);
  const outside = scope === "outside";
  const fullPath = formatFileTargetPath(absolute, target);
  const tooltipLabel = failure
    ? failure
    : outside
      ? `${fullPath} · ${t("session.transcript.fileOutside", {
          folder: containingFolder(absolute),
          machine: host.machineName,
        })}`
      : fullPath;

  const surfaceFailure = (message: string, error?: unknown) => {
    setFailure(message);
    reportWorkbenchProblem(message, error ?? message);
  };

  const click = () => {
    setFailure(undefined);
    setOfferRegisterFolder(false);
    const position =
      target.line === undefined
        ? undefined
        : { line: target.line, ...(target.column === undefined ? {} : { column: target.column }) };
    void host.open(host.machineId, absolute, position).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      const denied = (error as { denied?: unknown } | undefined)?.denied;
      const isOutsideRefusal =
        denied === "outside-roots" ||
        /outside|not inside any root|NoPermissions|EACCES/i.test(reason);
      if (outside && isOutsideRefusal) {
        setOfferRegisterFolder(Boolean(host.registerProject));
        surfaceFailure(
          `Outside granted project roots (${containingFolder(absolute)}). Only files touched by the agent or inside a registered project can be opened.`,
          error,
        );
        return;
      }
      surfaceFailure(
        t("session.transcript.fileOpenFailed", {
          reason,
        }),
        error,
      );
    });
  };

  const registerAndOpen = () => {
    if (!host.registerProject || registeringFolder) return;
    setRegisteringFolder(true);
    const folder = containingFolder(absolute);
    void host
      .registerProject(host.machineId, folder)
      .then(() => {
        setOfferRegisterFolder(false);
        setFailure(undefined);
        click();
      })
      .catch((error: unknown) => {
        surfaceFailure(
          t("session.transcript.fileOpenFailed", {
            reason: error instanceof Error ? error.message : String(error),
          }),
          error,
        );
      })
      .finally(() => setRegisteringFolder(false));
  };

  const revealNative = () => {
    const native = host.native;
    if (native === undefined || native.unavailable !== undefined) return;
    setFailure(undefined);
    void native.reveal(absolute).catch((error: unknown) => {
      surfaceFailure(
        t("session.transcript.fileOpenFailed", {
          reason: error instanceof Error ? error.message : String(error),
        }),
        error,
      );
    });
  };

  const openNative = (allowExecutable: boolean) => {
    const native = host.native;
    if (native === undefined || native.unavailable !== undefined) return;
    setFailure(undefined);
    void native.open(absolute, allowExecutable).catch((error: unknown) => {
      if (!allowExecutable && isExecutableRefusal(error)) {
        setConfirmingRun(true);
        return;
      }
      surfaceFailure(
        t("session.transcript.fileOpenFailed", {
          reason: error instanceof Error ? error.message : String(error),
        }),
        error,
      );
    });
  };

  return (
    <span data-cadre-file-link-wrap="" className="relative inline">
      <FilePathTooltip label={tooltipLabel} side="top" anchorClassName="inline" dismissOnPointerLeave>
        <button
          type="button"
          data-cadre-file-link={absolute}
          data-cadre-file-scope={scope}
          data-cadre-file-unverified={unverified ? "" : undefined}
          onClick={click}
          onContextMenu={(event) => {
            registerFileLinkContextTarget(event, {
              path: absolute,
              native: host.native,
              openInCadre: click,
              onFailure: (message) => {
                if (message === undefined) setFailure(undefined);
                else surfaceFailure(message);
              },
              onConfirmRun: () => setConfirmingRun(true),
            });
          }}
          /* `-my-0.5 py-0.5` and no horizontal padding, for the reason `MentionedText` records: a
             trigger inside a paragraph must not re-space the paragraph, and padding beside a word read
             as a double space because the text run after it already begins with the writer's own. */
          className={cn(
            "-my-0.5 rounded py-0.5 text-left underline decoration-dotted underline-offset-2 hover:decoration-solid",
            FOCUS_RING,
            "text-inherit",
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
      </FilePathTooltip>
      {offerRegisterFolder && host.registerProject ? (
        <button
          type="button"
          data-cadre-register-folder={containingFolder(absolute)}
          disabled={registeringFolder}
          onClick={registerAndOpen}
          className="ml-1.5 inline-flex items-center rounded border border-border px-1.5 py-0.5 text-2xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
        >
          {registeringFolder ? "Registering…" : "Register folder as project"}
        </button>
      ) : null}
      {failure ? (
        <span role="alert" className="ml-1.5 text-2xs text-destructive">
          {failure}
        </span>
      ) : null}
      <FileRunConfirmDialog
        path={absolute}
        open={confirmingRun}
        onClose={() => setConfirmingRun(false)}
        onReveal={revealNative}
        onRun={() => openNative(true)}
      />
    </span>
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
