# Import projects into a shared workspace

**Status:** proposed, 2026-10-19. Owner decisions recorded below; awaiting approval of this design
before implementation. Reviewed once by Codex (`codex exec`). All six findings were folded in, and two
were verified against the code: the root widening and the per-workspace claims. Owner, 2026-10-19:
the root widening is a **warning, not a gate**, and is worded in folders, not repositories, since CADRE
is not git-only.

## Problem

The **Import projects** page (`ImportProjectsPage`, PRs #1337 and #1339) is local-only. It registers
this machine's detected session folders as local projects, and in a shared (relay) workspace it does
nothing and says so. A shared workspace needs its own flow, because it already has projects: a local
folder that is the workspace's `api` project should become *this machine's checkout of `api`*,
not a second project beside it. Importing also matters more there, since a folder that is a project
can publish its conversations to every member (`cadred::mirror::publish_scope`).

## Owner decisions (2026-10-19)

| Question | Decision |
|---|---|
| What an import does | **Attach or create.** A folder can be attached to an existing workspace project as this machine's checkout, or become a new workspace project. **Several folders can go into one project in one import**. |
| How a folder is matched to a project | **The reader always picks.** No automatic matching, by git remote or by name. |
| Who may import | **Anyone who may create projects** in the workspace: the existing `canWrite` rule (`owner`, `admin`, `member`; not `viewer`). |
| Auto register | **Never acts in a shared workspace.** Every attach or create is an explicit choice. |

## What exists to build on

All file paths are in `packages/client` unless they say otherwise.

- **Attaching a folder to an org project is already one call.** `addFolder(...)` with `orgProject` set
  (`components/addFolder.ts:118`):
  - registers the folder with this machine's daemon (`project.add`);
  - creates the checkout (`POST /projects/{id}/checkouts`) with the daemon project id;
  - handles a folder some other project already holds: it asks, moves it, and on a 409 retries once.

  `NewProjectPage`'s org path already uses this for a project made of several folders.
- **Creating a workspace project** is `controller.createOrgProject(workspaceId, name)`
  (`POST /workspaces/{id}/projects`). It is created empty, and its checkouts are added afterwards.
- **Permission:** `useAddProjectTarget()` (`components/project/addProjectTarget.ts`). It returns
  `{kind:"org", workspace}` only when the reader can write; the relay enforces the same rule
  (`services/api/internal/org/lattice.go:195`).
- **Which relay machine is this box:** `useThisMachineId()` / `selectBoundLocalMachineId`. Both read
  the daemon's relay binding and return `undefined` when this machine is not enrolled with this relay.
  **That is not enough on its own:** the binding is matched by relay URL, not by workspace. The relay
  creates a checkout only when the machine and the project are in the **same workspace**
  (`services/api/internal/org/checkouts.go:277`). So the page needs this machine's id **as a member of
  the target workspace** (from the workspace's machine roster). Without one it does nothing. See
  *Safety*.
- **The folders to offer:** this machine's detected session folders. **They cannot come from the
  relay.** The relay only receives conversations from folders that are already projects
  (`publish_scope`), so the folders this page exists to offer are exactly the ones it never sees.
  - `useDiscoveredLocalFolders` today reads the *active* context's sessions and returns nothing
    outside a local context, so the relay page needs a source that reads **the local context's** list.
    The store keeps a session map per context (`RelayContext.sessions`, `store/context.ts:254`).
  - **To confirm first, as the implementation's first task:** whether that local list stays current
    while a relay workspace is active, or whether the page must ask the local engine on open (a
    `session.list` against it). If the local engine is not running, the page says so and offers
    nothing.
  - **The candidates are not the local page's list.** `useDiscoveredLocalFolders` returns only
    folders *no local project holds*. Here, a folder that is already a local project (registered with
    this machine's daemon) but has no checkout in the target workspace is exactly what attaching is
    for. So the candidates are **every folder this machine's local sessions ran in, grouped as
    discovery groups them, plus this machine's registered local projects**. Then everything already a
    checkout of a project **in the target workspace** on this machine is removed.

## Design

### Where it lives

The same **Import projects** page, reached the same way: from the shared workspace's Start page, which
gets an **Import projects** link beside Create project. The link is shown only when
`useAddProjectTarget()` is `org` (the reader can write) and this machine is enrolled with the relay.

The page has the same frame as the local one: a scrolling list and a pinned action bar. It never shows
the Auto register switch. Instead, one line explains what an import does here: "Imported folders
become this machine's copy of a project in *Core*. Chats in them can be seen by the workspace's
members."

### The list

One row per detected local folder, with nothing ticked to start with (as on the local page). Each row
has:

- the tick box, the folder name and path, and its session count, as on the local page;
- a **destination** picker, which is the reader's choice:
  - **New project "<folder name>"** (the default once the row is ticked);
  - each existing project in the workspace, by name;
  - **New project…** with a typed name, so several folders can share one new project.

Several rows can name the same destination, and that is how several folders go into one project in
one import. When a row is ticked, the picker gets focus, so the choice is made rather than defaulted
unnoticed.

A short summary sits above the action bar, for example: "Attach 2 folders to *api* · create *notes*
with 1 folder."

### Importing

**A ticked subfolder is warned about, not blocked.** The engine may register a folder's detected
root rather than the folder itself (`ProjectRegistry::add` stores `detect.root`). That root is
whatever the folder's version-control provider reports: a git work tree, a Perforce client root, or
the folder itself when no provider claims it. Publication covers everything under that root. So when
the root the engine would register is **above** the ticked folder, the row shows a warning before
anything is sent: "This is a subfolder of `/work/game`. `/work/game` will be added, and chats from
anywhere under it can be seen in the workspace." The import goes ahead if the reader leaves it ticked.
The wording names folders only, never repositories, because the feature is not tied to any one
version-control system.

**Import selected (N)** runs the plan in order, one folder at a time:

1. Create each new project the plan names, once (`createOrgProject`).
2. For each ticked folder, call `addFolder` with `orgProject` set to its destination and `machineId`
   set to this machine's relay machine id. Its existing rules handle registering with the daemon,
   creating the checkout, and a folder another project already holds (confirmation, then move).
3. **Re-check before every mutation, not only before every folder.** `addFolder` itself awaits
   several steps: a confirmation, a checkout delete, the daemon registration, and the checkout create.
   `createCheckout` and `deleteCheckout` also resolve the active server *when called*
   (`controller.ts:6982`), so one folder could otherwise span two workspaces. The import therefore:
   - **captures its target**, the relay server, the workspace id and this machine's member id, when it
     starts, and sends every relay call to that captured target rather than to whatever is active;
   - re-checks, before each mutation, that the active workspace is still the target, the reader can
     still write (`canWrite`), and this machine is still a member;
   - settles any open confirmation as *cancel* when the reader navigates away.

   If a check fails, the import stops, and the folders not reached are reported as not imported.
4. **Results say what changed, not only what failed.** Each folder ends in one of these states:
   - attached;
   - already there;
   - cancelled (the reader declined a move);
   - not imported (stopped);
   - failed, with the reason, **and any side effect that did happen**. For example: "registered on this
     machine, but the checkout was refused", or "removed from *old*, but adding to *new* failed".

**Retry reuses what was made.** A new project the plan created keeps its id for the life of the page,
as `NewProjectPage` already does, so pressing Import again after a partial failure attaches to the
same `notes` rather than creating a second one. A new project that ends up with no folder is left in
place and reported. Deleting it automatically would hide that the create step succeeded.

### What is not in scope

- **Automatic matching** by git remote or by name. The owner chose that the reader always picks, and
  checkouts record no remote anyway (`OrgCheckoutInfo` has none).
- **Auto register** in a shared workspace.
- **Importing another machine's folders.** The page lists this machine's folders only. Attaching a
  folder on another machine remains a job for the project's own page.
- **A relay-side batch endpoint.** The plan runs as the existing per-folder calls do, so the server is
  unchanged.

## Edge cases

| Case | Behaviour |
|---|---|
| This machine is not enrolled with the relay | No link on the Start page. If the page is open anyway, it says the machine must be added to the workspace first. |
| The reader is a `viewer` | No link. If the page is open anyway, it is read-only and says why. |
| The org tree has not arrived (`pending`) | The page waits and shows a loading line. |
| A folder is already a checkout of a project in this workspace | Not listed. |
| A folder is a checkout of a project in *another* workspace | Listed, and attaching it **leaves the other workspace's checkout in place**. A folder may belong to one project per workspace (`ClaimSources.workspaceId`, `folderClaims.ts`; the relay's uniqueness is per `(daemonProjectId, workspaceId)`), so claims are scoped to the target workspace, and no move is offered or made. |
| A folder is a checkout of a different project in *this* workspace | Not listed (it is already in this workspace). Moving it is a job for the project's page. |
| This machine is enrolled with the relay, but not a member of the target workspace | No link; the page does nothing and says this machine is not in the workspace. Nothing is registered first. |
| The reader declines a confirmation | That folder is reported as cancelled, and the import goes on to the next folder. |
| The reader switches workspace mid-import | The import stops before its next mutation, including partway through a folder. Calls already sent went to the captured target. Unreached folders are reported as not imported. |
| Two new-project rows typed with the same name | They are treated as one new project. |

## Safety, summarised

Nothing becomes visible to a workspace that the reader did not choose:

- every folder is ticked by hand;
- a ticked folder whose registered root is a parent folder is warned about before anything is sent;
- the target workspace and machine are captured once and checked before every mutation;
- the machine must be a member of that workspace before anything is registered.

## Testing

- Unit tests:
  - the plan builder (rows to a set of creates and attaches, merging same-named new projects);
  - the candidate set (an already-registered local project without a checkout here is offered; one
    with a checkout here is not);
  - the per-mutation re-check: a stop after a workspace switch, a role change, or a machine that is
    not a member, **including a switch during a confirmation and between registration and checkout
    creation**;
  - requests going to the captured target;
  - a machine bound to the relay but not a member of the target workspace: nothing is registered;
  - a ticked subfolder whose root is a parent folder shows the warning, naming the parent, for a git
    folder, a Perforce folder and a folder no provider claims (the last never warns);
  - a folder in another workspace: its checkout there is untouched;
  - retry after a partial failure reuses the created project's id;
  - each result state, including side effects;
  - the destination picker's default and its focus on tick.
- Page tests: the link appears only for `canWrite` with this machine bound; the page is read-only for a
  viewer; the summary text matches the plan.
- An e2e test on a relay scenario: tick three folders, send two to an existing project and one to a
  new project, import, then assert the sent `createOrgProject` and `createCheckout` calls and the
  sidebar.
- Every test must fail with the behaviour it guards removed.
