import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionEventMsg } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { Button } from "./ui/button.js";
import { PathPicker } from "./PathPicker.js";
import { useT } from "../i18n/index.js";
import { requestSearch } from "../search/intent.js";
import { subagentsOf } from "../store/subagents.js";
import { openSubagent as openSubagent_ } from "./openSubagent.js";
import { sessionTitle } from "./session-list.js";
import { agentBoard, joinSubagents } from "./transcript/board.js";
import { openWorkspacePage } from "./workspacePages/route.js";
import { FOCUS_RING_ROW } from "./ui/focus.js";

const NO_EVENTS: SessionEventMsg[] = [];

/** Product names, untranslated - the same table `SubagentStrip` and `SessionPanel` keep. */
const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * What the file previewer shows before there is a file in it.
 *
 * The previewer opens from **Split Editor** whether or not anything is open (`previewColumn.ts`),
 * which is the whole point of the feature - so this is not a decoration for a rare state, it is the
 * first thing every user of the button sees. It therefore has to do two things: say why the column
 * is empty, and offer the one way out of it, since this app has no file tree (`views.tsx`
 * deregisters the Explorer) and nothing else in the GUI opens a file.
 */

/** The two calls opening a picked file takes, injected so the order below can be tested. */
export interface PreviewOpen {
  /** `registerWorkspaceRoot` - the `cadre://` provider refuses anything outside a root. */
  registerRoot(machineId: string, root: string): Promise<string | undefined>;
  openFile(machineId: string, path: string): Promise<void>;
}

/**
 * The folder a path is in, in either spelling.
 *
 * Both separators are cut on, rather than the machine's own: the path came from that machine's
 * `browseDir`, so it is already in that machine's spelling, and asking which one it was would only
 * be a way to get it wrong. A drive root keeps its trailing slash (`C:\a.ts` -> `C:\`), because
 * `C:` alone is "the current directory on C:" and not a folder.
 */
export function parentDirectory(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (cut < 0) return path;
  if (cut === 0) return path.slice(0, 1);
  const parent = path.slice(0, cut);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
}

/**
 * Register the folder, **then** open the file. Never the other way round.
 *
 * `CadreFileSystemProvider` answers `NoPermissions` for anything outside a registered root, and the
 * picker can walk anywhere on the machine - so a file chosen outside the project opens as an error
 * page unless its folder is registered first. The registration is not a grant: the daemon's own
 * sandbox is what decides, and it is unmoved by anything this client says (`services.ts`).
 *
 * A registration that did not happen stops the open. `registerWorkspaceRoot` answers `undefined`
 * rather than throwing when it registered nothing - an unknown machine, a path that normalizes
 * away - and going on regardless would reach the user as `NoPermissions`, which reads as the
 * daemon refusing a file it was in fact never asked for.
 */
export async function openPickedFile(machineId: string, path: string, deps: PreviewOpen): Promise<void> {
  const folder = parentDirectory(path);
  const registered = await deps.registerRoot(machineId, folder);
  if (!registered) throw new Error(`Could not read ${folder} on this machine.`);
  await deps.openFile(machineId, path);
}

/**
 * Asking for global search, injected for the same reason {@link PreviewOpen} is.
 *
 * It opens the search page over this column and focuses its box - the same pair `Ctrl+Shift+F`
 * sends, for the same reason: the page has to be on screen and the box has to be told what to do.
 * The button stays because this empty column is where a user with no chat open goes looking, and a
 * pointer to the feature costs a row.
 *
 * Unscoped deliberately, even though this component knows the active chat: the button says *all
 * chats*, and quietly prefilling `in:<this session>` would make it do the narrower thing its label
 * denies. Scoping is what the `in:` token is for, and the bar offers it by completion.
 */
export type PreviewSearch = () => Promise<void>;

const workbenchSearch: PreviewSearch = async () => {
  openWorkspacePage("search");
  requestSearch({ query: "", run: false });
};

/** The real pair, imported lazily so a jsdom test of this component never loads the workbench. */
const workbenchOpen: PreviewOpen = {
  async registerRoot(machineId, root) {
    const { registerWorkspaceRoot } = await import("../workbench/services.js");
    return registerWorkspaceRoot(machineId, root);
  },
  async openFile(machineId, path) {
    const { openFileEditor } = await import("../workbench/services.js");
    await openFileEditor(machineId, path);
  },
};

export function PreviewEmpty({
  open = workbenchOpen,
  search = workbenchSearch,
  openSubagent = openSubagent_,
}: {
  open?: PreviewOpen;
  search?: PreviewSearch;
  /** Opens a subagent's tab in this column. Injected so the tests need no workbench. */
  openSubagent?: (sessionId: string) => void | Promise<void>;
}) {
  const t = useT();
  const session = useSessionState((state) =>
    state.activeSessionId === undefined ? undefined : state.sessions.get(state.activeSessionId),
  );
  /**
   * Every subagent of the active chat, running or not - this column is where a subagent opens, so
   * its empty state is where the whole list lives (spec §2.5). The strip under the chat's board shows
   * only what is running; a finished delegation is still worth reading, and this is the one place it
   * is listed. Empty when the chat has none, and the section below is omitted rather than rendered
   * bare: the page is the previewer's empty state first.
   */
  const subagents = useSessionState(useShallow((state) =>
    state.activeSessionId === undefined ? [] : subagentsOf(state.sessions.values(), state.activeSessionId),
  ));
  const transcripts = useSessionState((state) => state.transcripts);
  /**
   * Which children are still running, by the parent's own account - the same join the strip under
   * the board reads (`joinSubagents`). A child's summary cannot say: no probe knows a subagent, so a
   * mirror's `state` reads `dead` whatever the agent is doing. The parent's transcript can: its spawn
   * call has returned, or it has not.
   */
  const parentEvents = useSessionState((state) =>
    state.activeSessionId === undefined ? NO_EVENTS : state.transcripts.get(state.activeSessionId) ?? NO_EVENTS,
  );
  const listed = useMemo(
    () => joinSubagents(agentBoard(parentEvents), subagents).reverse(),
    [parentEvents, subagents],
  );
  /**
   * The machine being browsed, **captured when the picker opens** rather than read when a row is
   * clicked. The rows on screen were listed from one machine, and the active chat can change while
   * the picker is up - a session ending, another taking focus - so reading it late would register
   * and open one machine's path against a different machine, where that path is either missing or,
   * worse, a different file of the same name.
   */
  const [picking, setPicking] = useState<{ machineId: string; cwd?: string } | undefined>();
  const [error, setError] = useState<string | undefined>();

  /*
   * The picker browses *a machine*, and with no chat open there is no machine to browse - so the
   * button says why it cannot be pressed instead of opening a picker aimed at nothing. This is the
   * cold-start state, not an exotic one: the previewer can be opened before any chat is.
   */
  const machineId = session?.machineId;

  async function choose(machine: string, path: string): Promise<void> {
    setPicking(undefined);
    setError(undefined);
    try {
      await openPickedFile(machine, path, open);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  return (
    <div
      data-cadre-preview-empty
      // Scrolls, and centres only what fits: auto margins on the first and last child centre a short
      // group, and a tall one (many subagents, a short split) starts at the top and scrolls, where
      // `justify-center` pushed its head, and its actions, out of the clipped pane.
      className="flex h-full w-full flex-col items-center gap-3 overflow-y-auto p-6 text-center scrollbar-monaco [&>*:first-child]:mt-auto [&>*:last-child]:mb-auto"
    >
      {session !== undefined && subagents.length > 0 ? (
        <section
          data-testid="preview-subagents"
          aria-label={t("session.subagents.allTitle", { title: sessionTitle(session, transcripts) })}
          className="mb-2 w-full max-w-[48ch] rounded-md border border-border text-left text-xs"
        >
          <h2 className="truncate border-b border-border px-2 py-1 text-muted-foreground">
            {t("session.subagents.allTitle", { title: sessionTitle(session, transcripts) })}
          </h2>
          <ul role="list" className="px-2 py-1">
            {/* Newest first: the one just started is the one being looked for. */}
            {listed.map(({ child, running }) => (
              <li key={child.sessionId}>
                <button
                  type="button"
                  data-testid="preview-subagent-row"
                  data-session-id={child.sessionId}
                  onClick={() => void openSubagent(child.sessionId)}
                  className={`flex min-h-6 w-full items-center gap-2 rounded-sm px-1 py-0.5 text-left hover:bg-accent ${FOCUS_RING_ROW}`}
                >
                  <span className="shrink-0 text-muted-foreground">{VENDOR_LABELS[child.vendor] ?? child.vendor}</span>
                  <span className="truncate">{sessionTitle(child, transcripts)}</span>
                  <span className="ml-auto shrink-0 text-muted-foreground">
                    {running ? t("session.subagents.statusRunning") : t("session.subagents.statusEnded")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p className="text-sm text-foreground">{t("misc.previewEmpty.noFileOpen")}</p>
      <p className="max-w-[36ch] text-xs text-muted-foreground">
        {t("misc.previewEmpty.filesAppearHere")}
      </p>
      <Button
        variant="outline"
        size="sm"
        disabled={machineId === undefined}
        onClick={() =>
          setPicking(machineId === undefined ? undefined : { machineId, ...(session?.cwd ? { cwd: session.cwd } : {}) })
        }
      >
        {t("misc.previewEmpty.chooseFile")}
      </Button>
      {machineId === undefined ? (
        <p className="text-xs text-muted-foreground">{t("misc.previewEmpty.needChat")}</p>
      ) : null}
      {/*
        The other thing this column can hold, advertised where the column is empty. Search needs no
        machine and no open chat - it asks every reachable daemon - so it stays enabled in exactly
        the cold-start state that disables the picker above, which is when a way out is worth most.
      */}
      <Button
        variant="ghost"
        size="sm"
        data-cadre-preview-search
        onClick={() =>
          void search().catch((failure: unknown) => {
            setError(failure instanceof Error ? failure.message : String(failure));
          })
        }
      >
        {t("search.panel.title")}
      </Button>
      {error ? (
        <p role="alert" className="w-full max-w-[36ch] text-xs text-destructive [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : null}
      {picking ? (
        <PathPicker
          machineId={picking.machineId}
          select="file"
          {...(picking.cwd ? { initialPath: picking.cwd } : {})}
          onSelect={(path) => void choose(picking.machineId, path)}
          onCancel={() => setPicking(undefined)}
        />
      ) : null}
    </div>
  );
}
