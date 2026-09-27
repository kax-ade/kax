import type { OrgTree, WorkspaceRole } from "@cadre/protocol";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { emptyContext } from "../../store/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ORG_PROJECT_PREFIX, type ProjectEntry } from "../session-list.js";
import { ProjectSettingsModal } from "./ProjectSettingsModal.js";

/**
 * Project settings, which today is one page holding one field.
 *
 * The cases are about the three things a rename box can get wrong and a screenshot cannot show: what
 * it sends, what it refuses to send, and what it does with the answer.
 *
 * The entry is a prop rather than something this component looks up, so these cases hand it one
 * directly -- which is also the shape the switcher uses: it re-derives `active` from
 * `useChatListModel` on every store change, so the name here can never be a stale copy.
 */

const RELAY_URL = "wss://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;

/** A relay project entry, as `indexOrg` builds one. */
function orgEntry(name = "cadre"): ProjectEntry {
  return {
    key: `${ORG_PROJECT_PREFIX}op-1`,
    name,
    path: "C:/work/cadre",
    kind: "registered",
    sessionCount: 0,
    checkouts: [],
    orgProject: { projectId: "op-1", workspaceId: "w-1", name, createdAt: "2026-06-25T00:00:00.000Z", checkouts: [] },
    health: "ok",
  };
}

/** A folder somebody's sessions are running in that no relay project claims. */
function inferredEntry(): ProjectEntry {
  return {
    key: "cwd:C:/work/scratch",
    name: "scratch",
    path: "C:/work/scratch",
    kind: "inferred",
    sessionCount: 2,
    checkouts: [],
    health: "ok",
  };
}

function orgTree(role: WorkspaceRole): OrgTree {
  return {
    workspaces: [{ workspaceId: "w-1", name: "Core", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
  };
}

function stubController(renameOrgProject?: Controller["renameOrgProject"]): Controller {
  return { renameOrgProject: renameOrgProject ?? vi.fn(async () => {}) } as unknown as Controller;
}

function mount(entry: ProjectEntry, controller = stubController(), role: WorkspaceRole = "owner") {
  const store = createSessionStore();
  store.getState().addServer({
    serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me",
  });
  const context = emptyContext("relay", SERVER_ID);
  context.relayUrl = RELAY_URL;
  context.identity = { userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me" };
  context.org = orgTree(role);
  store.getState().upsertContext(context);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "w-1" });

  const view = render(
    <AppProvider value={{ store, controller }}>
      <ProjectSettingsModal open entry={entry} onClose={() => {}} />
    </AppProvider>,
  );
  return { store, controller, view };
}

describe("ProjectSettingsModal", () => {
  it("renames the project through the relay", async () => {
    const rename = vi.fn(async () => {});
    mount(orgEntry(), stubController(rename));

    const field = screen.getByLabelText("project name") as HTMLInputElement;
    expect(field.value).toBe("cadre");
    await userEvent.clear(field);
    await userEvent.type(field, "Ledger");
    await userEvent.click(screen.getByLabelText("rename project"));

    await waitFor(() => expect(rename).toHaveBeenCalledWith("op-1", "Ledger"));
    expect(await screen.findByText("Renamed.")).toBeTruthy();
  });

  /*
    A colleague's rename, landing under a form nobody has touched.

    The org tree is refetched on any `org` event, so `entry.name` can change while this page is open.
    An untouched field has to follow it -- otherwise the rail says "Ledger", the box still says
    "cadre", and `changed` is true *without anybody having typed*: the next click on Rename silently
    puts the old name back over theirs.
  */
  it("follows a rename that lands under an untouched field", async () => {
    const { view, store, controller } = mount(orgEntry(), stubController());
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <ProjectSettingsModal open entry={orgEntry("Ledger")} onClose={() => {}} />
      </AppProvider>,
    );

    await waitFor(() => expect((screen.getByLabelText("project name") as HTMLInputElement).value).toBe("Ledger"));
    // And there is nothing to submit, so the revert cannot even be reached by accident.
    expect((screen.getByLabelText("rename project") as HTMLButtonElement).disabled).toBe(true);
  });

  /*
    The other half of the same rule, and the reason it cannot simply re-seed on every `entry.name`:
    a rename landing while somebody is *mid-edit* must not wipe what they are typing.
  */
  it("keeps a half-typed name when a rename lands underneath it", async () => {
    const { view, store, controller } = mount(orgEntry(), stubController());
    const field = screen.getByLabelText("project name");
    await userEvent.clear(field);
    await userEvent.type(field, "Mine");

    view.rerender(
      <AppProvider value={{ store, controller }}>
        <ProjectSettingsModal open entry={orgEntry("Theirs")} onClose={() => {}} />
      </AppProvider>,
    );

    expect((screen.getByLabelText("project name") as HTMLInputElement).value).toBe("Mine");
    expect(screen.getByLabelText("project settings sections").textContent).toContain("Theirs");
  });

  /*
    Trimmed, not sent raw. The relay's `min(1)` is not a trim -- `"  "` is a name it would store --
    so the whitespace rule is this control's, and a padded name must reach the wire without its
    padding rather than as a project called " Ledger ".
  */
  it("sends the trimmed name", async () => {
    const rename = vi.fn(async () => {});
    mount(orgEntry(), stubController(rename));

    const field = screen.getByLabelText("project name");
    await userEvent.clear(field);
    await userEvent.type(field, "  Ledger  ");
    await userEvent.click(screen.getByLabelText("rename project"));

    await waitFor(() => expect(rename).toHaveBeenCalledWith("op-1", "Ledger"));
  });

  it.each([
    ["an empty name", ""],
    ["a name that is only whitespace", "   "],
    ["the name it already has", "cadre"],
  ])("refuses to send %s", async (_label, typed) => {
    const rename = vi.fn(async () => {});
    mount(orgEntry(), stubController(rename));

    const field = screen.getByLabelText("project name");
    await userEvent.clear(field);
    if (typed) await userEvent.type(field, typed);

    const button = screen.getByLabelText("rename project") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await userEvent.click(button);
    expect(rename).not.toHaveBeenCalled();
  });

  /*
    The relay's gate is `canManageProject`, which the org tree cannot fully answer -- so the control
    is offered and disabled with the reason on it, rather than hidden. A member who cannot see that
    renaming exists has no way to know what to ask for.
  */
  it("disables the rename for a member, with the reason on the control", async () => {
    const rename = vi.fn(async () => {});
    mount(orgEntry(), stubController(rename), "member");

    expect((screen.getByLabelText("project name") as HTMLInputElement).disabled).toBe(true);
    const button = screen.getByLabelText("rename project") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // The reason is on screen and linked to the control, not only in a title a disabled button cannot show.
    const why = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect(why?.textContent ?? "").toMatch(/rename/i);
    expect(rename).not.toHaveBeenCalled();
  });

  it("reports a relay refusal instead of claiming it was renamed", async () => {
    const rename = vi.fn(async () => { throw new Error("rename project failed (401): unauthorized"); });
    mount(orgEntry(), stubController(rename));

    const field = screen.getByLabelText("project name");
    await userEvent.clear(field);
    await userEvent.type(field, "Ledger");
    await userEvent.click(screen.getByLabelText("rename project"));

    const notice = await screen.findByLabelText("rename project error");
    expect(notice.textContent ?? "").toMatch(/may not/i);
    expect(screen.queryByText("Renamed.")).toBeNull();
  });

  /*
    A folder no relay project claims has no stored name -- it is called after its directory. The page
    has to say so, because a disabled field with no sentence beside it reads as a bug.
  */
  it("explains why a folder with no relay row cannot be renamed", () => {
    const rename = vi.fn(async () => {});
    mount(inferredEntry(), stubController(rename));

    expect((screen.getByLabelText("project name") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("rename project") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByLabelText("project settings unnamed")).toBeTruthy();
  });
});
