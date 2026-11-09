import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { PluginInstallRequestMsg, PluginPermission } from "@cadre/protocol";
import { PluginInstallDialog } from "./PluginInstallDialog.js";

/**
 * The sentence, spelled out here rather than read from the catalog.
 *
 * Deliberate duplication: a test that asked `t()` for the string and then looked for whatever came
 * back would pass just as happily against an empty catalog entry, which is the failure this whole
 * file exists to catch. See the assertion below for what stands behind it.
 */
const PERMISSION_SENTENCE =
  "This release grants every permission a plugin declares — including session and git data — and mostly does not enforce them: it does not check which data permissions a plugin declared, so one declaring session data can still read git data. It does refuse every data method to a plugin declaring no data permission at all. A plugin's actions on a chat go through a confirmation you see first, and you can turn those confirmations off in Settings. Neither covers a plugin that runs a background service: it runs with the same access as the daemon. Every turn a plugin sends into a chat is labelled as coming from that plugin — including when the confirmations above are turned off; the label records who acted, so the bypass skips the question and not the record.";

function mount(source: PluginInstallRequestMsg) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(<PluginInstallDialog source={source} machineName="Studio" onConfirm={onConfirm} onCancel={onCancel} />);
  return { onConfirm, onCancel };
}

describe("PluginInstallDialog", () => {
  /**
   * **The one assertion that matters most in this file.** There is no per-permission prompt in this
   * release: a manifest's `permissions` are granted as declared and a `service` runs with the
   * daemon's own access. Nobody can consent to that if it is not said, so it is said here — and a
   * dialog that quietly stopped saying it would look completely normal, which is why the check is
   * on the literal sentence rather than on a key or a test id.
   */
  it("says what installing a package grants, in the words the design mandates", () => {
    mount({ kind: "path", path: "/home/ann/hello-frame-1.0.0.tgz" });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("note").textContent).toBe(PERMISSION_SENTENCE);
  });

  it("says it for a URL source too, not only for a file", () => {
    mount({ kind: "url", url: "https://example.com/hello-frame-1.0.0.tgz" });
    expect(within(screen.getByRole("dialog")).getByRole("note").textContent).toBe(PERMISSION_SENTENCE);
  });

  /**
   * The archive's file name is what a person recognises; the whole path is what they can *check*.
   * Both, and the second untruncated — see the component's comment on why a middle ellipsis is the
   * wrong idea here.
   */
  it("names the archive and shows its whole path", () => {
    mount({ kind: "path", path: "C:\\Users\\ann\\Downloads\\hello-frame-1.0.0.tgz" });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("hello-frame-1.0.0.tgz")).toBeDefined();
    expect(within(dialog).getByText("C:\\Users\\ann\\Downloads\\hello-frame-1.0.0.tgz").tagName).toBe("CODE");
  });

  it("shows a URL whole, so a lookalike host is visible", () => {
    const url = "https://plugins.exarnple.com/dl/hello-frame-1.0.0.tgz";
    mount({ kind: "url", url });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(url).tagName).toBe("CODE");
  });

  /**
   * A file is read, a URL is downloaded, and this dialog says which. Its whole job is to state
   * accurately what is about to happen, and one shared "download and unpack" sentence told a person
   * picking a local file that CADRE was about to go to the network.
   */
  it("says what it will actually do: read a local file, download a URL", () => {
    mount({ kind: "path", path: "/home/ann/hello-frame-1.0.0.tgz" });
    expect(within(screen.getByRole("dialog")).getByText("CADRE will read and unpack it on Studio.")).toBeDefined();
    expect(within(screen.getByRole("dialog")).queryByText(/download/)).toBeNull();
  });

  it("says it will download a URL", () => {
    mount({ kind: "url", url: "https://example.com/hello-frame-1.0.0.tgz" });
    expect(within(screen.getByRole("dialog")).getByText("CADRE will download and unpack it on Studio.")).toBeDefined();
  });

  /** No plugin name anywhere: there is no manifest before the install, and a file name is not one. */
  it("names the machine the package is going onto", () => {
    mount({ kind: "url", url: "https://example.com/p.tgz" });
    expect(within(screen.getByRole("dialog")).getByText(/Studio/)).toBeDefined();
  });

  it("hands the source back on Add, and nothing on Cancel", async () => {
    const source: PluginInstallRequestMsg = { kind: "url", url: "https://example.com/p.tgz" };
    const { onConfirm, onCancel } = mount(source);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(onConfirm).toHaveBeenCalledWith(source);
    expect(onCancel).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });

  it("cancels on Escape rather than adding", async () => {
    const { onConfirm, onCancel } = mount({ kind: "path", path: "/tmp/p.tgz" });
    await userEvent.setup().keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

/**
 * A **registry** install's details, which can name what the package declares before it is fetched
 * (#1103): the version document carries the manifest, so its `permissions` are known here.
 */
describe("PluginInstallDialog, for a registry package", () => {
  function mountRegistry(permissions: readonly PluginPermission[]) {
    render(
      <PluginInstallDialog
        source={{ kind: "registry", registry: "https://registry.test", pluginId: "acme.sprite-tools", version: "1.2.0" }}
        machineName="Studio"
        details={{ name: "Sprite Tools", publisher: "acme", version: "1.2.0", permissions }}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    return within(screen.getByRole("dialog")).getByTestId("plugin-install-permissions");
  }

  it("lists the declared permissions by the Store's own labels, as the registry's claim", () => {
    const list = mountRegistry(["network", "data:sessions"]);
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Network", "Session data"]);
    expect(list.textContent).toContain("As the registry lists them.");
  });

  it("says a package declaring none asks for none, rather than drawing an empty row", () => {
    const list = mountRegistry([]);
    expect(within(list).queryAllByRole("listitem")).toHaveLength(0);
    expect(list.textContent).toContain("This plugin asks for no permissions.");
  });
});

/**
 * The **re-raised** screen (spec 2026-09-30 §5.3): the same dialog in its `change` mode.
 *
 * A separate `describe` because the two modes are different screens that share a component, and
 * several of the assertions here are about what the re-raised one must *not* say: it is a
 * confirmation, not a prompt, so it must not read like the first install screen, and its buttons
 * must not be Add/Cancel.
 */
describe("PluginInstallDialog, re-raised for a changed declaration", () => {
  function mountChange(added: readonly PluginPermission[] | undefined) {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <PluginInstallDialog
        source={{ kind: "path", path: "/tmp/hello-frame-1.1.0.tgz" }}
        machineName="Studio"
        change={{ version: "1.1.0", added }}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    return { onConfirm, onCancel };
  }

  /**
   * **It says the install already happened and the plugin is off until an answer** — which is the
   * difference between a confirmation and a prompt. The package *is* on the machine by the time this
   * screen is up; the only open question is whether it may run.
   */
  it("reads as a confirmation, naming the version and what changed", () => {
    mountChange(["data:sessions", "data:git"]);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("This update changes what the plugin may do")).toBeDefined();
    expect(within(dialog).getByText(/1\.1\.0 is installed on Studio/)).toBeDefined();
    expect(within(dialog).getByText(/switched off/)).toBeDefined();
  });

  /**
   * The list is the **delta**, and the labels are the same ones the Store's card uses — a permission
   * that read differently in the two places would be a reader working out whether they are the same
   * thing, in the one dialog whose job is to say plainly what is being granted.
   */
  it("lists exactly the added permissions, by the Store's own labels", () => {
    mountChange(["data:sessions"]);
    const added = within(screen.getByRole("dialog")).getByTestId("plugin-install-added");
    expect(added.textContent).toBe("Session data");
  });

  /**
   * **A removal re-raises and lists nothing.** §5.3's withdrawal paragraph is why the screen is up at
   * all; a screen that rendered an empty list of additions, or reused the "asks for permissions it
   * did not" sentence, would be describing an addition that did not happen.
   */
  it("says the declaration narrowed, rather than showing an empty list of additions", () => {
    mountChange([]);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/no longer asks/)).toBeDefined();
    expect(within(dialog).queryByTestId("plugin-install-added")).toBeNull();
  });

  /**
   * The buttons answer one question — may it run — and the wording is what stops a person reading
   * "Cancel" as "undo the install". Nothing here uninstalls anything; *Delete package* on the card is
   * the control for that, and it is a different word on purpose.
   */
  it("answers with Turn it on / Leave it off, and never says Add or Cancel", async () => {
    const { onConfirm, onCancel } = mountChange(["data:sessions"]);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Add" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Cancel" })).toBeNull();

    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Turn it on" }));
    expect(onConfirm).toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  /**
   * **A daemon that raised the question without a delta gets neutral wording**, not the removal
   * sentence. An independent review caught the first version collapsing `undefined` into `[]` and
   * then asserting "no longer asks" — a claim about the direction of a change that nobody reported.
   */
  it("says neither 'added' nor 'removed' when the daemon supplied no delta", () => {
    mountChange(undefined);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/cannot show you what it declares/)).toBeDefined();
    expect(within(dialog).queryByText(/no longer asks/)).toBeNull();
    expect(within(dialog).queryByText(/asks for permissions/)).toBeNull();
    expect(within(dialog).queryByTestId("plugin-install-added")).toBeNull();
  });

  it("leaves it off when the person declines", async () => {
    const { onConfirm, onCancel } = mountChange(["data:sessions"]);
    await userEvent.setup().click(within(screen.getByRole("dialog")).getByRole("button", { name: "Leave it off" }));
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  /**
   * **The fixed disclosure is still said, on the re-raised screen as well as the first.**
   *
   * The two screens are two chances to tell somebody what installing a package grants, and the second
   * is the one where the grant just got wider: a mode that dropped the sentence would be quietest at
   * exactly the moment it had the most to say. This is also the assertion that makes the component's
   * `role="note"` a permanent feature of both modes rather than of one.
   */
  it("still says what a package grants, in both modes", () => {
    mountChange(["data:sessions"]);
    expect(within(screen.getByRole("dialog")).getByRole("note").textContent).toBe(PERMISSION_SENTENCE);
  });
});
