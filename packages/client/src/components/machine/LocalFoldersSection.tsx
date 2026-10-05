import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { addFolder } from "../addFolder.js";
import { removeFolder } from "../removeFolder.js";
import { claimProjectName, type FolderClaim } from "../folderClaims.js";
import { folderName, normalizePath } from "../machine-overview.js";
import { isHere as isHereRule } from "../project/projectSource.js";
import { useMachineWritable } from "../MachinePermissionIcon.js";
import { DetectedFoldersDialog } from "./DetectedFoldersDialog.js";
import { MachineAccessNotice } from "./MachineAccessNotice.js";
import { MoveFolderConfirm } from "../MoveFolderConfirm.js";
import { PathPicker } from "../PathPicker.js";
import { Button } from "../ui/button.js";
import { useChatListModel } from "../use-chat-list.js";
import { SECTION_LABEL } from "../ui/typography.js";

/**
 * "These are the folders I work in on this machine" -- the answer design 2026-08-21 §3.4 gives to a
 * question that previously had no place to be asked. A block of the General section since design
 * 2026-09-02, under the machine's name: it was a rail entry of its own, which left "General" a page
 * with one field on it and put the substantive half of "what is this machine" third in the rail.
 *
 * Three ways in, in descending order of how much the user has to know: what is already registered,
 * what CADRE can see work happening in, and the browser for everything else. The middle one is the
 * point of the section -- a mirrored `claude` run is how a folder usually becomes interesting, and
 * the chat list has been showing those paths all along without offering any way to keep one.
 *
 * **The detected list is a dialog, not a list on the page.** It used to be rendered here, capped at
 * six with a "Show all": on a machine somebody has actually used it is not a handful -- seventeen,
 * on the machine that prompted the cap, including a drive root and a temp directory -- and even
 * folded it sat between the registered list and Browse as a wall of folders the reader had one
 * `claude` run in eighteen months ago. Behind a button it can afford to be the whole list, with a
 * filter, a sort and a grouping instead of a cap; see {@link DetectedFoldersDialog}.
 *
 * Every add goes through {@link addFolder}, so the one-folder-one-project rule (D1) is applied here
 * exactly as it is from the composer and the project dropdown. In a purely local context that check
 * never produces a confirm, and `MoveFolderConfirm` below simply never renders -- see `addFolder`'s
 * own note on why that is correct rather than a missing case.
 */
export function LocalFoldersSection({ machineId, machineName }: { machineId: string; machineName: string }) {
  const t = useT();
  const controller = useController();
  /**
   * Whether this page may change anything here -- the relay's own `write`, never a rule derived from
   * ownership or a workspace role. See {@link useMachineWritable}.
   *
   * Every control below is gated on it rather than left to fail: a folder registered against a
   * machine you may only read is refused by that machine's daemon, so the button was an offer this
   * client had no standing to make, and the reader met the permission as a red line after the click.
   */
  const writable = useMachineWritable(machineId);
  const allProjects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const org = useSessionState((s) => s.org);
  // Scopes the claim check: a folder held by a *different* workspace is not a conflict (00008).
  const workspaceId = useSessionState((s) => s.active.workspaceId);

  /*
   * `"local"` counts as this machine, and dropping that is how folders go missing.
   *
   * `project.add` files a project under whatever `machineId` the *client* sent -- the daemon stores
   * it verbatim (`host.rs` -> `projects/manager.rs`) rather than stamping its own. Every client
   * built before the row learned its real id sent `"local"`, so folders registered then are filed
   * under that name and nothing re-files them.
   *
   * Matching only the adopted cuid therefore takes them off this page entirely: not moved to
   * Discovered either, because `byPath` still sees the path as claimed, so the row vanishes with no
   * Remove anywhere and the folder cannot be un-registered by the person who registered it. The two
   * spellings denote one machine here -- this section is only ever rendered for the local daemon --
   * so both are read. New registrations use the adopted id; this is what keeps the old ones
   * reachable, including reachable enough to delete.
   */
  const isThisMachine = useCallback(
    (id: string) => isHereRule("local", machineId, id),
    [machineId],
  );
  const registered = useMemo(
    () => allProjects.filter((project) => isThisMachine(project.machineId)),
    [allProjects, isThisMachine],
  );
  /*
    The chat list's own answer, filtered to this machine, rather than a second derivation.

    This section originally computed the set itself, because the track that exposed it was landing in
    parallel. Two spellings of "which folders are unregistered" is one too many: the interesting rules
    live in `buildChatListModel` -- a session inside a *subtree* of a claimed folder belongs to that
    folder, an org checkout claims a path even where the machine has no daemon project for it, and a
    folder held by a workspace that is not the active one is not free -- and a copy would drift on
    exactly those.

    `discovered` is per machine and does not depend on the active project, which is what makes it
    usable from here; see `DiscoveredFolder`.
  */
  const chatList = useChatListModel();
  const discovered = chatList.discovered;
  /**
   * The org project a folder registered here gets filed under, when there is one.
   *
   * **Without it this section only did half the job**, and did it silently: `addFolder` returns as
   * soon as the daemon has the folder when no `orgProject` is named, so in a workspace the folder was
   * registered on the machine and *no checkout was created*. It showed up in Registered at once (the
   * daemon's own lifecycle event), disappeared on the next launch (the client rebuilds from the org
   * tree, which had never heard of it), and collected no sessions -- a mirrored session is matched to
   * a project by its `cwd` against **checkout** paths, so a folder with no checkout can never gather
   * any.
   *
   * `active.orgProject` rather than a new control, because `DraftPanel` already files a spawn under
   * exactly this and "which project is this window on" must not have two answers. `undefined` in a
   * local context, where the daemon project *is* the project and there is nothing to file under.
   */
  const orgProject = chatList.active?.orgProject;
  const discoveredHere = useMemo(
    () => discovered.filter((folder) => folder.machineId === machineId),
    [discovered, machineId],
  );

  const [browseOpen, setBrowseOpen] = useState(false);
  const [detectedOpen, setDetectedOpen] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();

  /**
   * The adds in flight, by normalized path -- a ref, and mirrored into state only for rendering.
   *
   * The ref is the one that decides, because the guard has to be *synchronous*. A `useState` set
   * would be read from the render that queued the click, so an Add clicked twice, or a row's Add
   * followed by a Browse to the same folder, would both see an empty set and send two
   * registrations for one path. `addFolder` cannot catch that either: both calls claim-check against
   * the same `allProjects` snapshot, so both see `free`.
   *
   * Per path rather than one scalar, so a slow add does not disable the other rows and a second
   * finishing first does not re-enable the first.
   */
  const inFlight = useRef(new Set<string>()).current;
  const [busy, setBusy] = useState<readonly string[]>([]);

  /**
   * The move confirm, and the promise `addFolder` is waiting on.
   *
   * The decision has to be awaited *in the middle* of the add -- after the claim is known, before
   * anything is sent -- so the callback cannot be a plain predicate. Holding the `resolve` beside
   * the claim is what lets a click on either button finish a call that is already running.
   */
  const [confirm, setConfirm] = useState<{ claim: FolderClaim; path: string }>();
  /**
   * The same `resolve`, reachable from cleanup.
   *
   * Unmounting while the confirm is open -- closing machine settings, or the machine row going away
   * underneath it -- would otherwise abandon the promise forever: the only resolvers were the two
   * dialog buttons, which are gone with it, so the parked `addFolder` never returns and never runs
   * its `finally`. Cleanup answers it as a decline, which is the same thing the user did by closing.
   */
  const parked = useRef<((moved: boolean) => void) | undefined>(undefined);
  const settle = useCallback((moved: boolean) => {
    parked.current?.(moved);
    parked.current = undefined;
    setConfirm(undefined);
  }, []);
  useEffect(() => () => settle(false), [settle]);
  /*
    Everything transient goes back to rest when the page changes machine: both dialogs, the move
    confirm (declined, as closing it would), and the outcome line. The page is keyed on `machineId`
    by its host, so this is usually a remount and the state resets on its own -- but a caller that
    renders this section off a *reassigned* machine id would otherwise carry one machine's open
    dialog, or the sentence about a folder it registered, over to the next machine's page. Raised
    by an independent review; the confirm and the notice were the two it found still standing.
  */
  useEffect(() => {
    setBrowseOpen(false);
    setDetectedOpen(false);
    setNotice(undefined);
    settle(false);
  }, [machineId, settle]);

  const confirmMove = useCallback(
    (path: string) => (claim: FolderClaim) =>
      new Promise<boolean>((resolve) => {
        parked.current = resolve;
        setConfirm({ claim, path });
      }),
    [],
  );

  const add = useCallback(
    async (path: string) => {
      // Belt as well as braces. Every route in is disabled below, so reaching this is a bug rather
      // than a user action -- but `add` is also the `PathPicker`'s callback, and a picker left open
      // while an access refresh arrives would otherwise finish a registration the page has since
      // stopped offering.
      if (!writable) return;
      setNotice(undefined);
      /*
       * A path the list above already holds is *not* an add. Browsing to a folder you registered
       * last week is an ordinary way to arrive at it, and letting it through would hand `addFolder`
       * a folder held by an org project with no org project named as the target -- which is a
       * move-out-of-that-project confirm for someone who only wanted the folder they already have.
       */
      if (registered.some((project) => normalizePath(project.path) === normalizePath(path))) {
        setNotice(t("machine.folders.alreadyRegistered", { path }));
        return;
      }
      const key = normalizePath(path);
      if (inFlight.has(key)) return;
      inFlight.add(key);
      setBusy([...inFlight]);
      try {
        const outcome = await addFolder(
          { machineId, path, ...(orgProject === undefined ? {} : { orgProject }) },
          { projects: allProjects, org, workspaceId },
          controller,
          confirmMove(path),
        );
        /*
          The answer, reported rather than discarded.

          `ProjectRegistry::add` registers a folder's **repository root**, so the folder that ends up
          registered is often not the one that was picked -- and when that root is already registered
          the daemon answers with the project holding it, same `projectId`, which the store writes
          over itself. Nothing in the list moves. Discarding the outcome here is what made that a
          closed dialog and total silence; comparing the two paths is the only way to tell the reader
          which of the two things happened.

          `registered` is the pre-click snapshot from this render, which is exactly what "was it
          already there" needs to ask about.
        */
        if (outcome.kind === "added" && normalizePath(outcome.path) !== normalizePath(path)) {
          const held = registered.find((project) => project.projectId === outcome.projectId);
          setNotice(
            held
              ? t("machine.folders.belongsToRegistered", { path, name: held.name, root: held.path })
              : t("machine.folders.registeredRoot", { path, name: folderName(outcome.path), root: outcome.path }),
          );
        }
      } catch (err) {
        setNotice(t("machine.folders.addFailed", { path, message: err instanceof Error ? err.message : String(err) }));
      } finally {
        inFlight.delete(key);
        setBusy([...inFlight]);
      }
    },
    [writable, registered, t, inFlight, machineId, allProjects, org, workspaceId, orgProject, controller, confirmMove],
  );

  return (
    <section
      aria-labelledby="machine-folders-heading"
      // The rule above is the seam between the name and the folders: one section, two halves, and
      // a reader scanning down should see where one stops without a second rail entry to say so.
      className="flex flex-col gap-3 border-t pt-4 text-sm"
    >
      <div className="flex flex-col gap-1">
        <h4 id="machine-folders-heading" className={SECTION_LABEL}>
          {t("machine.folders.heading")}
        </h4>
        <p className="text-xs text-muted-foreground">{t("machine.folders.lead", { machine: machineName })}</p>
      </div>
      {/* Once, at the top, rather than a tooltip on each disabled control: a page of greyed-out
          buttons with nothing saying why reads as a broken page. */}
      <MachineAccessNotice machineId={machineId} />

      <div className="flex flex-col gap-1">
        {registered.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("machine.folders.registeredEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {registered.map((project) => (
              <li key={project.projectId} className="flex items-center gap-2 rounded-md bg-accent px-2 py-1">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{project.name}</span>
                  <span className="block break-all font-mono text-xs text-muted-foreground">{project.path}</span>
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!writable}
                  aria-label={t("machine.folders.removeAria", { path: project.path })}
                  /*
                    **Both records, not just the daemon's.** `project.remove` unregisters the folder
                    on the machine; the org project keeps a checkout row naming `(machineId, path)`,
                    and `candidatePaths` reads exactly that — so removing a folder used to leave the
                    sidebar drawing a host row for a machine with no sessions and no project, named
                    by its raw id when the machine was outside the roster. The mirror image of the
                    half-job `orgProject` above was added to fix on the way in.

                    The daemon call is not awaited and the failure is only reported: by the time the
                    checkout call can fail the folder really is gone from the machine, so undoing the
                    removal to keep the two in step would be the wrong repair.
                  */
                  onClick={() => {
                    void removeFolder(
                      {
                        machineId,
                        projectId: project.projectId,
                        path: project.path,
                        ...(orgProject === undefined ? {} : { orgProject }),
                      },
                      controller,
                    ).catch(() => setNotice(t("machine.folders.checkoutNotRetracted")));
                  }}
                >
                  {t("machine.folders.remove")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={!writable} onClick={() => setBrowseOpen(true)}>
            {t("machine.folders.browse")}
          </Button>
          {/*
            Disabled when there is nothing to show -- a dialog that opens onto an empty list is a
            click that answers nothing. The count is not on the label: the dialog is one click away
            and says how many.
          */}
          <Button
            variant="outline"
            size="sm"
            disabled={!writable || discoveredHere.length === 0}
            onClick={() => setDetectedOpen(true)}
          >
            {t("machine.folders.detected")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("machine.folders.addHint")}
          {/*
            The reason the second button is grey, on the page rather than in a `title`: a disabled
            control takes no focus and a tooltip needs a pointer, so a `title` alone leaves a keyboard
            or screen-reader user with a dead button and no sentence. Raised by an independent review.
          */}
          {discoveredHere.length === 0 ? <> {t("machine.folders.detectedNone")}</> : null}
        </p>
      </div>

      {/*
        Hidden while the detected dialog is up, which renders the same line itself: the dialog is
        modal, so this copy would be `aria-hidden` anyway, and when it closes the line appears here
        once rather than having been announced twice.
      */}
      {notice && !detectedOpen ? (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      ) : null}

      {/*
        `PathPicker`, never a native folder dialog (D8). It browses *the machine* over the protocol,
        so it is the only route that answers for a box reached over the relay -- and the webview is
        deliberately granted no filesystem permission at all.
      */}
      {browseOpen ? (
        <PathPicker
          machineId={machineId}
          machineName={machineName}
          select="directory"
          onSelect={(path) => {
            setBrowseOpen(false);
            void add(path);
          }}
          onCancel={() => setBrowseOpen(false)}
        />
      ) : null}

      {/*
        Stays open across adds, so several folders can be registered in one visit: a row leaves the
        list when the store confirms the project, exactly as the on-page list used to. The notice is
        handed in as well as shown above, because while this is open the page is behind it.
      */}
      {detectedOpen ? (
        <DetectedFoldersDialog
          machineName={machineName}
          folders={discoveredHere}
          writable={writable}
          busy={busy}
          {...(notice === undefined ? {} : { notice })}
          onAdd={(path) => void add(path)}
          onClose={() => setDetectedOpen(false)}
        />
      ) : null}

      {confirm ? (
        <MoveFolderConfirm
          path={confirm.path}
          holder={claimProjectName(confirm.claim) ?? ""}
          onCancel={() => settle(false)}
          onConfirm={() => settle(true)}
        />
      ) : null}
    </section>
  );
}
